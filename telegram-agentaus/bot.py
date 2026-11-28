"""Run a standalone Telegram group bot or demonstrate it offline."""

import argparse
import json
import os
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

FIELDNOTE_ORIGIN = "http://127.0.0.1:4327"

AGENTAUS_URL = "https://agentaus.com.au/api/v1/chat/completions"


class ApiError(Exception):
    """An API error safe to print without leaking credentials or messages."""

    def __init__(self, service, status=None):
        super().__init__(f"{service}: HTTP {status}" if status else f"{service}: 请求失败")
        self.status = status


def post_json(service, url, payload, timeout, token=None):
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "AgentausTelegramBot/1.0"
    }
    if service == "Fieldnote":
        headers["Origin"] = FIELDNOTE_ORIGIN
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = Request(url, json.dumps(payload).encode(), headers, method="POST")
    try:
        with urlopen(request, timeout=timeout) as response:
            data = json.load(response)
    except HTTPError as error:
        if service == "Agentaus":
            detail = error.read().decode(
                "utf-8", errors="replace"
            )
            print("Agentaus error details:", detail)

        raise ApiError(service, error.code) from None
    except (URLError, TimeoutError, ValueError, OSError):
        raise ApiError(service) from None
    if not isinstance(data, dict):
        raise ApiError(service)
    return data


def agentaus_reply(prompt, key, post=post_json):
    data = post("Agentaus", AGENTAUS_URL, {
        "messages": [{"role": "user", "content": prompt}],
        "stream": False,
        "max_completion_tokens": 1024,
    }, timeout=60, token=key)
    try:
        reply = data["choices"][0]["message"]["content"].strip()
    except (KeyError, IndexError, TypeError, AttributeError):
        raise ApiError("Agentaus") from None
    if not reply:
        raise ApiError("Agentaus")
    return reply


def fieldnote_reply(prompt, chat_id, token, post=post_json):
    data = post("Fieldnote", FIELDNOTE_ORIGIN + "/api/integrations/telegram/reply", {
        "chatId": str(chat_id),
        "question": prompt,
    }, timeout=70, token=token)
    reply = data.get("reply")
    if not isinstance(reply, str) or not reply.strip():
        raise ApiError("Fieldnote")
    return reply.strip()


def group_prompt(message, username):
    """Return None for unrelated messages and an empty string for a bare mention."""
    if message.get("chat", {}).get("type") not in ("group", "supergroup"):
        return None
    if message.get("from", {}).get("is_bot") or not message.get("text"):
        return None

    # Telegram reports entity offsets in UTF-16 code units.
    encoded = message["text"].encode("utf-16-le")
    bot_mention = f"@{username}".casefold()
    matches = []
    for entity in message.get("entities", []):
        start = entity["offset"] * 2
        end = start + entity["length"] * 2
        kind = entity["type"]
        if kind in ("mention", "bot_command"):
            value = encoded[start:end].decode("utf-16-le").casefold()
            if value == (bot_mention if kind == "mention" else f"/ask{bot_mention}"):
                matches.append((start, end))
    if not matches:
        return None
    for start, end in sorted(matches, reverse=True):
        encoded = encoded[:start] + encoded[end:]
    return encoded.decode("utf-16-le").strip()


def handle_message(message, username, key, telegram, post=post_json, *, bridge=None):
    if bridge and str(message.get("chat", {}).get("id")) != bridge[0]:
        return
    prompt = group_prompt(message, username)
    if prompt is None:
        return
    if prompt:
        try:
            if bridge:
                reply = fieldnote_reply(prompt, message["chat"]["id"], bridge[1], post)
            else:
                reply = agentaus_reply(prompt, key, post)
        except ApiError as error:
            print(error, file=sys.stderr)
            if bridge and error.status == 422:
                reply = "网站里还没有已确认的商家资料，请先在 Fieldnote 确认资料。"
            elif bridge:
                reply = "暂时无法根据 Fieldnote 资料生成回复，请稍后再试。"
            else:
                reply = "暂时无法从 Agentaus 获取回复，请稍后再试。"
    else:
        reply = "请在 @ 我或 /ask 命令后面加上你的问题。"

    payload = {
        "chat_id": message["chat"]["id"],
        "reply_parameters": {"message_id": message["message_id"]},
    }
    if message.get("is_topic_message"):
        payload["message_thread_id"] = message["message_thread_id"]
    for start in range(0, len(reply), 4096):
        telegram("sendMessage", {**payload, "text": reply[start:start + 4096]})


def run_bot(token, key, *, bridge=None):
    def telegram(method, payload):
        data = post_json("Telegram", f"https://api.telegram.org/bot{token}/{method}",
                         payload, timeout=35)
        if not data.get("ok"):
            raise ApiError("Telegram", data.get("error_code"))
        return data["result"]

    username = telegram("getMe", {})["username"]
    if telegram("getWebhookInfo", {}).get("url"):
        raise SystemExit("此 Bot 正在使用 webhook。请使用独立测试 Bot 运行长轮询。")
    print(f"@{username} 已启动，正在等待群消息。", flush=True)
    offset = 0
    while True:
        try:
            updates = telegram("getUpdates", {
                "offset": offset, "timeout": 25, "allowed_updates": ["message"],
            })
        except ApiError as error:
            if error.status in (401, 403, 409):
                raise
            print(error, file=sys.stderr)
            time.sleep(5)
            continue
        for update in updates:
            try:
                handle_message(update.get("message", {}), username, key, telegram, bridge=bridge)
            except ApiError as error:
                print(error, file=sys.stderr)
            # Advance even if reply delivery failed to avoid repeating model calls.
            offset = update["update_id"] + 1


def offline_demo():
    def mock_post(service, url, payload, timeout, token):
        print(f"模拟 {service} 请求 → {payload['messages'][0]['content']}")
        return {"choices": [{"message": {"content": "你好！这是一条离线模拟回复。"}}]}

    def mock_telegram(method, payload):
        print(f"模拟 Telegram {method}（回复消息 #{payload['reply_parameters']['message_id']}）"
              f" → {payload['text']}")

    message = {"chat": {"type": "group", "id": -123}, "message_id": 41}
    print("群消息 → 🙂 @DemoBot 用一句话打招呼。")
    handle_message({
        **message, "text": "🙂 @DemoBot 用一句话打招呼。",
        "entities": [{"type": "mention", "offset": 3, "length": 8}],
    }, "DemoBot", "", mock_telegram, mock_post)
    print("普通群消息 → 今天见")
    handle_message({**message, "text": "今天见"}, "DemoBot", "", mock_telegram, mock_post)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--demo", action="store_true", help="离线模拟，不需要凭据")
    parser.add_argument("--fieldnote", action="store_true", help="按网站已确认的商家资料回复")
    args = parser.parse_args()
    if args.demo:
        offline_demo()
        return
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "").strip()
    key = os.environ.get("AGENTAUS_API_KEY", "").strip()
    if not token:
        parser.exit(2, "请设置 TELEGRAM_BOT_TOKEN，或运行 --demo。\n")
    bridge = None
    if args.fieldnote:
        chat_id = os.environ.get("FIELDNOTE_TELEGRAM_CHAT_ID", "").strip()
        bridge_token = os.environ.get("FIELDNOTE_TELEGRAM_BRIDGE_TOKEN", "").strip()
        if not chat_id or not bridge_token:
            parser.exit(2, "请设置 FIELDNOTE_TELEGRAM_CHAT_ID 和 FIELDNOTE_TELEGRAM_BRIDGE_TOKEN。\n")
        bridge = (chat_id, bridge_token)
    elif not key:
        parser.exit(2, "请设置 AGENTAUS_API_KEY，或使用 --fieldnote 模式。\n")
    try:
        run_bot(token, key, bridge=bridge)
    except KeyboardInterrupt:
        print("\nBot 已停止。")
    except ApiError as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()

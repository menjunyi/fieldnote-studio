# Local Telegram and Harness integration test

Run the Telegram Bot, Fieldnote backend, and Harness controller on the same
Linux or WSL host. The Bot sends each group question to Fieldnote. Fieldnote
selects the group's linked business, forwards its confirmed facts to Harness,
and lets the Bot poll for the result. The Bot replies to the original Telegram
message. The Harness browser is optional and can be used to inspect the run.

- [AgentAU Workbench repository](https://github.com/menjunyi/agentau-workbench)
- [Harness installation and Lima setup](https://github.com/menjunyi/agentau-workbench#readme)
- Keep the two repositories in separate directories, such as
  `~/code/fieldnote-studio` and `~/code/agentau-workbench`.
- Use Fieldnote `feat/telegram-harness` and Harness `feat/verified-dag`, or
  checkouts containing Fieldnote commit `1fdbe99` and Harness commit `167192c`.
  Obtain those branches or commits from your team if they have not been
  published to your remote.

## 1. Prepare an existing Harness profile

Follow the [Harness README](https://github.com/menjunyi/agentau-workbench#readme)
for WSL, prerequisites, and Lima project setup. Before continuing, have a
working Harness profile and note its profile ID and controller URL. The
examples below use profile `demo` and `http://127.0.0.1:8820`.

## 2. Create a test Bot and get the group ID

1. In Telegram, message [@BotFather](https://t.me/BotFather) and send
   `/newbot`. Choose a display name and a unique username. Save the Bot token
   privately. If it was shared or shown in a screenshot, revoke it and use the
   replacement.
2. Create a test group and add your Bot as a member. You can also open
   `https://t.me/<BotUsername>?startgroup` with your Bot's real username.
   This test uses an addressed command and needs no administrator rights.
3. In a Bash terminal, paste the script below. At the hidden prompt, paste only the current
   token from BotFather. When the script prints the Bot username, send a fresh
   `/start@YourBotUsername` in the test group with that actual username. The
   Bot can stay silent at this step. Use the negative number printed next to
   your test group as its `chat_id`.

```bash
python3 - <<'PY'
import getpass
import json
import re
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import urlopen

token = getpass.getpass("BotFather token: ").strip()
if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]+", token):
    raise SystemExit("Paste only the token from BotFather.")

def call(method, **params):
    url = f"https://api.telegram.org/bot{token}/{method}?{urlencode(params)}"
    with urlopen(url, timeout=40) as response:
        return json.load(response)["result"]

try:
    username = call("getMe")["username"]
    print(f"Now send /start@{username} in the test group.", flush=True)
    offset = 0
    for _ in range(3):
        updates = call("getUpdates", timeout=30, offset=offset,
                       allowed_updates=json.dumps(["message"]))
        groups = {}
        for update in updates:
            offset = max(offset, update["update_id"] + 1)
            chat = update.get("message", {}).get("chat", {})
            if chat.get("type") in ("group", "supergroup"):
                groups[chat["id"]] = chat.get("title", "")
        if groups:
            for chat_id, title in groups.items():
                print(f"{title}: {chat_id}")
            break
    else:
        print("No group message found. Confirm that the Bot is a group member and try again.")
except HTTPError as error:
    raise SystemExit(f"Telegram returned HTTP {error.code}.") from None
except (URLError, TimeoutError):
    raise SystemExit("Could not connect to Telegram.") from None
PY
```

Use this lookup before starting the Bot polling process. One token should
have one receiver. If Telegram returns HTTP 409, check for an existing
poller or webhook. Keep the Bot token, group invite link, and credentials
out of source and screenshots.

## 3. Start the three services

Open three Bash terminals in the same Linux or WSL environment. Keep each
terminal open after starting its service.

You need four separate credential values:

| Value | Where to enter it |
| --- | --- |
| Harness service token, a random value you generate | Terminals A and B, same value |
| Fieldnote bridge token, a second random value you generate | Terminals B and C, same value |
| Agentaus API key | Terminal A at the Harness startup prompt |
| Telegram BotFather token | Group ID lookup and terminal C |

For each service token, you can generate a different value in a private
terminal with `openssl rand -hex 32`. Copy the values privately. In the
following commands, `read -s` hides your input. After each prompt, paste only
the value requested, then press Enter.

### Terminal A. Harness

```bash
cd ~/code/agentau-workbench
export FIELDNOTE_HARNESS_PROJECT_ID='demo'
read -r -s -p 'Harness service token: ' FIELDNOTE_HARNESS_TOKEN
printf '\n'
export FIELDNOTE_HARNESS_TOKEN
npm start
```

Replace `demo` if your profile has a different ID. If you need to select a
specific existing profile, replace the last command with
`npm start -- --profile .local/profiles/demo.json` and use its real path.
Enter the Agentaus API key when prompted. Wait for
`AgentAU Workbench: http://127.0.0.1:8820`.

### Terminal B. Fieldnote

```bash
cd ~/code/fieldnote-studio
export FIELDNOTE_HARNESS_ORIGIN='http://127.0.0.1:8820'
export FIELDNOTE_DATA_DIR="$HOME/.local/share/fieldnote-harness-test"
export FIELDNOTE_TELEGRAM_BUSINESS_ID='b1'
read -r -p 'Telegram test group ID: ' FIELDNOTE_TELEGRAM_CHAT_ID
read -r -s -p 'Harness service token: ' FIELDNOTE_HARNESS_TOKEN
printf '\n'
read -r -s -p 'Fieldnote bridge token: ' FIELDNOTE_TELEGRAM_BRIDGE_TOKEN
printf '\n'
export FIELDNOTE_TELEGRAM_CHAT_ID FIELDNOTE_HARNESS_TOKEN FIELDNOTE_TELEGRAM_BRIDGE_TOKEN
node app/server.js
```

Wait for `Fieldnote Studio listening on http://127.0.0.1:4327`. Then open
[Fieldnote locally](http://127.0.0.1:4327), sign in or register a local test
account, and create a test brand. With a fresh test data directory, the first
brand is `b1`. If reusing a populated directory, set
`FIELDNOTE_TELEGRAM_BUSINESS_ID` to the intended brand ID and restart
Fieldnote. Select the linked brand in the sidebar and save these facts with
**Confirmed** checked:

| Fact name | Fact value |
| --- | --- |
| Maximum group booking size | We accept group bookings for up to eight guests. |
| Advance notice | Group bookings must be requested at least two days in advance. |

### Terminal C. Telegram Bot

```bash
cd ~/code/fieldnote-studio
export FIELDNOTE_BOT_STATE_DIR="$HOME/.local/share/fieldnote-telegram-test"
read -r -p 'Telegram test group ID: ' FIELDNOTE_TELEGRAM_CHAT_ID
read -r -s -p 'Fieldnote bridge token: ' FIELDNOTE_TELEGRAM_BRIDGE_TOKEN
printf '\n'
read -r -s -p 'Telegram BotFather token: ' TELEGRAM_BOT_TOKEN
printf '\n'
export FIELDNOTE_TELEGRAM_CHAT_ID FIELDNOTE_TELEGRAM_BRIDGE_TOKEN TELEGRAM_BOT_TOKEN
python3 -B telegram-agentaus/bot.py --fieldnote
```

Enter the same negative group ID and Fieldnote bridge token as in terminal B.
The Bot creates its private queue directory if needed. Wait for the terminal
to show the Bot username and that it is listening for group messages.

## 4. Verify the live round trip

In the linked test group, send this as one message. Replace
`YourBotUsername` with the username printed in terminal C.

```text
/ask@YourBotUsername What is the maximum group size for a booking?
```

Check that:

1. Telegram shows the Bot's reply attached to the original message, using the
   confirmed limit of eight guests.
2. Terminal B prints a `Fieldnote Telegram job` entry containing a job ID,
   Harness session ID, and `completed` status.
3. The matching Harness session contains the input facts and a
   `finish_turn` event with the same reply. The UI can be opened for this
   check after the run. There is no manual Harness step during execution.

For a missing-facts check, use a linked test brand with no confirmed facts
and send a fresh command. The Bot should reply with the missing-facts notice.
For an outage check, stop your test Harness with Ctrl+C and send a fresh
command, leaving Fieldnote and the Bot running. The Bot should report that
Fieldnote could not run the request through Harness. Restart Harness to
continue testing.

## 5. Run the offline bridge check

From the Harness checkout:

```bash
cd ~/code/agentau-workbench
node tests/fieldnote-bridge-smoke.mjs "$HOME/code/fieldnote-studio"
```

This starts temporary loopback services and uses simulated Telegram and model
responses. Expect a `completed` receipt and a `harness_unavailable` receipt.
It covers both paths without real credentials. The live local test on
2026-11-29 verified an original-message reply and a matching Harness
completion with real Telegram and Agentaus. The live outage case and server
deployment were outside that acceptance run.

## Troubleshooting

- **Port already in use.** Stop your previous instance from its original
  terminal with Ctrl+C. Ctrl+Z suspends it and leaves its port occupied. Use
  `ss -ltnp '( sport = :4327 or sport = :8820 or sport = :8821 )'` to identify
  the owner before stopping anything.
- **No confirmed facts.** Select the brand that matches
  `FIELDNOTE_TELEGRAM_BUSINESS_ID`, check **Confirmed**, save the fact, and
  send a new Telegram message.
- **Fieldnote cannot run through Harness.** Check that Harness is listening
  at the URL in terminal B, both terminals use the same Harness service
  token, and terminal A uses the selected profile ID.
- **Bot does not respond.** Check terminal C, the linked group ID, and the
  full addressed command. Use one polling instance for this test Bot.

## Joe's WSL2 verification on 29 November 2026

| Item | Tested version |
| --- | --- |
| Fieldnote Studio and Telegram Bot code | `menjunyi/fieldnote-studio`, `feat/telegram-harness` at `85389a7`. Bot entry point: `telegram-agentaus/bot.py --fieldnote`. |
| AgentAU Workbench | `menjunyi/agentau-workbench`, `feat/verified-dag` at `0540729`. |
| Environment | Windows with Ubuntu WSL2, Node.js 24.22.3, Python 3.14.4, Lima 2.2.1 and QEMU/KVM. Fieldnote used loopback port 4327 and Workbench used loopback port 8820. |
| Live test Bot | `@FieldnoteHarnessJoeBot` (Fieldnote Harness Test), temporarily added to Agentaus Test Group. |

### Offline checks

- In the Fieldnote checkout, run `node --test tests/harness-telegram.test.js`. The one route test passed. It verifies that the bridge forwards only confirmed facts and uses the same stable key for the status request.
- In the Workbench checkout, run `node tests/fieldnote-bridge-smoke.mjs /absolute/path/to/fieldnote-studio`. The simulated Telegram and model checks returned both `completed` and `harness_unavailable`. These checks did not use real Telegram or Agentaus.

### Live Telegram result

1. Start the local Harness with profile `demo`, then start Fieldnote and the Bot as above. Bind the test group to an isolated test brand with two confirmed facts: a maximum of eight guests and at least two days' advance notice.
2. In the test group, send `/ask@FieldnoteHarnessJoeBot What is the maximum group booking size, and how far in advance should I request it?`
3. At **09:50 AEDT**, the Bot replied to the original Telegram message with the correct maximum and notice period. The Fieldnote job moved from `running` to `completed`. The corresponding Workbench session was `0aebd703-601f-4862-a4c3-0bc4be1e45bb` and its saved messages contain a `finish_turn` tool call.

The first live attempt produced “Fieldnote could not run this request through Harness.” At the time of investigation, the local Fieldnote process no longer listened on port 4327. The successful attempt followed a Fieldnote restart. This run did not establish why the first Fieldnote process exited. The Bot was removed from the group after the test at **09:51 AEDT**.

The separate **09:35 AEDT** request to the pre-existing `@AgentausTestBot` received no visible reply at the time of inspection. Its operator's logs were unavailable to this run, so its failure and recovery remain unverified.

[Telegram reply screenshot](docs/evidence/telegram-harness-20261129/telegram-reply.png) · [Redacted log excerpts](docs/evidence/telegram-harness-20261129/redacted-logs.txt)

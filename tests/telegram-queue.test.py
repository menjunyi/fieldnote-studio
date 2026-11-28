import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "telegram-agentaus"))
from bot import ApiError, FieldnoteQueue, handle_message


class TelegramQueueTest(unittest.TestCase):
    def test_reopened_queue_replies_once_to_the_original_message(self):
        message = {
            "chat": {"id": -123, "type": "supergroup"}, "message_id": 54,
            "is_topic_message": True, "message_thread_id": 8,
            "text": "/ask@FixtureBot What is the booking limit?",
            "entities": [{"offset": 0, "length": 15, "type": "bot_command"}],
        }
        requests, replies = [], []

        def post(service, url, body, timeout, token):
            requests.append((url, body))
            return {"jobId": "fixture", "status": "running"} if url.endswith("/reply") else {
                "jobId": "fixture", "status": "completed", "reply": "Eight guests.",
            }

        def telegram(method, payload):
            replies.append((method, payload))
            return {"message_id": 55}

        with tempfile.TemporaryDirectory() as directory:
            bridge = ("-123", "fixture-bridge")
            queue = FieldnoteQueue(directory, bridge, post)
            handle_message(message, "FixtureBot", "", telegram, queue=queue)
            queue.tick(telegram)
            self.assertEqual(replies, [])
            queue.db.close()
            queue = FieldnoteQueue(directory, bridge, post)
            handle_message(message, "FixtureBot", "", telegram, queue=queue)
            queue.tick(telegram)
            queue.tick(telegram)
            self.assertEqual(len(requests), 2)
            self.assertEqual(replies, [("sendMessage", {
                "chat_id": -123, "reply_parameters": {"message_id": 54},
                "message_thread_id": 8, "text": "Eight guests.",
            })])
            queue.db.close()

    def test_ambiguous_delivery_is_not_repeated(self):
        with tempfile.TemporaryDirectory() as directory:
            def post(*args, **kwargs):
                return {"jobId": "fixture", "status": "completed", "reply": "Eight guests."}

            queue = FieldnoteQueue(directory, ("-123", "fixture-bridge"), post)
            queue.enqueue({"chat": {"id": -123}, "message_id": 54}, "What is the booking limit?")
            sends = []

            def telegram(*args):
                sends.append(args)
                raise ApiError("Telegram")

            queue.tick(telegram)
            queue.tick(telegram)
            self.assertEqual(len(sends), 1)
            self.assertEqual(queue.db.execute("SELECT phase FROM jobs").fetchone(), ("delivery_unknown",))
            queue.db.close()


if __name__ == "__main__":
    unittest.main()

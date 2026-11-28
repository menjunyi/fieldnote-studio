# Telegram group replies through Harness

Run the Bot, Fieldnote, and the Harness controller on the same Linux or WSL
host for the local acceptance test. Use a dedicated test bot and group with
fictional facts. Keep the website and Harness repositories independent.

## Configuration

Use the existing private startup mechanism for real values. These are example
variable names and placeholders.

| Process | Environment |
| --- | --- |
| Harness | `FIELDNOTE_HARNESS_PROJECT_ID=your-harness-profile-id`, `FIELDNOTE_HARNESS_TOKEN=your-new-local-service-token`, existing Agentaus key via the startup prompt |
| Fieldnote | `FIELDNOTE_HARNESS_ORIGIN=http://127.0.0.1:8820`, same `FIELDNOTE_HARNESS_TOKEN`, existing `FIELDNOTE_TELEGRAM_BRIDGE_TOKEN`, `FIELDNOTE_TELEGRAM_CHAT_ID`, `FIELDNOTE_TELEGRAM_BUSINESS_ID`; use a private test `FIELDNOTE_DATA_DIR` |
| Bot | Existing `TELEGRAM_BOT_TOKEN`, same Fieldnote bridge token and group ID, `FIELDNOTE_BOT_STATE_DIR=/absolute/path/to/private-bot-test-state` |

The Bot state directory is created with owner-only permissions if absent.
Keep it outside the repositories and retain it across test restarts. Fieldnote
continues to listen at `127.0.0.1:4327` for this Bot. The Harness origin must
use HTTP and the controller's explicit `127.0.0.1` port. Keep the three processes
in separate terminals with their respective environment variables.

1. Start the existing project profile with `npm start` in Harness.
2. Start `node app/server.js` in Fieldnote and confirm at least one fact in the
   test business linked by its configured ID.
3. Start `python3 -B telegram-agentaus/bot.py --fieldnote` in Fieldnote. Use one
   polling process for the test bot.
4. Send `/ask@YourBotUsername What is the maximum group size for a booking?`
   in the bound Telegram test group. If the confirmed fact is eight guests,
   the expected reply is a plain-text answer based on that fact.

The Bot submits the original message ID and gets a job receipt. It polls
Fieldnote while continuing to accept group updates. The Harness run has a
five-minute execution deadline, and the Bot stops waiting after six minutes.
Fieldnote logs the job ID, Harness session ID, and status. The Bot logs the
original message ID when the reply arrives. Use those records and the
Harness session's finish event to confirm the route taken. The Harness web UI
is optional for verification.

Repeat with Harness stopped and send a fresh message. The Bot should report
that Fieldnote could not run the request through Harness. Restore the process,
then send a new message to test service recovery. Check that a message in an
unbound group is not queued. For ambiguous Telegram send failure, the queue
records delivery as unknown and avoids sending a duplicate. Automatic retries
of known or unknown Telegram delivery failures are outside this version.

## Automated checks

Run `npm run check`, `npm test`, and `python3 -B tests/telegram-queue.test.py`.
These use isolated test data and fake Harness or Telegram responses. They
do not establish a successful end-to-end run with real Telegram and Agentaus.


From the Harness checkout, run
`node tests/fieldnote-bridge-smoke.mjs /absolute/path/to/fieldnote-studio`
to test both local HTTP services and the Python queue together with fixture
credentials and temporary state. It also tests the reply when Harness is
unavailable.

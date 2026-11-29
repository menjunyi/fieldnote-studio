# Fieldnote Studio

Fieldnote Studio helps small businesses answer recurring customer questions in Telegram using information their team has reviewed and confirmed. Staff can ask the bot about booking limits, delivery times, or what a service includes without searching through documents and chat history for each question.

For example, a café can record that group bookings are limited to eight guests and must be requested at least two days in advance. A staff member can ask about the booking policy in a linked Telegram group, and the bot replies to the original message with those conditions. When the business information is incomplete, the goal is to make the gap clear so staff can follow up.

The Telegram integration links each test group to a business profile in Fieldnote. Fieldnote sends the question and the business’s confirmed facts to AgentAU Workbench, which calls the Agentaus API. We have verified this workflow end to end in a local WSL2 test group. The GitHub Pages walkthrough introduces the same workflow through fictional examples that run entirely in the browser.

## Project status and plans

The Telegram prototype has been tested end to end on Ubuntu WSL2. Telegram delivered an addressed question to Fieldnote through the bot. Fieldnote loaded the confirmed facts for the linked test business, Workbench called Agentaus, and the bot returned the generated answer as a reply to the original message.

| Status | Work |
| --- | --- |
| Verified in a live Telegram test | The bot answered a booking question using two confirmed facts: a maximum of eight guests and at least two days' notice. The matching local Harness job completed. |
| Verified offline | The bridge completed a simulated request and returned a clear error when Harness was unavailable. |
| Planned | Test missing or conflicting facts with real Telegram requests, and expand the scenarios to delivery, returns, and service scope. |
| Planned | Reduce hallucinations by checking draft replies against confirmed business facts, filtering unrelated conversation history, and asking for clarification when evidence is missing or conflicting. Measure the hallucination rate and reply delivery rate before and after these changes. |
| Planned | Add role-based access control. Members of a linked Telegram group can ask questions. Only authorized administrators can edit sensitive business facts, change bot behavior and settings, or manage group-to-business links. Enforce these checks on the server. |
| Planned | Set up a persistent bot deployment, document who manages each linked group, and publish an invite or QR code for the team-managed bot. Keep the Workbench controller on loopback. |

## Example Telegram interaction

In the live test, a group member asked about the maximum booking size and how far ahead to request a booking. The test bot replied directly to the original message with the two confirmed conditions. The screenshot shows the initial service error and the successful retry after Fieldnote restarted.

![Telegram screenshot showing the test bot replying that group bookings accept up to eight guests and require at least two days' advance notice](docs/images/telegram-booking-reply.png)

The live result used Fieldnote Studio 85389a7 and AgentAU Workbench 0540729 on WSL2. The screenshot shows the temporary test bot @FieldnoteHarnessJoeBot, which was removed from the test group after verification.

An earlier test with the team’s @AgentausTestBot shows a customer-facing draft that states the eight-person booking limit. This screenshot documents that earlier reply.

![AgentausTestBot replying to the original Telegram message with an eight-person group booking limit](docs/images/agentaus-testbot-booking-reply.png)

### Live test issue and retry

- **09:35 AEDT, team Bot.** The request to @AgentausTestBot had no visible reply when checked. The run did not have access to that bot’s operator logs, so the cause and recovery remain unverified.
- **09:48 AEDT, local test Bot.** @FieldnoteHarnessJoeBot replied to the original message with “Fieldnote could not run this request through Harness.” A subsequent check found that the local Fieldnote HTTP service was no longer listening. The reason the process exited remains unknown.
- **09:50 AEDT, local retry.** After Fieldnote restarted, a new request completed in the local Harness. The bot replied to the original message with the confirmed limit of eight guests and the requirement to book at least two days ahead.

![Telegram test sequence showing an unanswered team bot request, a local service error, and a successful retry after restart](docs/images/telegram-harness-error-and-retry.png)

## How to use the Telegram bot

### For group members

1. Ask your group administrator for the team-managed bot's invite link or QR code. If you have a QR code, scan it to open the bot in Telegram.
2. If the bot has yet to join the group, select **Add to Group** on its Telegram profile, or ask a group administrator to add it.
3. In a group that the team has linked to a Fieldnote business profile, send an addressed command. Replace YourBotUsername with the bot's actual Telegram username.

       /ask@YourBotUsername What is the maximum group size for a booking?

4. Look for a reply attached to your original message.

The invite or QR code opens Telegram. The team still needs to connect the group to the correct Fieldnote business profile and run the bot before it can answer.

### For operators

Create or select the business in Fieldnote, confirm the facts the bot may use, and link the test group's Telegram chat ID to that business. Start Workbench, Fieldnote, and the Telegram Bot on the same Linux or WSL host. Keep the BotFather token, Agentaus API key, and service tokens private. For configuration and troubleshooting, use the instructions from the tested integration revision. [Telegram and Harness setup](https://github.com/menjunyi/fieldnote-studio/blob/85389a765727dfa56d64aef302a8f7dd4f49b868/README-TELEGRAM-HARNESS.md)

## Try the public demo

The [interactive demo](https://menjunyi.github.io/fieldnote-studio/) has three fictional end-to-end examples:

- **Independent maker:** care guidance, delivery terms, and a customer product question.
- **Creative studio:** project timing, scope, included copywriting, and a request that needs a clear boundary.
- **Local food business:** booking timing, group size, and a safety-sensitive allergy question.

Each example follows source material → reviewable facts → grounded response → human edit. The demo runs entirely in your browser. It does not use AI, collect data, create an account, or connect to the application backend.

GitHub Pages hosts this static walkthrough. Live /ask replies are handled by the Telegram Bot, the Fieldnote backend, and AgentAU Workbench, which calls Agentaus. To verify that the bot is online, send /ask in a linked test group and check for a reply attached to the original message. The Pages site can remain available while the bot services are offline.

## Run the local application

Requirements: Node.js 22 or newer. The application uses Node built-ins and does not require a package install.

```sh
node app/server.js
```

Open `http://127.0.0.1:4327`. The local application persists to `data/` by default. Set `FIELDNOTE_DATA_DIR` to use a different private data directory. `NEXORA_DATA_DIR` is accepted as a legacy alias for the existing local service. AI generation only works when a server-side Agentaus gateway URL and key are configured; never put the key in browser code or commit it.

## Development checks

```sh
npm run check
npm test
npm run build:site
```

The CI workflow runs checks and builds the demo on GitHub-hosted runners. Pushes to `main` publish the static walkthrough to GitHub Pages. After GitHub reports the current `main` commit passed validation, a local updater on the production Mac deploys the Node application to [fieldnote.proairesis.digital](https://fieldnote.proairesis.digital/).

## Deployment

The application runs at [fieldnote.proairesis.digital](https://fieldnote.proairesis.digital/) on a Mac mini behind the Sydney HTTPS relay. Its Node server handles accounts, data, file parsing and generation through the original app's private Agentaus gateway. Production data and credentials stay outside this repository. GitHub Pages hosts the static fictional walkthrough. See [production deployment](docs/deployment.md) for setup and availability requirements.

All sample businesses and customer messages in `site/` are fictional. Runtime data, local harness files, uploaded material, secrets, and internal acceptance notes are excluded from the public repository.

## Project map

- `site/` — static, interactive public demo and its fictional sample cases.
- `app/`, `routes/`, `lib/`, `public/` — local Node application, API routes, persistence and UI.
- `tests/` — isolated offline regression checks.
- `docs/use-cases.md` — scenario boundaries and acceptance examples.
- `docs/ci-scope.md` — what the pipeline checks and which historical suites remain outside its gate.

# Fieldnote Studio

An Agentaus-powered customer-service chatbot for small businesses, with Telegram as the example interface for the early prototype.

- **Status** · Early prototype with live Telegram verification on Ubuntu WSL2
- **Application** · Node.js web app and Telegram integration
- **AI provider** · Agentaus API

Fieldnote helps small teams answer recurring questions about bookings, delivery, returns, and service terms. Staff record and confirm their business rules in Fieldnote, then ask the chatbot for a reply. For example, a café can confirm that group bookings are limited to eight guests and require at least two days’ notice. A staff member can ask about those rules in a linked Telegram group and receive a reply attached to the original message.

## Current project status

| Area | Status | Evidence |
| --- | --- | --- |
| Telegram chatbot | Verified in a live local test | The chatbot replied to the original message with both confirmed booking conditions. The corresponding Harness job completed. |
| Telegram bridge | Verified offline | A simulated job completed and an unavailable Harness returned a clear error. |
| Hallucination evaluation | Initial live comparison completed on a separate branch | The website evaluation identified unsupported contact details, policy claims, and an invented customer requirement. [Evaluation findings and screenshots](https://github.com/menjunyi/fieldnote-studio/blob/reduce-hallucinations/README.md#live-hallucinations-observed) |
| Persistent hosting and administrative controls | Planned | The current Telegram evidence covers a local test deployment. The roadmap below describes the next steps. |

## Current deployment

| Environment | Entry point | Purpose |
| --- | --- | --- |
| GitHub Pages | [Public interactive walkthrough](https://menjunyi.github.io/fieldnote-studio/) | Explore fictional business scenarios in the browser. |
| Fieldnote web application | [Fieldnote deployment](https://fieldnote.proairesis.digital/) or `http://127.0.0.1:4327` locally | Manage business facts and generate website reply drafts with a configured gateway. |
| Local Telegram integration | An addressed `/ask` in a linked test group | Run the Bot, Fieldnote, and Workbench together on Linux or Ubuntu WSL2. [Local integration guide](https://github.com/menjunyi/fieldnote-studio/blob/feat/telegram-harness/README-TELEGRAM-HARNESS.md) |

GitHub Pages publishes the static walkthrough. Its three sample scenarios cover an independent maker’s care and delivery policies, a creative studio’s project scope, and a food business’s booking and allergy limitations. Each scenario shows the source, the facts a person can review, and a sample reply they can edit. Live `/ask` requests use the separately running Bot and backend services. A reply to the original Telegram message is the check for Bot availability. [Walkthrough scenarios](docs/use-cases.md)

The Node application deploys separately through the Mac updater after GitHub validates `main`. Its runtime data and credentials are stored outside the public repository. [Production deployment](docs/deployment.md)

## System functionality

- **Business knowledge** — Review source material, confirm business facts, and keep relevant conditions or exceptions with each fact.
- **Website replies** — Generate drafts from confirmed facts, revise wording, and review saved replies for the selected business.
- **Telegram prototype** — Receive an addressed `/ask` from the linked test group, select its business facts, and reply to the original Telegram message.
- **Operational checks** — Inspect Harness job status and use the test records to distinguish a confirmed answer, missing evidence, and a service failure.

## Architecture

1. The Telegram Bot reads the addressed question from the test group.
2. Fieldnote resolves the group’s linked business profile and submits the question and confirmed facts to AgentAU Workbench.
3. Workbench runs the Harness job and calls the Agentaus API.
4. The Bot checks the job status and posts the result as a reply to the original Telegram message.

`main` contains the website and public walkthrough. The tested Telegram–Harness implementation is on [`feat/telegram-harness`](https://github.com/menjunyi/fieldnote-studio/tree/feat/telegram-harness). `telegram-agentaus` contains a separate integration that calls Agentaus through Fieldnote. Website hallucination experiments are on `reduce-hallucinations`.

## Roles and access

The Telegram prototype links a test group to a specific business profile. Store only business facts suitable for sharing with that group. The planned access model allows group members to ask questions and reserves edits to sensitive facts, Bot settings, and group bindings for authorised administrators. Those changes will be checked on the server.

## Quick start

### Run the website locally

Use Node.js 22 or newer. The Node application starts with built-in modules.

```sh
git clone https://github.com/menjunyi/fieldnote-studio.git
cd fieldnote-studio
node app/server.js
```

Open [the local application](http://127.0.0.1:4327/). Set the gateway variables below to enable live AI generation. To try the fictional scenarios, open the public walkthrough.

### Use the Telegram Bot

1. Ask the group administrator for the invite link or QR code for the team-managed Bot. Scan the QR code to open Telegram if one is available.
2. On the Bot’s Telegram profile, choose **Add to Group**, or ask an administrator to add it. The operator must bind that group to the correct Fieldnote business profile and start the services.
3. In the linked group, replace `YourBotUsername` with the active Bot’s username and send this command.

   ```text
   /ask@YourBotUsername What is the maximum group size for a booking?
   ```

4. Check for a reply attached to your original message.

For local setup, operators need Node.js, Python 3, a running Workbench profile, a dedicated Telegram test group, and their own credentials. Run Workbench, Fieldnote, and the Bot in the same Linux or WSL environment and keep the Workbench controller on loopback. [Three-service setup and test instructions](https://github.com/menjunyi/fieldnote-studio/blob/feat/telegram-harness/README-TELEGRAM-HARNESS.md)

## Data persistence and configuration

| Setting | Purpose |
| --- | --- |
| `AGENTAUS_BASE_URL` | Server-side gateway base URL used for website generation. |
| `AGENTAUS_API_KEY` | Credential for the configured gateway. Keep it out of source control and browser code. |
| `AGENTAUS_MODEL` | Optional model name. The website client defaults to `agentaus`. |
| `FIELDNOTE_DATA_DIR` | Storage for local application data. Defaults to `data/`. `NEXORA_DATA_DIR` is recognised for older installations. |

For Telegram, configure the test group ID, business ID, BotFather token, and bridge credentials as described in the [integration guide](https://github.com/menjunyi/fieldnote-studio/blob/feat/telegram-harness/README-TELEGRAM-HARNESS.md). Keep provider keys, Bot tokens, uploaded material, and runtime data outside Git.

## Verification and testing

Run the main-branch checks from the repository root.

```sh
npm run check
npm test
npm run build:site
```

### Live Telegram verification

The live test used Fieldnote `85389a7` and Workbench `0540729` on Ubuntu WSL2. At 09:50 AEDT, `@FieldnoteHarnessJoeBot` replied to the original booking question with the eight-person limit and two days’ notice, and the matching Harness job reached `completed`. The temporary Bot was removed from the group after verification. [Test steps and redacted logs](https://github.com/menjunyi/fieldnote-studio/blob/feat/telegram-harness/README-TELEGRAM-HARNESS.md)

An earlier reply from the team Bot `@AgentausTestBot` shows the eight-person limit in a customer-facing draft.

![AgentausTestBot’s earlier reply stating the eight-person group booking limit](docs/images/agentaus-testbot-booking-reply.png)

### Live issue and retry

- **09:35 AEDT** · A request to `@AgentausTestBot` had no visible reply when checked. Its operator logs were unavailable, so the cause and recovery remain unverified.
- **09:48 AEDT** · The local test Bot returned “Fieldnote could not run this request through Harness.” A subsequent check found Fieldnote had stopped listening. The exit cause remains unknown.
- **09:50 AEDT** · A new request completed after restarting Fieldnote, and the local Bot returned both confirmed booking conditions.

![Telegram transcript showing the unanswered request, local service error, and successful retry](docs/images/telegram-harness-error-and-retry.png)

### Offline checks and live hallucination evaluation

The offline Telegram bridge test used simulated Telegram and model responses. The separate live website evaluation ran 24 questions through Agentaus and found unsupported claims that passed review. That evaluation applies to the website reply workflow. [Case IDs, model replies, and evidence screenshots](https://github.com/menjunyi/fieldnote-studio/blob/reduce-hallucinations/README.md#live-hallucinations-observed) · [CI coverage](docs/ci-scope.md)

## Repository structure

| Path | Responsibility |
| --- | --- |
| `app/` | Node.js HTTP server and application entry point. |
| `routes/` | Application API routes and business workflows. |
| `lib/` | Agentaus client, persistence, and materials processing. |
| `public/` | Website interface and static assets for the Node app. |
| `site/` | Public GitHub Pages walkthrough and fictional scenarios. |
| `tests/` | Automated application regression checks. |
| `docs/` | Use cases, deployment guidance, and screenshots. |

## Delivery roadmap

| Stage | Status | Outcome |
| --- | --- | --- |
| Business facts and public walkthrough | Available | Show how source material becomes confirmed facts and an editable reply. |
| Telegram–Harness integration | Locally verified | Verify a real Agentaus reply in Telegram and its matching Harness completion. |
| Response reliability | In progress | Add deterministic checks for unconfirmed contact details, require support for policy claims and customer obligations, and test missing or conflicting facts. Track hallucination and reply delivery rates together. |
| Role-based permissions | Planned | Give authorised administrators control over sensitive business facts, Bot settings, and group bindings. |
| Persistent Bot hosting | Planned | Keep the necessary Bot services available, assign operational ownership, and publish an invite link or QR code for the team-managed Bot. |

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Website does not open | Confirm the Node server is running and port 4327 is available. Check `/health` on the local server. |
| Website generation is unavailable | Check the server-side gateway URL and API key. Verify a model request after the service starts. |
| The Bot does not reply | Confirm the group binding and addressed `/ask`, then check the Bot, Fieldnote, and Harness logs for the same request. |
| The Bot returns a Harness error | Check that Fieldnote and Workbench are listening and that the operator has configured matching service credentials. |

## Scope and limitations

Fieldnote Studio is an early prototype. Telegram is the example interface tested so far, and the live evidence covers a local test group with fictional business facts. Persistent hosting, administrator-only Bot configuration, and further hallucination safeguards are planned. Staff should review customer-facing replies when the evidence is incomplete or the answer carries a business commitment.

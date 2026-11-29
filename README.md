# Fieldnote Studio

Fieldnote Studio is a source-grounded workspace concept for turning business knowledge into clear customer conversations. This repository contains a static public walkthrough and the local-first Node application it is based on.

## Telegram and Harness integration

Small teams can use this branch to answer recurring customer questions in a Telegram test group. Telegram passes an addressed /ask request to Fieldnote. Fieldnote loads the linked business's confirmed facts and submits a job to AgentAU Workbench (Harness), which calls Agentaus. The bot polls for the result and replies to the original message. A local queue records progress so a restart can recover pending work.

### Setup and test

Run the bot, Fieldnote, and Workbench in the same Linux or Ubuntu WSL2 environment. The tested setup used Node.js 24.22.3, Python 3.14.4, Lima 2.2.1, and QEMU/KVM. Keep the Workbench controller on 127.0.0.1:8820 and Fieldnote on 127.0.0.1:4327. Use a dedicated Telegram test group, bind it to a test business, and keep service tokens and API keys out of version control.

For a booking check, save two confirmed facts in Fieldnote: a maximum of eight guests and at least two days' notice. In the linked group, send /ask@YourBotUsername What is the maximum group booking size, and how far in advance should I request it? Check the original-message reply, the local Fieldnote completion receipt, and the matching Workbench session.

| Evidence | Observed result |
| --- | --- |
| Offline bridge checks | A simulated request completed, and an unavailable Harness returned an explicit error. |
| Live Telegram at Fieldnote 85389a7 and Workbench 0540729 | @FieldnoteHarnessJoeBot replied to the original request with both confirmed booking facts. The first attempt returned a service error. The retry completed after Fieldnote restarted. |
| Earlier request to @AgentausTestBot | No reply was visible when the request was checked. The operator's logs and recovery were unavailable for verification. |

[Three-service setup and reproduction steps](README-TELEGRAM-HARNESS.md) · [Telegram reply screenshot](docs/evidence/telegram-harness-20261129/telegram-reply.png) · [Redacted logs](docs/evidence/telegram-harness-20261129/redacted-logs.txt)

## Try the public demo

The [interactive demo](https://menjunyi.github.io/fieldnote-studio/) has three fictional end-to-end examples:

- **Independent maker:** care guidance, delivery terms, and a customer product question.
- **Creative studio:** project timing, scope, included copywriting, and a request that needs a clear boundary.
- **Local food business:** booking timing, group size, and a safety-sensitive allergy question.

Each example follows source material → reviewable facts → grounded response → human edit. The demo runs entirely in your browser. It does not use AI, collect data, create an account, or connect to the application backend.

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

The application is intended to run on a Mac mini behind the existing Sydney HTTPS relay. Its Node server handles accounts, data, and API requests; it stores production data in a separate private directory outside this repository. GitHub Pages remains the static fictional walkthrough. The deployment pipeline does not publish production data or AI credentials. AI generation stays unavailable until a server-side gateway is explicitly configured. See [production deployment](docs/deployment.md) for setup and current readiness.

All sample businesses and customer messages in `site/` are fictional. Runtime data, local harness files, uploaded material, secrets, and internal acceptance notes are excluded from the public repository.

## Project map

- `site/` — static, interactive public demo and its fictional sample cases.
- `app/`, `routes/`, `lib/`, `public/` — local Node application, API routes, persistence and UI.
- `tests/` — isolated offline regression checks.
- `docs/use-cases.md` — scenario boundaries and acceptance examples.
- `docs/ci-scope.md` — what the pipeline checks and which historical suites remain outside its gate.

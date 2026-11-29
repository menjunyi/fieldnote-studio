# Fieldnote Studio

Fieldnote Studio is a source-grounded workspace concept for turning business knowledge into clear customer conversations. This repository contains a static public walkthrough and the local-first Node application it is based on.

## Telegram Bot with Fieldnote and Agentaus

This branch connects a Telegram group to a Fieldnote business profile. A group member sends an addressed /ask command. The Python bot forwards the question to the local Fieldnote application, which reads the linked business's latest confirmed facts and calls its configured Agentaus gateway. The bot sends the generated reply as a reply to the original group message. Telegram replies stay outside the website's draft history.

| Use case | Example |
| --- | --- |
| Booking information | Draft a customer reply that explains a confirmed group size limit. |
| Updated facts | Change and reconfirm the limit in Fieldnote. The next question should use the updated value. |
| Missing facts | Ask about an unconfirmed price. The reply should acknowledge the information gap. |

### Run and verify

1. Use Node.js 22 or newer and Python 3. On Windows, follow the PowerShell 7.2+ instructions in the integration guide.
2. Create a dedicated Telegram test group and add your test bot. In Fieldnote, choose a test business and confirm the facts suitable for that group.
3. Set the matching group ID, Fieldnote business ID, and bridge token. Enter the Telegram Bot token and Agentaus API key locally, then start Fieldnote and run python telegram-agentaus/bot.py --fieldnote.
4. In the linked group, send /ask@YourBotUsername What is the maximum group size for a booking? Check the confirmed answer and the reply reference. Repeat after updating a confirmed fact, then try a missing fact and a message outside the linked group.

This branch calls the Agentaus gateway through Fieldnote. The separate Harness branch adds the Workbench controller and its job receipts. The cases above are a verification checklist for this checkout. See the integration guide for the exact commands and expected results.

[Telegram integration setup and test cases](docs/telegram-integration.md)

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

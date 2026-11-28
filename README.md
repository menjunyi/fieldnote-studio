# Fieldnote Studio

Fieldnote Studio is a source-grounded workspace concept for turning business knowledge into clear customer conversations. This repository contains a static public walkthrough and the local-first Node application it is based on.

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

The CI workflow runs the offline regression suite and static checks, then deploys the generated `site/` preview to GitHub Pages from `main`.

## Deployment boundary

GitHub Pages hosts only the static preview. The local Node application uses filesystem persistence, account sessions, and an optional private AI gateway; it is not deployed by the Pages workflow. A hosted production backend needs a separately chosen server, durable storage, and its own secret configuration.

All sample businesses and customer messages in `site/` are fictional. Runtime data, local harness files, uploaded material, secrets, and internal acceptance notes are excluded from the public repository.

## Project map

- `site/` — static, interactive public demo and its fictional sample cases.
- `app/`, `routes/`, `lib/`, `public/` — local Node application, API routes, persistence and UI.
- `tests/` — isolated offline regression checks.
- `docs/use-cases.md` — scenario boundaries and acceptance examples.
- `docs/ci-scope.md` — what the pipeline checks and which historical suites remain outside its gate.

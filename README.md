# Fieldnote Studio

Fieldnote Studio is a source-grounded workspace concept for turning business knowledge into clear customer conversations. This repository contains a static public walkthrough and the local-first Node application it is based on.

## Website reply grounding and evaluation

This branch improves the website's Reply to a customer workflow. It supplies only confirmed, non-empty brand facts and verifies drafts against that evidence before saving them. For a follow-up, it uses the previous customer question to resolve references and excludes older generated replies. New conversations start with fresh context, and reply history is scoped to the user and business.

### Run the evaluation

Use Node.js 22 or newer. From the repository root, run the following offline checks:

    node --test tests/reply-grounding.test.js
    node scripts/eval-website-hallucination.mjs validate

The dataset contains 24 fictional customer scenarios: 16 for factual accuracy and eight for conversation context. It includes expected behavior and specific error criteria for each case.

| Check | Result |
| --- | --- |
| Fixed-draft replay with a simulated verifier | Of eight fixed drafts, four unsupported drafts would have been saved by the baseline and none were saved after the verification step. Two drafts passed the verification step. |
| Context regression | The route tests check that follow-ups receive the prior customer question, new threads stay independent, and invalid drafts are excluded from history. |
| Live model comparison | Pending. The scripted fixture results measure test behavior. Actual hallucination and delivery rates require real model outputs and manual labels. |

To measure live outputs, configure AGENTAUS_BASE_URL and AGENTAUS_API_KEY locally, then run node scripts/eval-website-hallucination.mjs collect after.json. Run the same cases against the baseline checkout using the same model. Label the results using the dataset rubric, then run node scripts/eval-website-hallucination.mjs score after.json to report hallucination and reply delivery rates.

This branch also contains a standalone Telegram prototype in bot.py. Run python3 bot.py --demo for its offline example. The website reply verifier and the 24-case dataset apply to website routes. The standalone bot calls Agentaus separately.

[Evaluation guide and scoring rubric](docs/hallucination-evaluation.md) · [24-case website dataset](tests/fixtures/website-hallucination.json)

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

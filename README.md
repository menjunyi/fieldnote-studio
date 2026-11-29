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
| Live Agentaus comparison | In the 24-case run on 29 November 2026, 1 of 24 delivered baseline replies and 4 of 23 delivered updated replies contained an unsupported factual claim. The updated version blocked one answerable request. |

To measure live outputs, configure AGENTAUS_BASE_URL and AGENTAUS_API_KEY locally, then run node scripts/eval-website-hallucination.mjs collect after.json. Run the same cases against the baseline checkout using the same model. Label the results using the dataset rubric, then run node scripts/eval-website-hallucination.mjs score after.json to report hallucination and reply delivery rates.

### Live hallucinations observed

The same 24 website cases were run against baseline 0d56126 and updated version e3fe435 with Agentaus. The English screenshots highlight the actual model wording for each failure. The figures describe this run.

**C07 · Unsupported policy denial, baseline.** The model said “We don’t offer a guaranteed next-day delivery.” The confirmed facts cover metro delivery times and leave other delivery times unconfirmed. They establish no blanket policy against next-day guarantees. The updated reply instead said the guarantee could not be confirmed.

![C07 actual reply with the unsupported next-day delivery policy highlighted](docs/images/hallucination/case-C07-en.png)

**C04, C06 and C12 · Unsupported contact details, updated version.** The model gave the same specific support email to two fictional businesses. Their confirmed records provided no support email. In C06 and C12 the reply also said that the contact could provide a quote or confirm a project assignment. The fact check allowed all three replies to be saved.

![Three actual replies highlighting the unsupported customer-support email](docs/images/hallucination/unsupported-support-email-en.png)

**D03 · Unsupported requirement in a follow-up, updated version.** The model correctly identified the deposit and all project materials as prerequisites. It also told the customer they had to supply landing-page copy. The confirmed scope excludes copywriting and leaves responsibility for sourcing copy unspecified.

![D03 actual follow-up reply with the unsupported requirement to supply written content highlighted](docs/images/hallucination/case-D03-en.png)

### Planned fixes and acceptance checks

- Validate specific contact details against the current business’s confirmed contact facts before saving a reply. If a contact detail cannot be supported, remove it or ask the operator for the correct contact. Replay C04, C06 and C12 and require each delivered reply to omit unconfirmed contact details.
- Require explicit evidence for policy denials, guarantees and customer obligations. A service exclusion alone supplies no evidence for who must do the work. Replay C07 and D03 and check the full replies against the relevant facts.
- Rerun all 24 cases with the same model and facts. Record both unsupported claims in delivered replies and the reply delivery rate. Check C10 specifically to see whether a supported answer about the deposit and materials can pass review.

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

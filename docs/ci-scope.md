# CI coverage

The GitHub-hosted validation job checks JavaScript syntax, verifies static demo asset references, runs the isolated offline suites listed in `package.json`, and builds the static demo artifact. It does not call an AI provider or the production service. A main-branch push publishes the static walkthrough to Pages. The production Mac checks GitHub for a successful validation run of the exact current `main` commit, then deploys that commit and checks its local health endpoint.

The initial repository baseline exposed four older integration suites with failures unrelated to the public static demo: outdated digest response fixtures, review-contract failures, and material-version/export assertions. They are retained for repair but are not release gates until their expected contract and implementation agree:

- `tests/digest-backend.test.js`
- `tests/m03-digest-backend.test.js`
- `tests/m03-frontend-guards.test.js`
- `tests/m03-review-correctness.test.js`
- `tests/m03-version-export.test.js`

The pipeline does not run historical or browser-driven tests outside the listed suites. A green validation workflow means the documented isolated suites and static demo build passed. The local updater then checks the production service health and rolls back on failure. It does not replace browser acceptance of user flows.

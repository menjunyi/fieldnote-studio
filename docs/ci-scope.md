# CI coverage

The GitHub Actions pipeline checks JavaScript syntax, verifies static demo asset references, runs the isolated offline suites listed in `package.json`, and builds the Pages artifact. It does not call an AI provider or the running local service.

The initial repository baseline exposed four older integration suites with failures unrelated to the public static demo: outdated digest response fixtures, review-contract failures, and material-version/export assertions. They are retained for repair but are not release gates until their expected contract and implementation agree:

- `tests/digest-backend.test.js`
- `tests/m03-digest-backend.test.js`
- `tests/m03-frontend-guards.test.js`
- `tests/m03-review-correctness.test.js`
- `tests/m03-version-export.test.js`

`tests/http-e2e.sh` is explicitly deprecated and must not run; it targets a live local service. The CI does not run it. A green pipeline means the documented isolated suites and static demo build passed, not that every historical test file passed.

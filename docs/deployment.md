# Production deployment

## Public entry points

- `https://fieldnote.proairesis.digital/` serves the Node application and API.
- `https://fieldnote.proairesis.digital/demo/` serves the static fictional walkthrough.
- `https://menjunyi.github.io/fieldnote-studio/` remains a static demo. It does not connect to the application backend.

The Proairesis hostname has a valid HTTPS route through the existing Sydney relay. The relay forwards its loopback port 18801 to the Mac application's port 4328.

## Runtime

The Node service runs on the Mac mini at `127.0.0.1:4328`. The Sydney HTTPS relay forwards `fieldnote.proairesis.digital` to that port. The service starts at user login and needs the Mac to remain powered on, connected, and logged in.

Application releases and data are separate:

- Releases: `~/.local/share/fieldnote-studio/releases/<commit-sha>`
- Current release: `~/.local/share/fieldnote-studio/current`
- Production data: `~/.local/share/fieldnote-studio/data`
- Service: `com.junyi.fieldnote-studio`

The data directory is outside Git and is private to the Mac user. Deployments do not copy or reset it. The app uses Secure cookies and checks the configured Host and Origin on write requests. A server-side startup wrapper loads the original app gateway's private local token into memory. The app sends generation requests through that loopback gateway; provider credentials stay outside the app, browser and repository.

PDF and DOCX parsing use a private Python environment at `~/.local/share/fieldnote-studio/python`. Deployment installs the pinned dependencies in `requirements-parser.txt` and sets `FIELDNOTE_PYTHON_BIN`.

## Pipeline

Pull requests and branch pushes run validation on GitHub-hosted runners. A push to `main` also publishes the static walkthrough to GitHub Pages. The production Mac polls the public Actions API and deploys only the exact current `main` commit after its workflow succeeds. It switches to an immutable release directory, restarts the LaunchAgent, and checks `/health`. Failed health checks restore the previous release.

The workflow does not store application credentials or configure AI provider access. Review browser flows on the deployed URL after changing user-facing behavior.

## Mac deployment updater

The public repository does not register a GitHub self-hosted runner. A local LaunchAgent checks the public GitHub Actions API every five minutes, and deploys only when the current `main` commit has a successful `push` run for this workflow. It verifies that the fetched commit SHA matches GitHub's validated run before installing it. Failed health checks restore the prior release. The updater starts when Junyi's Mac user session is logged in.

Install once from a clean, up-to-date `main` checkout on the production Mac with `bash scripts/install-production-updater.sh`. This installs the app LaunchAgent and the updater LaunchAgent. The configured relay connector provides public HTTPS access.

This poller-based flow avoids granting pull-request workflows access to the Mac. GitHub warns that untrusted workflows in public repositories can compromise persistent self-hosted runners: [GitHub Actions secure use guidance](https://docs.github.com/en/actions/reference/security/secure-use).

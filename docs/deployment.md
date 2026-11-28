# Production deployment

## Public entry points

- `https://fieldnote.proairesis.digital/` is the intended Node application and API origin.
- `https://fieldnote.proairesis.digital/demo/` is the intended static fictional walkthrough.
- `https://menjunyi.github.io/fieldnote-studio/` remains a static demo. It does not connect to the application backend.

The Proairesis hostname resolves to the HTTPS relay, but it is not live until the relay's Caddy route and reverse SSH forward are configured.

## Runtime

After initial setup, the Node service runs on the Mac mini at `127.0.0.1:4328`. The intended Sydney HTTPS relay route forwards `fieldnote.proairesis.digital` to that port. The service starts at user login and needs the Mac to remain powered on, connected, and logged in.

Application releases and data are separate:

- Releases: `~/.local/share/fieldnote-studio/releases/<commit-sha>`
- Current release: `~/.local/share/fieldnote-studio/current`
- Production data: `~/.local/share/fieldnote-studio/data`
- Service: `com.junyi.fieldnote-studio`

The data directory is outside Git and is private to the Mac user. Deployments do not copy or reset it. The app uses Secure cookies and accepts write requests only from the exact HTTPS production origin. Production AI generation remains unavailable until a server-side Agentaus gateway is configured.

## Pipeline

Pull requests and branch pushes run validation on GitHub-hosted runners. A push to `main` also publishes the static walkthrough to GitHub Pages. The production Mac polls the public Actions API and deploys only the exact current `main` commit after its workflow succeeds. It switches to an immutable release directory, restarts the LaunchAgent, and checks `/health`. Failed health checks restore the previous release.

The workflow does not store application credentials or configure AI provider access. Review browser flows on the deployed URL after changing user-facing behavior.

## Mac deployment updater

The public repository does not register a GitHub self-hosted runner. A local LaunchAgent checks the public GitHub Actions API every five minutes, and deploys only when the current `main` commit has a successful `push` run for this workflow. It verifies that the fetched commit SHA matches GitHub's validated run before installing it. Failed health checks restore the prior release. The updater starts when Junyi's Mac user session is logged in.

Install once from a clean, up-to-date `main` checkout on the production Mac with `bash scripts/install-production-updater.sh`. This installs the app LaunchAgent and the updater LaunchAgent. The app remains local-only until the HTTPS relay route is configured.

This poller-based flow avoids granting pull-request workflows access to the Mac. GitHub warns that untrusted workflows in public repositories can compromise persistent self-hosted runners: [GitHub Actions secure use guidance](https://docs.github.com/en/actions/reference/security/secure-use).

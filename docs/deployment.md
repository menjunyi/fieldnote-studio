# Production deployment

## Public entry points

- `https://fieldnote.proairesis.digital/` serves the Node application and its API.
- `https://fieldnote.proairesis.digital/demo/` serves the static fictional walkthrough from this repository.
- `https://menjunyi.github.io/fieldnote-studio/` remains a static demo. It does not connect to the application backend.

## Runtime

The Node service runs on the Mac mini at `127.0.0.1:4328`. The existing Sydney HTTPS relay forwards the `fieldnote.proairesis.digital` host to that port. The service starts at user login and needs the Mac to remain powered on, connected, and logged in.

Application releases and data are separate:

- Releases: `~/.local/share/fieldnote-studio/releases/<commit-sha>`
- Current release: `~/.local/share/fieldnote-studio/current`
- Production data: `~/.local/share/fieldnote-studio/data`
- Service: `com.junyi.fieldnote-studio`

The data directory is outside Git and is private to the Mac user. Deployments do not copy or reset it. The app uses Secure cookies and accepts write requests only from the exact HTTPS production origin. Production AI generation remains unavailable until a server-side Agentaus gateway is configured.

## Pipeline

Pull requests and branch pushes run validation on GitHub-hosted runners. Only a push to `main` or a manual workflow run on `main` can select the repository-scoped Mac runner. The deploy job has read-only repository access, checks out the selected commit, switches the application to an immutable release directory, restarts the LaunchAgent, and checks `/health`. Failed health checks restore the previous release symlink.

The public repository does not run pull-request code on the Mac runner. Changes that reach `main` are trusted deployment inputs. GitHub warns that self-hosted runners are persistent machines and are usually unsuitable for public repositories; this runner is separated from pull-request checks and accepts only main-branch deploy jobs. See [GitHub's secure-use guidance](https://docs.github.com/en/actions/reference/security/secure-use).

The workflow does not store application credentials or configure AI provider access. Review browser flows on the deployed URL after changing user-facing behavior.

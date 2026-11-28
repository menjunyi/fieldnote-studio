#!/bin/bash
set -euo pipefail
umask 077

EXPECTED_REPOSITORY="menjunyi/fieldnote-studio"
REPOSITORY_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
BRANCH="$(git -C "$REPOSITORY_ROOT" branch --show-current)"
SHA="$(git -C "$REPOSITORY_ROOT" rev-parse HEAD)"
[[ "$BRANCH" == main ]] || { echo "Run this installer from the main branch." >&2; exit 2; }
[[ "$(git -C "$REPOSITORY_ROOT" remote get-url origin)" == "https://github.com/$EXPECTED_REPOSITORY.git" ]] || {
  echo "The checkout origin is not the production repository." >&2
  exit 2
}
git -C "$REPOSITORY_ROOT" diff --quiet || { echo "The checkout has uncommitted changes." >&2; exit 2; }
git -C "$REPOSITORY_ROOT" diff --cached --quiet || { echo "The checkout has staged changes." >&2; exit 2; }

export GITHUB_REPOSITORY="$EXPECTED_REPOSITORY"
export GITHUB_REF=refs/heads/main
export GITHUB_SHA="$SHA"
bash "$REPOSITORY_ROOT/scripts/deploy-production.sh"

LABEL="com.junyi.fieldnote-deploy-poller"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
RUNNER_LABEL="gui/$(id -u)"
POLLER="$HOME/.local/share/fieldnote-studio/current/scripts/poll-production-deploy.sh"
python3 - "$PLIST" "$POLLER" <<'PY'
import os
import plistlib
import sys

plist_path, poller = sys.argv[1:]
service = {
    "Label": "com.junyi.fieldnote-deploy-poller",
    "ProgramArguments": ["/bin/bash", poller],
    "RunAtLoad": True,
    "StartInterval": 300,
    "StandardOutPath": os.path.expanduser("~/.local/share/fieldnote-studio/logs/poller-launchd.log"),
    "StandardErrorPath": os.path.expanduser("~/.local/share/fieldnote-studio/logs/poller-launchd.log"),
}
os.makedirs(os.path.dirname(plist_path), exist_ok=True)
tmp = plist_path + ".tmp"
with open(tmp, "wb") as stream:
    plistlib.dump(service, stream, fmt=plistlib.FMT_XML, sort_keys=True)
os.chmod(tmp, 0o600)
os.replace(tmp, plist_path)
PY

launchctl bootout "$RUNNER_LABEL" "$PLIST" >/dev/null 2>&1 || true
launchctl bootstrap "$RUNNER_LABEL" "$PLIST"
launchctl kickstart -k "$RUNNER_LABEL/$LABEL"
echo "Installed the Fieldnote production updater. It checks for the latest successful main workflow every five minutes."

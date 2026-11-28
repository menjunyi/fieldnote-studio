#!/bin/bash
set -euo pipefail
umask 077

if [[ "${FIELDNOTE_DEPLOY_LOCK_HELD:-}" != 1 ]]; then
  exec /usr/bin/python3 - "$0" "$@" <<'PY'
import fcntl
import os
import pathlib
import subprocess
import sys

root = pathlib.Path.home() / '.local/share/fieldnote-studio'
root.mkdir(parents=True, exist_ok=True, mode=0o700)
descriptor = os.open(root / 'deploy.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
with os.fdopen(descriptor, 'a') as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print('A Fieldnote deployment is already in progress.')
        sys.exit(0)
    result = subprocess.run(['/bin/bash', sys.argv[1], *sys.argv[2:]], env={**os.environ, 'FIELDNOTE_DEPLOY_LOCK_HELD': '1'})
    sys.exit(result.returncode)
PY
fi

REPOSITORY="menjunyi/fieldnote-studio"
REPOSITORY_URL="https://github.com/$REPOSITORY.git"
API_URL="https://api.github.com/repos/$REPOSITORY/actions/workflows/pipeline.yml/runs?branch=main&event=push&status=success&per_page=1"
INSTALL_ROOT="$HOME/.local/share/fieldnote-studio"
RELEASES="$INSTALL_ROOT/releases"
CURRENT="$INSTALL_ROOT/current"
WORK_ROOT="$INSTALL_ROOT/deploy-work"
LOG_FILE="$INSTALL_ROOT/logs/deploy-poller.log"

mkdir -p "$RELEASES" "$WORK_ROOT" "$(dirname "$LOG_FILE")"
chmod 700 "$INSTALL_ROOT" "$RELEASES" "$WORK_ROOT" "$(dirname "$LOG_FILE")"
exec >>"$LOG_FILE" 2>&1

echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Checking GitHub Actions for a validated main release."

RUN_JSON="$(curl --silent --show-error --fail --max-time 20 \
  -H 'Accept: application/vnd.github+json' \
  -H 'X-GitHub-Api-Version: 2022-11-28' \
  "$API_URL")"
SHA="$(python3 -c 'import json,sys; runs=json.load(sys.stdin).get("workflow_runs", []); run=runs[0] if runs else {}; assert run.get("event")=="push" and run.get("head_branch")=="main" and run.get("conclusion")=="success" and run.get("head_repository",{}).get("full_name")=="menjunyi/fieldnote-studio"; print(run["head_sha"])' <<<"$RUN_JSON")"
[[ "$SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "GitHub returned an invalid commit SHA."; exit 1; }

MAIN_SHA="$(git ls-remote "$REPOSITORY_URL" refs/heads/main | awk 'NR == 1 { print $1 }')"
if [[ "$MAIN_SHA" != "$SHA" ]]; then
  echo "Latest successful main run ($SHA) is not the current main tip ($MAIN_SHA); waiting for CI."
  exit 0
fi

if [[ -L "$CURRENT" && "$(basename "$(readlink "$CURRENT")")" == "$SHA" ]]; then
  echo "Commit $SHA is already deployed."
  exit 0
fi

TEMP="$WORK_ROOT/$SHA-$$"
trap 'rm -rf "${TEMP:-}"' EXIT
git init -q "$TEMP"
git -C "$TEMP" remote add origin "$REPOSITORY_URL"
git -C "$TEMP" fetch --quiet --depth=1 origin "$SHA"
FETCHED_SHA="$(git -C "$TEMP" rev-parse FETCH_HEAD)"
[[ "$FETCHED_SHA" == "$SHA" ]] || { echo "Fetched source SHA did not match the validated SHA."; exit 1; }
git -C "$TEMP" checkout --quiet --detach "$SHA"
GITHUB_REPOSITORY="$REPOSITORY" GITHUB_REF=refs/heads/main GITHUB_SHA="$SHA" \
  bash "$TEMP/scripts/deploy-production.sh"
rm -rf "$TEMP"
TEMP=""
trap - EXIT

echo "[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] Successfully deployed validated commit $SHA."

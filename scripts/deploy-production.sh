#!/bin/bash
set -euo pipefail
umask 077

EXPECTED_REPOSITORY="menjunyi/fieldnote-studio"
EXPECTED_REF="refs/heads/main"
if [[ "${GITHUB_REPOSITORY:-}" != "$EXPECTED_REPOSITORY" || "${GITHUB_REF:-}" != "$EXPECTED_REF" ]]; then
  echo "Refusing deployment outside $EXPECTED_REPOSITORY main." >&2
  exit 2
fi
if [[ ! "${GITHUB_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
  echo "GITHUB_SHA must be a full commit SHA." >&2
  exit 2
fi

REPOSITORY_ROOT="$(cd "$(dirname "$0")/.." && pwd -P)"
INSTALL_ROOT="$HOME/.local/share/fieldnote-studio"
RELEASES="$INSTALL_ROOT/releases"
RELEASE="$RELEASES/$GITHUB_SHA"
CURRENT="$INSTALL_ROOT/current"
DATA_DIR="$INSTALL_ROOT/data"
LOG_DIR="$INSTALL_ROOT/logs"
RUNNER_LABEL="gui/$(id -u)"
SERVICE_LABEL="com.junyi.fieldnote-studio"
PLIST="$HOME/Library/LaunchAgents/$SERVICE_LABEL.plist"
PORT="4328"
DOMAIN="fieldnote.proairesis.digital"

mkdir -p "$RELEASES" "$DATA_DIR" "$LOG_DIR" "$HOME/Library/LaunchAgents"
chmod 700 "$INSTALL_ROOT" "$DATA_DIR" "$LOG_DIR"

PARSER_PYTHON="$INSTALL_ROOT/python/bin/python"
if [[ ! -x "$PARSER_PYTHON" ]]; then
  /usr/bin/python3 -m venv "$INSTALL_ROOT/python"
fi
"$PARSER_PYTHON" -m pip install --disable-pip-version-check --quiet -r "$REPOSITORY_ROOT/requirements-parser.txt"

if [[ ! -d "$RELEASE" ]]; then
  STAGING="$RELEASES/.staging-$GITHUB_SHA-$$"
  trap 'rm -rf "${STAGING:-}"' EXIT
  mkdir -p "$STAGING"
  for directory in app lib routes public site scripts; do
    cp -R "$REPOSITORY_ROOT/$directory" "$STAGING/$directory"
  done
  cp "$REPOSITORY_ROOT/package.json" "$STAGING/package.json"
  cp "$REPOSITORY_ROOT/requirements-parser.txt" "$STAGING/requirements-parser.txt"
  mv "$STAGING" "$RELEASE"
  STAGING=""
  trap - EXIT
fi

NODE_BIN="/Users/junyi/.local/bin/node"
if [[ ! -x "$NODE_BIN" ]] || [[ "$($NODE_BIN --version)" != v24.* ]]; then
  echo "The verified Node.js 24 runtime is unavailable." >&2
  exit 2
fi
PLIST_BACKUP=""
if [[ -f "$PLIST" ]]; then
  PLIST_BACKUP="$(mktemp "$INSTALL_ROOT/.launchagent-previous.XXXXXX")"
  cp "$PLIST" "$PLIST_BACKUP"
fi
cleanup_plist_backup() {
  /usr/bin/python3 - "$PLIST_BACKUP" <<'PY'
import pathlib
import sys
if sys.argv[1]:
    pathlib.Path(sys.argv[1]).unlink(missing_ok=True)
PY
}
trap cleanup_plist_backup EXIT
python3 - "$PLIST" "$NODE_BIN" "$CURRENT" "$DATA_DIR" "$LOG_DIR" "$PORT" "$DOMAIN" <<'PY'
import os
import plistlib
import sys

plist_path, node, current, data_dir, log_dir, port, domain = sys.argv[1:]
service = {
    "Label": "com.junyi.fieldnote-studio",
    "ProgramArguments": [node, os.path.join(current, "scripts", "production-start.mjs")],
    "WorkingDirectory": current,
    "RunAtLoad": True,
    "KeepAlive": True,
    "ThrottleInterval": 10,
    "EnvironmentVariables": {
        "NODE_ENV": "production",
        "PORT": port,
        "FIELDNOTE_DATA_DIR": data_dir,
        "FIELDNOTE_ALLOWED_HOSTS": f"{domain},127.0.0.1:{port},localhost:{port}",
        "FIELDNOTE_ALLOWED_ORIGINS": f"https://{domain},http://127.0.0.1:{port},http://localhost:{port}",
        "FIELDNOTE_SECURE_COOKIES": "1",
        "FIELDNOTE_PYTHON_BIN": os.path.expanduser("~/.local/share/fieldnote-studio/python/bin/python"),
        "FIELDNOTE_GATEWAY_TOKEN_FILE": os.path.expanduser("~/Documents/GitHub/agentau-harness/harness/.runtime/gateway-token"),
        "AGENTAUS_BASE_URL": "http://127.0.0.1:8821/api/gateway",
        "AGENTAUS_MODEL": "agentaus.v1",
    },
    "StandardOutPath": os.path.join(log_dir, "stdout.log"),
    "StandardErrorPath": os.path.join(log_dir, "stderr.log"),
}
os.makedirs(os.path.dirname(plist_path), exist_ok=True)
tmp = plist_path + ".tmp"
with open(tmp, "wb") as stream:
    plistlib.dump(service, stream, fmt=plistlib.FMT_XML, sort_keys=True)
os.chmod(tmp, 0o600)
os.replace(tmp, plist_path)
PY

PREVIOUS=""
if [[ -L "$CURRENT" ]]; then PREVIOUS="$(readlink "$CURRENT")"; fi
switch_to() {
  local target="$1"
  local next="$CURRENT.next"
  rm -f "$next"
  ln -s "$target" "$next"
  /usr/bin/python3 - "$next" "$CURRENT" <<'PY'
import os
import sys
os.replace(sys.argv[1], sys.argv[2])
PY
}
restart_service() {
  launchctl bootout "$RUNNER_LABEL" "$PLIST" >/dev/null 2>&1 || true
  launchctl bootstrap "$RUNNER_LABEL" "$PLIST" || return 1
  launchctl kickstart -k "$RUNNER_LABEL/$SERVICE_LABEL" || return 1
}
restore_previous() {
  echo "Production health check failed; restoring the previous release." >&2
  launchctl bootout "$RUNNER_LABEL" "$PLIST" >/dev/null 2>&1 || true
  if [[ -n "$PREVIOUS" ]]; then switch_to "$PREVIOUS"; else rm -f "$CURRENT"; fi
  if [[ -n "$PLIST_BACKUP" ]]; then
    cp "$PLIST_BACKUP" "$PLIST"
    launchctl bootstrap "$RUNNER_LABEL" "$PLIST" >/dev/null 2>&1 || true
    launchctl kickstart -k "$RUNNER_LABEL/$SERVICE_LABEL" >/dev/null 2>&1 || true
  else
    /usr/bin/python3 - "$PLIST" <<'PY'
import pathlib
import sys
pathlib.Path(sys.argv[1]).unlink(missing_ok=True)
PY
  fi
  exit 1
}

switch_to "$RELEASE"
if ! restart_service; then restore_previous; fi
healthy=0
for _ in $(seq 1 20); do
  if curl --silent --show-error --fail --max-time 2 \
    -H "Host: $DOMAIN" "http://127.0.0.1:$PORT/health" >/dev/null; then
    healthy=1
    break
  fi
  sleep 1
done
if [[ "$healthy" != 1 ]]; then restore_previous; fi

echo "Deployed $GITHUB_SHA; local application health is ready at 127.0.0.1:$PORT."

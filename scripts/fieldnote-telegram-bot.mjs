#!/usr/bin/env node
// Fieldnote Telegram bot — explicit entry point.
//
// This script is the ONLY process entry point that starts the Long Polling
// transport. Importing this module (or any lib module) NEVER starts polling.
// The transport is started only when this file is executed directly
// (require.main === module), and only after a fail-closed configuration check.
//
// Startup contract (fail closed):
//   * FIELDNOTE_TG_OWNER_IDS must be set to a non-empty, valid owner allowlist.
//   * FIELDNOTE_TG_TOKEN_FILE must point to a private, 0600, owner-only,
//     <=1024-byte regular file holding the ROTATED Telegram bot token. The token
//     value is loaded by lib/bot-transport.js at startPolling() through the
//     restricted-descriptor pattern; it is never read/printed/persisted here.
//   * If either is missing or invalid, the process exits non-zero and NEVER
//     opens a network connection.
//
// Shutdown: SIGINT and SIGTERM trigger a graceful stop of the poller (abort the
// in-flight long poll, persist the offset) then exit 0.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// ---- Script / repository path resolution ---------------------------------
// Convert this module's import.meta.url into a real filesystem path. NEVER pass
// a URL object to pathToFileURL; fileURLToPath does the decoding for us.
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
// Repository root = parent of scripts/ (i.e. the Fieldnote repo).
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

// ---- CommonJS lib loading ------------------------------------------------
// `createRequire` gives us a require bound to this ESM module so the three
// CommonJS lib modules (bot-config, bot-transport, bot-service) resolve and
// export reliably, including their internal relative requires (./bot-gate,
// ./bot-adapter, ./bot-pending, etc.).
const requireCjs = createRequire(import.meta.url);
const config = requireCjs('../lib/bot-config.js');
const transport = requireCjs('../lib/bot-transport.js');
const service = requireCjs('../lib/bot-service.js');

const RUNTIME_DATA = process.env.FIELDNOTE_RUNTIME_DATA || '';

// Resolve the runtime data directory. It is the sole authoritative persistence
// path (guest-only, never in git). Absent env -> fail closed.
if (!RUNTIME_DATA) {
  console.error('FIELDNOTE_RUNTIME_DATA is not set. Refusing to start the bot.');
  process.exit(1);
}

// ---- Fail-closed pre-flight (mirrors transport.startPolling but before any
// network I/O so we never even construct a poller when misconfigured). ----
const preflight = config.runnable();
if (!preflight.ok) {
  console.error('Fieldnote Telegram bot refused to start: ' + preflight.reason);
  process.exit(1);
}

// ---- Wire an update from the transport into the service layer. ----
// ctx.runtimeData comes from the running process env (authoritative path).
const onUpdate = async (ctx) => {
  const result = await service.handleOwnerMessage({
    senderId: ctx.senderId,
    text: ctx.text,
    update: ctx.update,
    runtimeData: RUNTIME_DATA,
    reply: ctx.reply,
    edit: ctx.edit,
    // Harness capability slots: the Harness exposes no documented bot-callable
    // API/SDK on this host, so applyChange/publish/skillExecute are NOT injected.
    // /confirm therefore returns 'unsupported' truthfully, and skill_run is only
    // allowed for safe pure-content skills executed in the model.
    harness: null,
    groundingFiles: buildGroundingFiles(),
    timeoutMs: 120000,
  });
  const text = (result && result.replyText) ? result.replyText : 'Nothing was processed.';
  await ctx.reply(text);
  return result;
};

// Candidate repo files for answer grounding. Fields are discovered from the
// repository root at startup (bounded, present-day files only). Never include
// the runtime data dir, dot-directories or git internals.
function buildGroundingFiles() {
  const repoRoot = configDotGitSafe();
  const candidates = [];
  const rootReal = repoRoot ? safeRealpath(repoRoot) : '';
  const walk = (dir, rel) => {
    if (!rootReal) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === '.agentau') continue;
      // Never recurse into or emit directories: only regular files are context.
      if (!ent.isFile()) continue;
      const full = path.join(dir, ent.name);
      const relPath = rel ? rel + '/' + ent.name : ent.name;
      if (!/\.(md|js|mjs|json|yml|yaml|txt)$/.test(ent.name)) continue;
      // Symlink rejection + containment: resolve the real path and require it to
      // be a regular file inside the repository root.
      if (!isContainedRegularFile(full, rootReal)) continue;
      candidates.push({ path: relPath });
    }
  };
  if (repoRoot) walk(repoRoot, '');
  return candidates.slice(0, 200);
}

// Resolve a path to its real (symlink-free) canonical form, or '' on failure.
function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch (e) {
    return '';
  }
}

// True only when `full` realpaths to a REGULAR file whose real path stays inside
// rootReal. Following the realpath rejects symlinks that point outside the repo,
// and the containment check rejects any path that resolves outside rootReal.
function isContainedRegularFile(full, rootReal) {
  if (!rootReal) return false;
  const real = safeRealpath(full);
  if (!real || real === rootReal) return false;
  if (real !== path.resolve(full)) {
    // realpath differs -> the entry is a symlink (or non-canonical); reject it.
    return false;
  }
  if (!real.startsWith(rootReal + path.sep)) return false;
  try {
    return fs.statSync(real).isFile();
  } catch (e) {
    return false;
  }
}

// Resolve the repository root used for answer grounding. Prefer the workspace
// env; fall back to the parent of scripts/ (derived from SCRIPT_PATH, never a
// URL object). Never the runtime data dir.
function configDotGitSafe() {
  const ws = process.env.FIELDNOTE_WORKSPACE;
  if (ws && ws !== RUNTIME_DATA) return ws;
  return REPO_ROOT;
}

// ---- Entry gate + graceful shutdown. ----
// Compare the real path of process.argv[1] with the real path of this script so
// only direct execution (not accidental import + argv[1]) starts the poller.
const isEntry = (() => {
  const arg0 = process.argv[1];
  if (!arg0) return false;
  const realArg = safeRealpath(arg0);
  const realScript = safeRealpath(SCRIPT_PATH);
  return Boolean(realArg && realScript && realArg === realScript);
})();

if (isEntry) {
  const controller = new AbortController();
  let transportHandle = null;

  const shutdown = async (sig) => {
    console.log('Fieldnote Telegram bot received ' + sig + '; stopping gracefully…');
    if (transportHandle && typeof transportHandle.stop === 'function') transportHandle.stop();
    else controller.abort();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const started = await transport.startPolling(RUNTIME_DATA, {
    onUpdate,
    signal: controller.signal,
  });
  if (!started.ok) {
    console.error('Fieldnote Telegram bot could not start: ' + (started.reason || 'unknown'));
    process.exitCode = 1;
  } else {
    transportHandle = started;
    console.log('Fieldnote Telegram bot started (no network activity is guaranteed until a configured token is present).');
    // Keep the process alive while the poller loop runs.
    try {
      const done = await started.done;
      if (done && done.ok) process.exitCode = 0;
    } catch (e) {
      console.error('Poller loop failed: ' + ((e && e.message) || 'unknown'));
      process.exitCode = 1;
    }
  }
}

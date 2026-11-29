#!/usr/bin/env node
// Fieldnote Telegram HOST bridge worker (run on the Mac host, NOT inside the
// isolated AgentAU Linux VM).
//
// Purpose
//   The repository bot entry point (scripts/fieldnote-telegram-bot.mjs) runs
//   inside the AgentAU VM where no Harness API is reachable. This worker is the
//   HOST-side counterpart: it reuses the same Telegram long-poll transport
//   (lib/bot-transport.js), the same fail-closed private numeric owner gate
//   (lib/bot-gate.js via bot-transport), and the same rotated-token file checks
//   (lib/bot-config.js), but instead of calling Agentaus directly it relays
//   owner messages to the verified loopback-only AgentAU Workbench UI API at
//   http://127.0.0.1:9422.
//
// Security contract (FAIL CLOSED)
//   * Default-deny: only PRIVATE chat messages from a canonical numeric owner id
//     (FIELDNOTE_TG_OWNER_IDS) reach the Harness. Everything else is dropped or
//     answered with the coarse non-sensitive transport refusal text.
//   * The Telegram bot token is read ONLY by lib/bot-transport.js at
//     startPolling() through the restricted-descriptor pattern (O_RDONLY|O_NOFOLLOW,
//     0600, owner, <=1024 bytes). It is never read, logged or persisted here.
//   * Only the session ID and minimal bot state are persisted, under
//     FIELDNOTE_RUNTIME_DATA on the host, outside the repository.
//   * This worker NEVER calls Agentaus directly, never starts the Telegram
//     poller on import, and makes no network calls except the loopback Harness
//     UI and the existing Telegram transport.
//
// Permissions (applied in deterministic code, not by the model)
//   * Harness computer and browser capabilities are configured PER SESSION via
//     client.configureSession({sessionId, computerEnabled:true, browserEnabled:true})
//     in ensureSession()/handleOwnerMemoryCommand() before any message is
//     submitted. This is static owner-authorised enablement, never decided per
//     message and no message text is read to infer capability intent.
//   * Deploy/publish is never treated as blanket-approved by owner allowlisting.
//     The Harness processes the submitted request under its normal confirmation
//     rules (proposed diff + explicit confirmation). This worker only relays.
//
// Shutdown: SIGINT and SIGTERM trigger a graceful stop of the poller (abort the
// running HTTP request and request a clean exit code).
import { createWorkbenchClient } from '../lib/workbench-client.mjs';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

// ---- Script / repository path resolution ---------------------------------
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

// ---- CommonJS lib loading ------------------------------------------------
const requireCjs = createRequire(import.meta.url);
const config = requireCjs('../lib/bot-config.js');
const transport = requireCjs('../lib/bot-transport.js');

// ---- Configuration --------------------------------------------------------
// The Workbench client is dependency-injected via makeWorkerDeps (test seam).
// createWorkbenchClient is called ONCE by the factory; real use targets the
// verified loopback-only Workbench UI at 127.0.0.1:9422.
const DEFAULT_WORKBENCH_BASE = 'http://127.0.0.1:9422';

const RUNTIME_DATA = process.env.FIELDNOTE_RUNTIME_DATA || '';

// Owner memory limits (bounded size, fail closed on overrun).
const OWNER_NOTE_MAX_CHARS = 1000;    // per note
const OWNER_NOTE_MAX_COUNT = 50;      // per owner
const OWNER_NOTE_MAX_TOTAL_CHARS = 20000; // per owner across all notes

// Persisted per-owner state file (session id + minimal bot state ONLY).
//   <runtimeData>/host-worker/sessions.json -> { [senderKey]: { sessionId, updatedAt } }
function makeSessionsFile(runtimeData) {
  return path.join(runtimeData, 'host-worker', 'sessions.json');
}

// Persisted per-owner notes (memory), kept strictly separate from sessions:
//   <runtimeData>/host-worker/memory/<senderId>.json -> { notes: [string], updatedAt }
// File mode is forced to 0600, owned by the current user, on a 0700 directory.
function makeMemoryFile(runtimeData, senderId) {
  return path.join(runtimeData, 'host-worker', 'memory', String(senderId) + '.json');
}

// ---------------------------------------------------------------------------
// Dependency-injected factory (test seam). Returns the real onUpdate handler
// wired to a client and runtimeData so offline tests can inject a fake client
// and a temporary runtime dir without touching the live worker or Telegram.
// Real entry uses createWorkbenchClient (real fetch at the fixed loopback base)
// and FIELDNOTE_RUNTIME_DATA.
// ---------------------------------------------------------------------------
export function createHostWorker({ runtimeData = RUNTIME_DATA, client } = {}) {
  if (!runtimeData) throw new Error('createHostWorker: runtimeData is required');
  if (!client || typeof client.submitAndWait !== 'function' || typeof client.createSession !== 'function' || typeof client.configureSession !== 'function') {
    throw new Error('createHostWorker: a workbench client with createSession/configureSession/submitAndWait is required');
  }

  const sessionsFile = () => makeSessionsFile(runtimeData);
  const memoryFile = (senderId) => makeMemoryFile(runtimeData, senderId);

  async function loadMemory(senderId) {
    if (!runtimeData || !senderId) return { ok: false, reason: 'no_runtime_data' };
    try {
      const raw = await fsp.readFile(memoryFile(senderId), 'utf8');
      const obj = JSON.parse(raw);
      const notes = Array.isArray(obj && obj.notes) ? obj.notes.filter((n) => typeof n === 'string' && n) : [];
      return { ok: true, notes: notes.slice(0, OWNER_NOTE_MAX_COUNT) };
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: true, notes: [] };
      // Corrupt/oversized memory for this owner fails closed to empty rather than guessing.
      return { ok: true, notes: [] };
    }
  }

  async function saveMemory(senderId, notes) {
    if (!runtimeData || !senderId) return { ok: false, reason: 'no_runtime_data' };
    const dir = path.join(runtimeData, 'host-worker', 'memory');
    try {
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      // Ensure the owner's per-owner memory dir is restrictive even if pre-created.
      try { await fsp.chmod(dir, 0o700); } catch (e) { /* best effort */ }
      const target = memoryFile(senderId);
      const tmp = target + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify({ notes, updatedAt: new Date().toISOString() }, null, 2), { encoding: 'utf8', mode: 0o600 });
      await fsp.chmod(tmp, 0o600);
      // Atomic replace: rename the fully-written temp over the target.
      await fsp.rename(tmp, target);
      try { await fsp.chmod(target, 0o600); } catch (e) { /* best effort */ }
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: 'memory_write_failed' };
    }
  }

  async function loadSessions() {
    if (!runtimeData) return { ok: false, reason: 'no_runtime_data' };
    try {
      const raw = await fsp.readFile(sessionsFile(), 'utf8');
      const obj = JSON.parse(raw);
      const out = {};
      if (obj && typeof obj === 'object') {
        for (const k of Object.keys(obj)) {
          const v = obj[k];
          if (v && typeof v.sessionId === 'string' && v.sessionId) {
            out[k] = { sessionId: v.sessionId, updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : new Date().toISOString() };
          }
        }
      }
      return { ok: true, sessions: out };
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: true, sessions: {} };
      return { ok: false, reason: 'sessions_read_failed' };
    }
  }

  async function saveSession(senderKey, sessionId) {
    if (!runtimeData || !senderKey || !sessionId) return { ok: false, reason: 'bad_args' };
    const loaded = await loadSessions();
    const sessions = loaded.ok && loaded.sessions ? loaded.sessions : {};
    sessions[senderKey] = { sessionId, updatedAt: new Date().toISOString() };
    try {
      await fsp.mkdir(path.join(runtimeData, 'host-worker'), { recursive: true });
      await fsp.writeFile(sessionsFile(), JSON.stringify(sessions, null, 2), { encoding: 'utf8', mode: 0o600 });
      try { await fsp.chmod(sessionsFile(), 0o600); } catch (e) { /* best effort */ }
      return { ok: true };
    } catch (e) {
      return { ok: false, reason: 'sessions_write_failed' };
    }
  }

  // Ensure a session exists for a sender key, configuring it (or re-configuring
  // a saved one) with computer/browser capabilities BEFORE any chat. Uses
  // client.createSession() and the returned .id (never guessed from response
  // shape). Returns { ok:true, sessionId } or { ok:false, reason }.
  async function ensureSession(senderKey) {
    const loaded = await loadSessions();
    const saved = loaded.ok && loaded.sessions && loaded.sessions[senderKey];
    if (saved && saved.sessionId) {
      // Re-configure the saved session (idempotent) so capabilities are per-session.
      try {
        const conf = await client.configureSession({ sessionId: saved.sessionId, computerEnabled: true, browserEnabled: true });
        if (!conf || conf.id !== saved.sessionId) return { ok: false, reason: 'session_configure_failed' };
        return { ok: true, sessionId: saved.sessionId };
      } catch (e) {
        return { ok: false, reason: 'session_configure_failed' };
      }
    }
    let view;
    try {
      view = await client.createSession();
    } catch (e) {
      return { ok: false, reason: 'session_create_failed' };
    }
    const sessionId = view && view.id;
    if (!sessionId) return { ok: false, reason: 'no_session_id' };
    try {
      const conf = await client.configureSession({ sessionId, computerEnabled: true, browserEnabled: true });
      if (!conf || conf.id !== sessionId) return { ok: false, reason: 'session_configure_failed' };
    } catch (e) {
      return { ok: false, reason: 'session_configure_failed' };
    }
    const persisted = await saveSession(senderKey, sessionId);
    if (!persisted.ok) return { ok: false, reason: 'session_not_persisted' };
    return { ok: true, sessionId };
  }

  // Clear ONLY this owner's notes and start/switch to a FRESH Harness session.
  async function freshSessionForKey(senderKey) {
    const cleared = await saveMemory(senderKey, []);
    if (!cleared.ok) return { handled: true, replyText: 'Your notes could not be cleared. Nothing was changed.' };
    let created;
    try {
      created = await client.createSession();
    } catch (e) {
      return { handled: true, replyText: 'Your notes were cleared, but a fresh session could not be created.' };
    }
    const sessionId = created && created.id;
    if (!sessionId) return { handled: true, replyText: 'Your notes were cleared, but the fresh session could not be identified.' };
    let conf = null;
    try {
      conf = await client.configureSession({ sessionId, computerEnabled: true, browserEnabled: true });
    } catch (e) {
      conf = null;
    }
    if (!conf || conf.id !== sessionId) return { handled: true, replyText: 'Your notes were cleared, but the fresh session could not be configured.' };
    const persisted = await saveSession(senderKey, sessionId);
    if (!persisted.ok) return { handled: true, replyText: 'Your notes were cleared, but the fresh session could not be persisted.' };
    return { handled: true, replyText: 'Your notes were cleared and a clean Harness session was started for you. Old session history is not deleted; it is no longer used.' };
  }

  // Private owner memory commands (/remember, /memory, /forget). Owner-only,
  // handled locally WITHOUT touching the Harness or another owner's data.
  // Returns { handled:boolean, replyText? }.
  async function handleOwnerMemoryCommand(senderKey, text) {
    const bodyText = typeof text === 'string' ? text : '';
    if (bodyText === '/forget') {
      return freshSessionForKey(senderKey);
    }
    if (bodyText === '/memory') {
      const mem = await loadMemory(senderKey);
      const sessions = await loadSessions();
      const sess = sessions.ok && sessions.sessions && sessions.sessions[senderKey];
      const notes = mem.ok && mem.notes ? mem.notes : [];
      const countLine = 'You have ' + notes.length + ' stored note' + (notes.length === 1 ? '' : 's') + '.';
      const sessionLine = sess && sess.sessionId ? 'Active Harness session: yes.' : 'Active Harness session: none yet.';
      if (notes.length === 0) return { handled: true, replyText: countLine + ' ' + sessionLine + ' Use /remember <text> to store a note.' };
      const list = notes.map((n, i) => (i + 1) + '. ' + n).join('\n');
      return { handled: true, replyText: countLine + ' ' + sessionLine + '\n' + list };
    }
    if (bodyText === '/remember' || bodyText.startsWith('/remember ')) {
      const note = bodyText === '/remember' ? '' : bodyText.slice('/remember '.length).trim();
      if (!note) return { handled: true, replyText: 'Use /remember <text> to store a note for yourself.' };
      if (Array.from(note).length > OWNER_NOTE_MAX_CHARS) {
        return { handled: true, replyText: 'That note is too long (max ' + OWNER_NOTE_MAX_CHARS + ' characters).' };
      }
      const mem = await loadMemory(senderKey);
      const notes = mem.ok && mem.notes ? mem.notes : [];
      if (notes.length >= OWNER_NOTE_MAX_COUNT) {
        return { handled: true, replyText: 'You have reached the note limit. Use /forget to clear your notes.' };
      }
      const total = notes.reduce((s, n) => s + Array.from(n).length, 0) + Array.from(note).length;
      if (total > OWNER_NOTE_MAX_TOTAL_CHARS) {
        return { handled: true, replyText: 'Your notes are at the total size limit. Use /forget to clear them.' };
      }
      notes.push(note);
      const saved = await saveMemory(senderKey, notes);
      if (!saved.ok) return { handled: true, replyText: 'Your note could not be stored. Nothing was changed.' };
      return { handled: true, replyText: 'Note stored for you (' + notes.length + ' total).' };
    }
    return { handled: false };
  }

  // Wire an update from the transport into the Harness relay. Returns
  // { ok:true, replyText } or { ok:false, replyText } where replyText is always a
  // short, non-sensitive status for Telegram.
  const onUpdate = async (ctx) => {
    const senderId = ctx.senderId;
    const text = ctx.text;
    const isGroup = ctx.chatType === 'group' || ctx.chatType === 'supergroup';

    // 0. Owner memory commands (/remember, /memory, /forget) are owner-only and
    //    handled locally WITHOUT touching the Harness or another owner's data.
    //    /forget clears only THIS owner's notes and swaps to a fresh session.
    //    They are never accepted from group/supergroup conversations.
    if (!isGroup) {
      const memCmd = await handleOwnerMemoryCommand(senderId, text);
      if (memCmd.handled) {
        await ctx.reply(memCmd.replyText);
        return { ok: true, replyText: memCmd.replyText };
      }
    }

    // 1. Group/supergroup requests are allowed ONLY through isOwnerGroupMention
    //    (enforced deterministically in lib/bot-gate.js via the transport). A group
    //    request is keyed by BOTH the owner numeric id and the Telegram chat id
    //    (owner+chat session key) so one group can never read another chat's
    //    session. Private owner sessions keep the legacy senderId-only key.
    const chatId = ((ctx.update || {}).message || {}).chat ? ((ctx.update.message || {}).chat || {}).id : 0;
    const sessionKey = isGroup ? (String(senderId) + ':' + String(chatId)) : String(senderId);

    // 2. Ensure a per-chat session exists, configured, and persisted (session ID only).
    let sess;
    try {
      sess = await ensureSession(sessionKey);
    } catch (e) {
      await ctx.reply('A session could not be prepared for this chat. Nothing was submitted.');
      return { ok: false, replyText: 'session_preparation_failed' };
    }
    if (!sess.ok) {
      await ctx.reply('A session could not be prepared for this chat. Nothing was submitted.');
      return { ok: false, replyText: sess.reason || 'session_preparation_failed' };
    }

    // 2b. Compose the forwarded message: the owner's ORIGINAL text plus their own
    //     private notes (when this is a private chat), so the Harness has the
    //     Fieldnote context. Group requests never get notes (NO group memory).
    let forwarded = text;
    if (!isGroup) {
      const mem = await loadMemory(senderId);
      if (mem.ok && Array.isArray(mem.notes) && mem.notes.length > 0) {
        forwarded = text + '\n\n[Your stored notes]\n' + mem.notes.map((n, i) => (i + 1) + '. ' + n).join('\n');
      }
    }

    // 3. Submit the owner's ORIGINAL message (plus their own notes, when private)
    //    so the Harness answers Fieldnote questions, invokes discovered repository
    //    skills, edits repo code, and handles explicitly requested deploy tasks
    //    under the Harness's normal confirmation rules. submitAndWait submits once
    //    and polls ONLY this session for the matching structured completion; it
    //    never auto-resubmits and only the bounded completion summary is returned.
    let completion;
    try {
      completion = await client.submitAndWait({
        sessionId: sess.sessionId,
        message: forwarded,
        computerEnabled: true,
        browserEnabled: true,
      });
    } catch (e) {
      const code = (e && e.code) || 'unknown';
      // Truthful outcome-not-confirmed text: the message WAS submitted, but the
      // outcome could not be confirmed (transport/timeout/uncertain/stopped/
      // incomplete/aborted). Never claim nothing was processed after submission;
      // never auto-resubmit.
      const reason =
        code === 'timeout' ? 'the request timed out' :
        code === 'uncertain' ? 'the outcome could not be confirmed' :
        code === 'stopped' ? 'the session stopped before finishing' :
        code === 'incomplete' ? 'the session ended without a completion' :
        code === 'aborted' ? 'the request was aborted' :
        code === 'superseded' ? 'a newer request superseded this one' :
        code === 'blocked' ? 'the request needs more input' :
        'an unexpected error occurred';
      const msg = 'Your message was submitted, but ' + reason + '. Result not confirmed; it may still be running. It will not be re-submitted automatically.';
      await ctx.reply(msg);
      return { ok: false, replyText: msg, outcome: 'not_confirmed', code };
    }

    // 4. Relay only the bounded structured completion summary (no tool logs).
    const replyText = completion.summary || '';
    await ctx.reply(replyText);
    return { ok: true, replyText, status: completion.status };
  };

  return { onUpdate };
}

// ---- Entry gate + graceful shutdown. --------------------------------------
function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch (e) {
    return '';
  }
}

const isEntry = (() => {
  const arg0 = process.argv[1];
  if (!arg0) return false;
  const realArg = safeRealpath(arg0);
  const realScript = safeRealpath(SCRIPT_PATH);
  return Boolean(realArg && realScript && realArg === realScript);
})();

if (isEntry) {
  // Fail-closed pre-flight (before any network I/O) runs ONLY when directly
  // executed; import must be side-effect free (no exit, no polling).
  if (!RUNTIME_DATA) {
    console.error('FIELDNOTE_RUNTIME_DATA is not set. Refusing to start the host worker.');
    process.exit(1);
  }

  const preflight = config.runnable();
  if (!preflight.ok) {
    console.error('Fieldnote Telegram host worker refused to start: ' + preflight.reason);
    process.exit(1);
  }

  // Real entry creates a real client (loopback Workbench UI) and the real
  // runtime data dir, then starts the transport with the real handler.
  let worker;
  try {
    worker = createHostWorker({ runtimeData: RUNTIME_DATA, client: createWorkbenchClient() });
  } catch (e) {
    console.error('Fieldnote Telegram host worker could not be constructed: ' + ((e && e.message) || 'unknown'));
    process.exit(1);
  }
  const onUpdate = worker.onUpdate;

  const controller = new AbortController();
  let transportHandle = null;

  const shutdown = async (sig) => {
    console.log('Fieldnote Telegram host worker received ' + sig + '; stopping gracefully…');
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
    console.error('Fieldnote Telegram host worker could not start: ' + (started.reason || 'unknown'));
    process.exitCode = 1;
  } else {
    transportHandle = started;
    console.log('Fieldnote Telegram host worker started (no network activity is guaranteed until a configured token is present).');
    try {
      const done = await started.done;
      if (done && done.ok) process.exitCode = 0;
    } catch (e) {
      console.error('Poller loop failed: ' + ((e && e.message) || 'unknown'));
      process.exitCode = 1;
    }
  }
}

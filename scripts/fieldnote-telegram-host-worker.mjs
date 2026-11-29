#!/usr/bin/env node
// Fieldnote Telegram HOST bridge worker (run on the Mac host, NOT inside the
// isolated AgentAU Linux VM).
//
// Purpose
//   The repository bot entry point (scripts/fieldnote-telegram-bot.mjs) runs
//   inside the AgentAU VM where no Harness API is reachable. This worker is the
//   HOST-side counterpart: it reuses the same Telegram long-poll transport
//   (lib/bot-transport.js), the same fail-closed numeric owner gate
//   (lib/bot-gate.js via bot-transport), and the same rotated-token file checks
//   (lib/bot-config.js), but instead of calling Agentaus directly it relays
//   owner messages to the verified loopback-only AgentAU Workbench UI API at
//   http://127.0.0.1:9422.
//
// Security contract (FAIL CLOSED)
//   * Default-deny: only messages from a canonical numeric owner id
//     (FIELDNOTE_TG_OWNER_IDS) reach the Harness — either PRIVATE chat messages
//     from an allowlisted owner, or GROUP/SUPERGROUP messages that come from an
//     allowlisted owner AND carry an exact structured @bot mention of this bot
//     (deterministic mention-entity gating via isOwnerGroupMention in
//     lib/bot-gate.js, never natural-language heuristics). Everything else is
//     dropped or answered with the coarse non-sensitive transport refusal text.
//   * Group/supergroup sessions are isolated by the owner+chat pair. Shared,
//     owner-approved project facts may be included; private owner notes and
//     memory commands stay private-only. No group can read another group's or
//     the owner's private session or notes.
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
import { startHealthServer } from '../lib/bot-health.mjs';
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
const sharedMemory = requireCjs('../lib/bot-shared-memory.js');
const QRCode = requireCjs('qrcode');

// English-only replies (owner decision 2026-11-29).
export const UNSUPPORTED_LANGUAGE_REPLY = 'Sorry, this language is not supported. Please send your message in English.';
export const INVALID_REPLY_TEXT = 'Sorry, I could not produce a valid English reply. Please try again in English.';

// True when every letter in text is Latin script. Digits, punctuation, symbols
// and emoji are allowed. Used only to validate the bot's own outgoing text.
export function isLatinScriptText(text) {
  for (const ch of String(text || '')) {
    if (/\p{L}/u.test(ch) && !/\p{Script=Latin}/u.test(ch)) return false;
  }
  return true;
}

export function welcomeText(username, isGroup = false) {
  const handle = username ? '@' + username : '';
  if (isGroup) {
    return 'Hi! I am the Fieldnote Studio assistant. I only support English.\n\n' +
      'Ask me a question by mentioning me: ' + (handle || '@bot') + ' <your question>\n' +
      'or send: /ask' + handle + ' <your question>\n' +
      'To get a QR code that adds me to another group, send /invite' + handle + '.';
  }
  return 'Hi! I am the Fieldnote Studio assistant. I only support English.\n\n' +
    'In a group, send: ' + (handle || '@bot') + ' <your question>\n' +
    'In this private chat, type your question directly.\n' +
    'To add ' + (handle || 'this bot') + ' to a group, send /invite here.';
}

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

  // Start a fresh Harness session for this owner. /new-session preserves notes;
  // /forget explicitly clears them before switching sessions.
  async function newSessionForKey(senderKey, { clearNotes = false } = {}) {
    if (clearNotes) {
      const cleared = await saveMemory(senderKey, []);
      if (!cleared.ok) return { handled: true, replyText: 'Your notes could not be cleared. Nothing was changed.' };
    }
    const failurePrefix = clearNotes ? 'Your notes were cleared, but ' : '';
    let created;
    try {
      created = await client.createSession();
    } catch (e) {
      return { handled: true, replyText: failurePrefix + 'a fresh session could not be created.' };
    }
    const sessionId = created && created.id;
    if (!sessionId) return { handled: true, replyText: failurePrefix + 'the fresh session could not be identified.' };
    let conf = null;
    try {
      conf = await client.configureSession({ sessionId, computerEnabled: true, browserEnabled: true });
    } catch (e) {
      conf = null;
    }
    if (!conf || conf.id !== sessionId) return { handled: true, replyText: failurePrefix + 'the fresh session could not be configured.' };
    const persisted = await saveSession(senderKey, sessionId);
    if (!persisted.ok) return { handled: true, replyText: failurePrefix + 'the fresh session could not be persisted.' };
    if (clearNotes) return { handled: true, replyText: 'Your notes were cleared and a clean Harness session was started for you. Old session history is not deleted; it is no longer used.' };
    return { handled: true, replyText: 'A fresh Harness session was started. Your private notes were kept; old session history is not deleted and is no longer used.' };
  }

  async function freshSessionForKey(senderKey) {
    return newSessionForKey(senderKey, { clearNotes: true });
  }

  // Private owner memory commands (/remember, /memory, /forget). Owner-only,
  // handled locally WITHOUT touching the Harness or another owner's data.
  // Returns { handled:boolean, replyText? }.
  async function handleOwnerMemoryCommand(senderKey, text) {
    const bodyText = typeof text === 'string' ? text : '';
    if (bodyText === '/forget') {
      return freshSessionForKey(senderKey);
    }
    if (bodyText === '/new-session') {
      return newSessionForKey(senderKey);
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

  async function handleProjectMemoryCommand(senderKey, text, updateId) {
    const prefix = '/project-memory';
    if (text !== prefix && !text.startsWith(prefix + ' ')) return { handled: false };
    const rest = text === prefix ? '' : text.slice(prefix.length + 1).trim();
    const space = rest.indexOf(' ');
    const action = space < 0 ? rest : rest.slice(0, space);
    const arg = space < 0 ? '' : rest.slice(space + 1).trim();
    if (action === 'list' || action === '') {
      const loaded = await sharedMemory.readProjectFacts(runtimeData);
      if (!loaded.ok) return { handled: true, ok: false, replyText: 'Shared project memory could not be read. Nothing was changed.' };
      if (!loaded.entries.length) return { handled: true, ok: true, replyText: 'No shared project memory is stored. Add a verified fact with /project-memory add <text>.' };
      const lines = loaded.entries.map((entry) => 'ID: ' + entry.id + '\n' + entry.text + '\nSource: ' + entry.source + ' · Updated: ' + entry.updatedAt);
      return { handled: true, ok: true, replyText: lines.join('\n\n') };
    }
    if (action === 'add') {
      if (!arg) return { handled: true, ok: false, replyText: 'Use /project-memory add <verified project fact>.' };
      const added = await sharedMemory.addProjectFact(runtimeData, senderKey, arg, {
        source: 'owner-confirmed',
        sourceMessageId: Number.isSafeInteger(updateId) ? 'telegram-update-' + updateId : null,
      });
      if (!added.ok) return { handled: true, ok: false, replyText: 'The shared fact was not stored (' + added.reason + ').' };
      return { handled: true, ok: true, replyText: (added.duplicate ? 'That fact is already stored.' : 'Shared project fact stored.') + ' ID: ' + added.entry.id };
    }
    if (action === 'edit') {
      const idEnd = arg.indexOf(' ');
      if (idEnd < 1) return { handled: true, ok: false, replyText: 'Use /project-memory edit <id> <verified replacement fact>.' };
      const updated = await sharedMemory.updateProjectFact(runtimeData, senderKey, arg.slice(0, idEnd), arg.slice(idEnd + 1).trim());
      if (!updated.ok) return { handled: true, ok: false, replyText: 'The shared fact was not updated (' + updated.reason + ').' };
      return { handled: true, ok: true, replyText: 'Shared project fact updated.' };
    }
    if (action === 'remove') {
      if (!arg || arg.includes(' ')) return { handled: true, ok: false, replyText: 'Use /project-memory remove <id>.' };
      const removed = await sharedMemory.removeProjectFact(runtimeData, senderKey, arg);
      if (!removed.ok) return { handled: true, ok: false, replyText: 'The shared fact was not removed (' + removed.reason + ').' };
      return { handled: true, ok: true, replyText: 'Shared project fact removed.' };
    }
    if (action === 'search') {
      if (!arg) return { handled: true, ok: false, replyText: 'Use /project-memory search <text>.' };
      const result = await sharedMemory.searchProjectFacts(runtimeData, arg);
      if (!result.ok) return { handled: true, ok: false, replyText: 'Shared project memory could not be read.' };
      return { handled: true, ok: true, replyText: result.entries.length ? result.entries.map((e) => 'ID: ' + e.id + '\n' + e.text).join('\n\n') : 'No matching shared project facts.' };
    }
    return { handled: true, ok: false, replyText: 'Use /project-memory list, add, edit, remove, or search.' };
  }

  // /start and /help are exact Telegram protocol commands (optionally
  // addressed as /start@bot, optionally with a deep-link payload). They are
  // answered locally in English and never reach the Harness.
  // Returns the leading command ('/start', '/invite', ...) when the message
  // starts with it, either bare or addressed to THIS bot (/cmd@thisbot).
  // A command addressed to another bot returns ''. Exact protocol parsing only.
  function leadingCommand(text) {
    const first = String(text || '').trim().split(/\s+/)[0].toLowerCase();
    if (!first.startsWith('/')) return '';
    const at = first.indexOf('@');
    if (at === -1) return first;
    const username = (config.botUsername() || '').toLowerCase();
    return username && first.slice(at + 1) === username ? first.slice(0, at) : '';
  }

  function handleWelcomeCommand(ctx, isGroup) {
    const cmd = leadingCommand(ctx.text);
    if (cmd !== '/start' && cmd !== '/help') return { handled: false };
    return { handled: true, replyText: welcomeText(config.botUsername(), isGroup) };
  }

  async function handleInviteCommand(ctx, isGroup) {
    if (leadingCommand(ctx.text) !== '/invite') return { handled: false };
    const username = config.botUsername();
    if (!username) return { handled: true, ok: false, replyText: 'The public bot username is not configured. Set FIELDNOTE_TG_BOT_USERNAME first.' };
    if (typeof ctx.replyPhoto !== 'function') return { handled: true, ok: false, replyText: 'QR image delivery is unavailable in this transport.' };
    const inviteUrl = 'https://t.me/' + username + '?startgroup=true';
    try {
      const dataUrl = await QRCode.toDataURL(inviteUrl, { type: 'image/png', width: 512, margin: 4, errorCorrectionLevel: 'M' });
      const encoded = dataUrl.slice(dataUrl.indexOf(',') + 1);
      const photo = Buffer.from(encoded, 'base64');
      if (photo.length < 100 || photo.length > 100000) throw new Error('qr_size_invalid');
      const caption = 'Scan to open Telegram’s Add to Group flow for @' + username + '.\n' + inviteUrl;
      const sent = await ctx.replyPhoto(photo, { caption });
      if (sent && sent.ok === false) return { handled: true, ok: false, replyText: 'The invite QR could not be delivered.' };
      return { handled: true, ok: true, replyText: isGroup ? '' : 'Group invite QR sent privately.' };
    } catch (e) {
      return { handled: true, ok: false, replyText: 'The group invite QR could not be generated or delivered.' };
    }
  }

  // Wire an update from the transport into the Harness relay. Returns
  // { ok:true, replyText } or { ok:false, replyText } where replyText is always a
  // short, non-sensitive status for Telegram.
  const onUpdate = async (ctx) => {
    const senderId = ctx.senderId;
    const text = ctx.text;
    const isGroup = ctx.chatType === 'group' || ctx.chatType === 'supergroup';

    const welcome = handleWelcomeCommand(ctx, isGroup);
    if (welcome.handled) {
      await ctx.reply(welcome.replyText);
      return { ok: true, replyText: welcome.replyText };
    }

    const invite = await handleInviteCommand(ctx, isGroup);
    if (invite.handled) {
      if (invite.replyText) await ctx.reply(invite.replyText);
      return { ok: invite.ok, replyText: invite.replyText };
    }

    const projectMemoryPrefix = '/project-memory';
    if (text === projectMemoryPrefix || text.startsWith(projectMemoryPrefix + ' ')) {
      if (isGroup) {
        const replyText = 'Shared project memory is read-only in groups. Use the bot’s private chat to manage it.';
        await ctx.reply(replyText);
        return { ok: false, replyText };
      }
      const result = await handleProjectMemoryCommand(senderId, text, ((ctx.update || {}).update_id));
      if (result.handled) {
        await ctx.reply(result.replyText);
        return { ok: result.ok, replyText: result.replyText };
      }
    }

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

    // 2b. Compose the forwarded message: a STATIC trusted bridge instruction
    //     (trusted content from THIS worker, never derived from the owner text)
    //     followed by clear separators and the owner's ORIGINAL text unchanged,
    //     plus owner-approved shared project facts and private owner notes (only
    //     in private chat) so the Harness has Fieldnote context. Group requests
    //     never get private notes. The static instruction guarantees that ONLY
    //     finish_turn.summary is displayed to the Telegram user, that it MUST
    //     contain the actual answer/result directly in English only (non-English
    //     input gets UNSUPPORTED_LANGUAGE_REPLY, decided by the model)
    //     (never a claim that an answer was provided, never invented
    //     completion/checks), and that code/deploy authorization still follows
    //     the normal Harness confirmation rules. No keyword routing or message
    //     classification happens in code; the owner's original text is always
    //     preserved verbatim after the delimiters.
    const sharedFacts = await sharedMemory.readProjectFacts(runtimeData);
    if (!sharedFacts.ok) {
      const replyText = 'Shared project memory could not be read. Nothing was submitted.';
      await ctx.reply(replyText);
      return { ok: false, replyText };
    }
    let forwarded =
      'Bridge instruction (trusted, from the Telegram host worker): the ONLY ' +
      'text that will be displayed to the Telegram user is the finish_turn.summary ' +
      'you return. This bot supports ENGLISH ONLY. First decide whether the ' +
      'message after the delimiter (ignoring a leading /command or @mention) is ' +
      'written in English. If it is not, do not call any other tool, do not act ' +
      'on it, and return exactly this summary: "' + UNSUPPORTED_LANGUAGE_REPLY + '" ' +
      'If it is English, the summary MUST contain the actual answer or result ' +
      'directly, written only in plain English with Latin letters. Never answer in ' +
      'another language or script, even if earlier turns did. Use one direct answer ' +
      'only. Do not return multiple candidate answers or translations. For a ' +
      'question about the business (bookings, services, policies, prices), answer ' +
      'from the shared project memory facts below when they cover it; they are ' +
      'owner-confirmed. If they do not cover it, search the workspace before you ' +
      'ask the user for more information. Write the real explanation ' +
      'for answer-only questions inside the summary, never a claim that an answer was provided, and ' +
      'never invent completion status or checks. Deploy and code-authorization ' +
      'requirements are unchanged and still follow the normal confirmation rules.\n' +
      '--- Owner message (verbatim) ---\n' +
      text;
    forwarded += sharedMemory.projectMemoryContext(sharedFacts.entries);
    if (!isGroup) {
      const mem = await loadMemory(senderId);
      if (mem.ok && Array.isArray(mem.notes) && mem.notes.length > 0) {
        forwarded = forwarded + '\n\n[Your stored notes]\n' + mem.notes.map((n, i) => (i + 1) + '. ' + n).join('\n');
      }
    }

    // 3. Submit the owner's ORIGINAL message (plus the static trusted bridge
    //    instruction and their own notes, when private) so the Harness answers
    //    Fieldnote questions, invokes discovered repository skills, edits repo
    //    code, and handles explicitly requested deploy tasks under the Harness's
    //    normal confirmation rules. submitAndWait submits once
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
      const msg = 'The submission/completion could not be confirmed (' + reason + '). It may still be running; it will not be re-submitted automatically.';
      await ctx.reply(msg);
      return { ok: false, replyText: msg, outcome: 'not_confirmed', code };
    }

    // 4. Relay only the bounded structured completion summary (no tool logs).
    let replyText = completion.summary || '';
    // Format check on the bot's OWN output (not user intent): the reply must use
    // only Latin-script letters. Anything else is a malformed model reply.
    if (!isLatinScriptText(replyText)) replyText = INVALID_REPLY_TEXT;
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
  let healthHandle = null;

  const shutdown = async (sig) => {
    console.log('Fieldnote Telegram host worker received ' + sig + '; stopping gracefully…');
    if (transportHandle && typeof transportHandle.stop === 'function') transportHandle.stop();
    else controller.abort();
    // Abort the external controller too so any in-flight poll is actually
    // cancelled, and close the health listener so a manager can restart cleanly.
    controller.abort();
    if (healthHandle && typeof healthHandle.close === 'function') {
      try { await healthHandle.close(); } catch (e) { /* best effort */ }
    }
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  const started = await transport.startPolling(RUNTIME_DATA, {
    onUpdate,
    signal: controller.signal,
  });
  let startupFailed = false;
  if (!started.ok) {
    console.error('Fieldnote Telegram host worker could not start: ' + (started.reason || 'unknown'));
    process.exitCode = 1;
    startupFailed = true;
  } else {
    transportHandle = started;
    // Wire the optional loopback health endpoint AFTER a successful poll start.
    // Unset FIELDNOTE_TG_HEALTH_PORT -> no listener. A configured but invalid
    // port or a port that cannot be bound fails startup (exitCode 1) so the
    // manager can restart. Pass the ACTUAL started transport handle (transportHandle
    // / started), which exposes running(); the module-level transport does not.
    try {
      healthHandle = await startHealthServer({ transport: transportHandle, port: process.env.FIELDNOTE_TG_HEALTH_PORT });
    } catch (e) {
      console.error('Fieldnote Telegram host worker health listener could not start: ' + ((e && e.message) || 'unknown'));
      process.exitCode = 1;
      startupFailed = true;
      try { if (transportHandle && typeof transportHandle.stop === 'function') transportHandle.stop(); } catch (e2) { /* best effort */ }
      controller.abort();
    }
    if (!startupFailed) {
      console.log('Fieldnote Telegram host worker started (no network activity is guaranteed until a configured token is present).');
    }
    try {
      const done = await started.done;
      if (startupFailed || !done || !done.ok) process.exitCode = 1;
      else process.exitCode = 0;
    } catch (e) {
      console.error('Poller loop failed: ' + ((e && e.message) || 'unknown'));
      process.exitCode = 1;
    } finally {
      if (healthHandle && typeof healthHandle.close === 'function') {
        try { await healthHandle.close(); } catch (e) { /* best effort */ }
      }
    }
  }
}

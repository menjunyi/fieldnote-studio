'use strict';
// Telegram Bot API Long Polling transport (Node built-in fetch only).
//
// Security contract:
//   * The Telegram bot token is read ONLY at poller start through the
//     restricted-descriptor pattern from lib/bot-config.js (O_RDONLY|O_NOFOLLOW,
//     owner, 0600, <=1024 bytes). It is never logged, persisted, returned or
//     echoed. This file does NOT read the token on import; call startPolling()
//     which performs the secure read as the single startup boundary.
//   * FAIL CLOSED: if the token descriptor or owner allowlist is not
//     configured, startPolling() returns { ok:false, reason } and never opens a
//     network connection.
//   * Only PRIVATE chat updates from a canonical numeric owner id are handed to
//     the onUpdate callback (lib/bot-gate.js gateUpdate). Group/supergroup
//     updates are additionally accepted only when the sender is an allowlisted
//     owner AND the message carries an exact @mention of this bot
//     (lib/bot-gate.js isOwnerGroupMention). Everything else is dropped or
//     answered with the coarse non-sensitive refusal text.
//   * This module performs NO semantic understanding, never executes arbitrary
//     commands from message text, and never infers permissions on its own. It is
//     purely a transport: validate, deliver, reply with structured results.
//
// Logging: no token, no full message text, no chat id, no sender id, no other
// sensitive fields. Only coarse counters/status strings.

const config = require('./bot-config');
const gate = require('./bot-gate');

// Maximum characters Telegram accepts in one text message (Bot API limit).
const TG_TEXT_LIMIT = 4096;

// Long-poll timeout in seconds sent to getUpdates (Telegram allows up to 50s).
const POLL_TIMEOUT_SECONDS = 30;

// Backoff window for transient failures (seconds): base, factor, max attempts
// before startPolling gives up (network responds -> reset backoff).
const BACKOFF_BASE_SECONDS = 1;
const BACKOFF_FACTOR = 2;
const BACKOFF_MAX_SECONDS = 30;
const BACKOFF_MAX_ATTEMPTS = 6;

const BASE_URL = 'https://api.telegram.org';

// ---------------------------------------------------------------------------
// Token loading (startup-only, strict descriptor boundary).
// ---------------------------------------------------------------------------

// Read the rotated token ONLY through the configured private descriptor file.
// The same structural checks as production-start.mjs (owner, 0600, <=1024,
// NOFOLLOW regular file) are delegated to config.tokenFileConfigured(); if the
// loader is unavailable/not yet implemented this is the single strict reader.
// Returns { ok:true, token } or { ok:false, reason }. Never logs the token.
function loadToken() {
  const check = config.tokenFileConfigured();
  if (!check.ok) return { ok: false, reason: check.reason };
  const tokenPath = config.tokenFilePath();
  if (!tokenPath) return { ok: false, reason: 'FIELDNOTE_TG_TOKEN_FILE is not set.' };
  let descriptor;
  try {
    descriptor = require('fs').openSync(tokenPath, require('fs').constants.O_RDONLY | require('fs').constants.O_NOFOLLOW);
    const info = require('fs').fstatSync(descriptor);
    if (!info.isFile()) return { ok: false, reason: 'token path is not a regular file.' };
    if (info.uid !== process.getuid()) return { ok: false, reason: 'token file is not owned by this user.' };
    if ((info.mode & 0o077) !== 0) return { ok: false, reason: 'token file permissions are not 0600.' };
    if (info.size > 1024) return { ok: false, reason: 'token file is larger than 1024 bytes.' };
    const token = require('fs').readFileSync(descriptor, 'utf8').trim();
    if (!token || token.length > 512) return { ok: false, reason: 'token content is not a plausible length.' };
    return { ok: true, token };
  } catch (e) {
    return { ok: false, reason: 'token file could not be opened exclusively read-only.' };
  } finally {
    if (descriptor !== undefined) require('fs').closeSync(descriptor);
  }
}

// API base path with the token embedded. The caller must NEVER log this value.
function apiUrl(token, method) {
  return BASE_URL + '/bot' + token + '/' + method;
}

// Content-Type defaults; Bot API expects application/json for POST bodies.
function jsonHeaders(token) {
  return { 'Content-Type': 'application/json' };
}

// ---------------------------------------------------------------------------
// Safe chunking of Telegram text (Unicode-aware, never splits surrogate pairs).
// ---------------------------------------------------------------------------

// Split a string into chunks of at most `limit` Unicode code points, breaking on
// newlines when possible. Never splits a surrogate pair.
function chunkText(text, limit) {
  const chars = Array.from(String(text == null ? '' : text));
  const max = Number.isInteger(limit) && limit > 0 ? limit : TG_TEXT_LIMIT;
  const out = [];
  let start = 0;
  while (start < chars.length) {
    let end = Math.min(start + max, chars.length);
    // Prefer breaking on a newline to keep readable lines, but never create an
    // empty leading chunk (if the whole remaining text is one word, keep it whole
    // up to max).
    if (end < chars.length) {
      let nl = -1;
      for (let i = end; i > start; i--) {
        if (chars[i - 1] === '\n') { nl = i; break; }
      }
      if (nl !== -1 && nl > start) end = nl;
    }
    out.push(chars.slice(start, end).join(''));
    start = end;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Structured API results.
// ---------------------------------------------------------------------------

function apiFailure(kind, message, extra) {
  const out = { ok: false, kind, message: String(message || '').slice(0, 300) };
  if (extra && typeof extra === 'object') {
    for (const k of Object.keys(extra)) {
      if (k === 'ok' || k === 'kind' || k === 'message') continue;
      out[k] = extra[k];
    }
  }
  return out;
}

// Normalise a Bot API error body into a structured result without exposing the
// token or full body. Returns { ok:true, data } or { ok:false, kind, message, ... }.
async function parseJsonResult(res) {
  let raw = '';
  try { raw = await res.text(); } catch (e) { raw = ''; }
  let data = null;
  try { data = JSON.parse(raw); } catch (e) { /* non-JSON body */ }
  if (!res.ok) {
    // Bot API returns HTTP 200 with {"ok":false, ...} for many API errors.
    if (data && data.ok === false) {
      const desc = (typeof data.description === 'string' ? data.description : String(data.error_code || 'error'));
      return apiFailure('api_error', desc, { http: res.status, errorCode: typeof data.error_code === 'number' ? data.error_code : undefined });
    }
    return apiFailure('http_' + res.status, 'Telegram returned HTTP ' + res.status + '.');
  }
  if (!data || data.ok !== true) {
    return apiFailure('unexpected_body', 'Telegram response did not indicate success.');
  }
  return { ok: true, data };
}

// ---------------------------------------------------------------------------
// getUpdates helpers.
// ---------------------------------------------------------------------------

// Persist the processed offset. offset: positive integer or null to clear.
// Persistence lives under the authoritative runtime data dir (guest-only,
// never in git, never in the repository). Layout:
//   <runtimeData>/bot-transport/offset.json -> { offset, updatedAt }
const fsp = require('fs/promises');
const path = require('path');

function offsetFile(runtimeData) {
  return path.join(runtimeData, 'bot-transport', 'offset.json');
}

async function loadOffset(runtimeData) {
  if (!runtimeData) return { ok: false, reason: 'no_runtime_data' };
  try {
    const raw = await fsp.readFile(offsetFile(runtimeData), 'utf8');
    const obj = JSON.parse(raw);
    const off = obj && Number.isInteger(obj.offset) && obj.offset > 0 ? obj.offset : null;
    return { ok: true, offset: off };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, offset: null };
    // Corrupt offset file fails closed to null (start from the oldest unconfirmed
    // updates) rather than guessing.
    return { ok: true, offset: null };
  }
}

async function saveOffset(runtimeData, offset) {
  if (!runtimeData) return { ok: false, reason: 'no_runtime_data' };
  const n = Number.isInteger(offset) && offset > 0 ? offset : null;
  try {
    const dir = path.join(runtimeData, 'bot-transport');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(offsetFile(runtimeData), JSON.stringify({ offset: n, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: 'offset_persist_failed' };
  }
}

// In-memory seen-update set for idempotent dedup within the process lifetime.
// Across restarts, offset persistence already guarantees at-least-once delivery;
// this set closes the at-most-once window inside a single run.
function createSeenSet() {
  const seen = new Set();
  return {
    // Returns true and records updateId when NOT seen before; false if already
    // seen (duplicate within this process).
    mark(updateId) {
      if (seen.has(updateId)) return false;
      seen.add(updateId);
      if (seen.size > 10000) {
        // Bounded memory: drop the oldest half to avoid unbounded growth.
        const all = Array.from(seen);
        seen.clear();
        for (const v of all.slice(all.length / 2)) seen.add(v);
      }
      return true;
    },
  };
}

// ---------------------------------------------------------------------------
// send/answer/edit primitives (structured results).
// ---------------------------------------------------------------------------

// Send a text message to chatId, splitting into up to `maxChunks` chunks.
// Returns { ok:true, messageIds } or structured failure. chatRef is an opaque
// label used only for diagnostics (e.g. 'private').
async function sendText(token, chatId, text, { maxChunks = 10 } = {}) {
  if (!token || !Number.isInteger(chatId) || chatId <= 0) {
    return apiFailure('bad_args', 'sendText requires a chat id.');
  }
  const chunks = chunkText(text, TG_TEXT_LIMIT);
  if (chunks.length > maxChunks) {
    return apiFailure('too_many_chunks', 'Text requires ' + chunks.length + ' chunks (limit ' + maxChunks + ').');
  }
  const messageIds = [];
  for (const chunk of chunks) {
    const result = await parseJsonResult(await fetch(apiUrl(token, 'sendMessage'), {
      method: 'POST',
      headers: jsonHeaders(token),
      body: JSON.stringify({ chat_id: chatId, text: chunk }),
    }));
    if (!result.ok) return result;
    const id = result.data && Number.isInteger(result.data.message_id) ? result.data.message_id : null;
    if (id != null) messageIds.push(id);
  }
  return { ok: true, messageIds, chunkCount: chunks.length };
}

// Edit an already-sent message (single text; error returns a structured result).
async function editText(token, chatId, messageId, text) {
  if (!token || !Number.isInteger(chatId) || chatId <= 0 || !Number.isInteger(messageId) || messageId <= 0) {
    return apiFailure('bad_args', 'editText requires chat id and message id.');
  }
  const trimmed = String(text == null ? '' : text);
  if (Array.from(trimmed).length > TG_TEXT_LIMIT) {
    return apiFailure('text_too_long', 'Edit text exceeds the Telegram limit.');
  }
  return await parseJsonResult(await fetch(apiUrl(token, 'editMessageText'), {
    method: 'POST',
    headers: jsonHeaders(token),
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, text: trimmed }),
  }));
}

// Reply to an update (send a text message to that update's chat) using the
// already-securely-loaded token. Chat/paths resolved from the validated update.
async function reply(token, update, text, opts) {
  const chatId = ((update.message || {}).chat || {}).id;
  if (!Number.isInteger(chatId) || chatId <= 0) {
    return apiFailure('bad_args', 'reply requires a validated update with a chat id.');
  }
  return await sendText(token, chatId, text, opts);
}

// ---------------------------------------------------------------------------
// Long-polling loop.
// ---------------------------------------------------------------------------

// Poll Telegram for one cycle: fetch getUpdates with the current offset and a
// long-poll timeout. Returns { ok:true, updates } (possibly empty) or a
// structured failure. Never logs the token. Each returned update is validated;
// invalid updates are skipped but their ids are still acknowledged so the offset
// moves past them (only 0/absent ids are not acknowledged).
async function pollOnce(token, runtimeData, seen, { signal, timeoutMs } = {}) {
  const offsetRes = await loadOffset(runtimeData);
  let offset = offsetRes.ok ? offsetRes.offset : null;

  const controller = new AbortController();
  let timer = null;
  let externalSignal = signal;
  if (externalSignal) {
    if (externalSignal.aborted) return apiFailure('aborted', 'Poller is shutting down.');
    externalSignal.addEventListener('abort', () => controller.abort());
  }
  timer = setTimeout(() => controller.abort(), timeoutMs || (POLL_TIMEOUT_SECONDS * 1000 + 5000));

  const query = new URLSearchParams({ timeout: String(POLL_TIMEOUT_SECONDS) });
  if (offset) query.set('offset', String(offset));
  let res;
  try {
    res = await fetch(apiUrl(token, 'getUpdates') + '?' + query.toString(), {
      method: 'GET',
      signal: controller.signal,
    });
  } catch (e) {
    // Timeout on a long poll is EXPECTED and is not an error: Telegram keeps the
    // connection open until the timeout window elapses (empty result). Only an
    // abort from our own shutdown controller is a stop condition.
    const aborted = (e && e.name === 'AbortError') || (externalSignal && externalSignal.aborted);
    if (aborted) return apiFailure('aborted', 'Poller is shutting down.');
    return apiFailure('network_error', 'getUpdates network failure.');
  } finally {
    clearTimeout(timer);
  }

  const parsed = await parseJsonResult(res);
  if (!parsed.ok) return parsed;

  const updates = Array.isArray(parsed.data.result) ? parsed.data.result : [];
  const accepted = [];
  let highest = offset;
  for (const upd of updates) {
    const id = Number.isInteger(upd && upd.update_id) ? upd.update_id : 0;
    // Mutual-exclusive authorization:
    //   * PRIVATE: gateUpdate() requires a PRIVATE chat from an allowlisted
    //     owner; senderId/text come from its { ok:true } result.
    //   * GROUP/SUPERGROUP: gateUpdate() intentionally rejects non-private chats
    //     (reason 'not_private'), so a group is gated PURELY by
    //     isOwnerGroupMention(update, ownerIds) — an allowlisted owner with an
    //     exact @mention of this bot. senderId is derived with
    //     gate.canonicalId(message.from.id); text comes from message.text or
    //     message.caption.text (whichever the mention gate matched). The private
    //     gate result is NOT consulted for groups.
    const isGroup = (() => {
      const t = ((upd && upd.message && upd.message.chat) || {}).type || '';
      return t === 'group' || t === 'supergroup';
    })();
    const isPrivate = !isGroup;
    let gateResult = { ok: false, reason: 'not_owner' };
    if (isPrivate) {
      gateResult = gate.gateUpdate(upd);
    } else {
      gateResult = {
        ok: gate.isOwnerGroupMention(upd, gate.ownerIds()),
        senderId: gate.canonicalId(((upd.message || {}).from || {}).id),
        text: typeof (((upd.message || {}).text)) === 'string' && ((upd.message || {}).text).trim()
          ? ((upd.message || {}).text).trim()
          : (typeof (((upd.message || {}).caption || {}).text) === 'string' ? ((upd.message || {}).caption.text).trim() : ''),
        chatType: ((upd.message || {}).chat || {}).type || '',
      };
    }
    // Always acknowledge the offset past valid ids (id > 0) regardless of the
    // gate outcome so forbidden/irrelevant updates do not block the stream.
    if (id > 0 && (highest == null || id > highest)) highest = id;
    if (!gateResult.ok || id <= 0 || !seen.mark(id)) continue;
    // Only fully-gated, previously-unseen update ids reach the callback. The
    // callback is told whether this was a private message or a group mention.
    accepted.push({ update: upd, senderId: gateResult.senderId, text: gateResult.text, chatType: isGroup ? gateResult.chatType : 'private' });
  }

  if (highest != null) await saveOffset(runtimeData, highest);
  return { ok: true, accepted };
}

// Start the Long Polling loop. This is THE startup boundary: it performs the
// secure token read and fails closed if the token or owner allowlist is missing.
//   options:
//     runtimeData  string  authoritative runtime data dir (required)
//     onUpdate     async (ctx) -> void  called per accepted update with
//                    ctx = { update, senderId, text, reply, edit }
//     signal       AbortSignal  aborting it stops the loop cleanly
//     ownerGranted  function  (deprecated alias; kept no-op for safety)
// Returns a handle { stop(), running } or { ok:false, reason } when not runnable.
async function startPolling(runtimeData, { onUpdate, signal, timeoutMs, maxBackoffAttempts } = {}) {
  // FAIL CLOSED: token descriptor AND owner allowlist must both be configured.
  const runnable = config.runnable();
  if (!runnable.ok) return { ok: false, reason: runnable.reason };

  const loaded = loadToken();
  if (!loaded.ok) return { ok: false, reason: loaded.reason };
  const token = loaded.token; // held only in this closure; never logged/persisted.
  if (typeof onUpdate !== 'function') return { ok: false, reason: 'no_update_callback' };

  const seen = createSeenSet();
  const stopController = new AbortController();
  let stopped = false;
  const stop = () => { stopped = true; stopController.abort(); };
  const running = () => !stopped;

  // Backoff state (seconds).
  let backoff = BACKOFF_BASE_SECONDS;
  let backoffAttempts = 0;
  const maxBackoff = Math.max(1, Math.min(300, Number.isInteger(maxBackoffAttempts) && maxBackoffAttempts > 0 ? maxBackoffAttempts : BACKOFF_MAX_ATTEMPTS));

  const loop = async () => {
    while (!stopped) {
      const controllers = { own: stopController, external: signal || null };
      const pollRes = await pollOnce(token, runtimeData, seen, {
        signal: controllers.external,
        timeoutMs: Number.isInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : POLL_TIMEOUT_SECONDS * 1000 + 5000,
      });
      if (stopped || (pollRes.kind === 'aborted')) break;
      if (pollRes.ok) {
        backoff = BACKOFF_BASE_SECONDS;
        backoffAttempts = 0;
        for (const item of pollRes.accepted) {
          if (stopped) break;
          try {
            await onUpdate({
              update: item.update,
              senderId: item.senderId,
              text: item.text,
              chatType: item.chatType || 'private',
              reply: (text, opts) => reply(token, item.update, text, opts),
              edit: (messageId, text) => editText(token, item.update.message.chat.id, messageId, text),
            });
          } catch (e) {
            // Callback failure must never crash the loop; it is reported through
            // the next poll cycle's own failures, not through message text/token.
            await safeSleep(Math.min(backoff, BACKOFF_MAX_SECONDS));
          }
        }
        continue;
      }
      // Transient failure: exponential backoff, bounded attempts, then give up.
      backoffAttempts += 1;
      if (backoffAttempts > maxBackoff) return { ok: false, reason: 'backoff_abandoned', attempts: backoffAttempts };
      await safeSleep(backoff);
      backoff = Math.min(backoff * BACKOFF_FACTOR, BACKOFF_MAX_SECONDS);
    }
    return { ok: true, stopped: true };
  };

  const promise = loop(); // not awaited here
  return { ok: true, stop, running, done: promise };
}

function safeSleep(seconds) {
  return new Promise((resolve) => {
    const ms = Math.max(0, Math.min(60000, Math.round((seconds || 0) * 1000)));
    setTimeout(resolve, ms);
  });
}

module.exports = {
  chunkText,
  sendText,
  editText,
  reply,
  startPolling,
  pollOnce,
  loadOffset,
  saveOffset,
  createSeenSet,
  TG_TEXT_LIMIT,
  POLL_TIMEOUT_SECONDS,
  apiFailure,
};

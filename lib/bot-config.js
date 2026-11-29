'use strict';
// Private Telegram bot configuration reservation (owner-gated startup).
//
// This module NEVER reads, stores, prints or persists the Telegram bot token.
// The token is treated as NOT YET SAFE to configure: an earlier token was
// exposed, so the current bot is deliberately left UNSTARTED. The owner rotates
// the token, saves it through the private Keychain/restricted-descriptor
// mechanism (see docs/bot.md), and only then does the runtime allow the poller
// to start.
//
// Contract:
//   * runnable() is true ONLY when BOTH the owner allowlist is configured
//     (FIELDNOTE_TG_OWNER_IDS) AND the private token file exists and passes the
//     same restricted-descriptor checks used for the Agentaus gateway token.
//   * tokenFileConfigured() performs NO content inspection or output: it only
//     opens the file read-only/no-follow and verifies ownership/mode/size.
//     The token value is never read into this module's memory or returned.
const fs = require('fs');

// Env var that the owner sets to the path of the private, 0600, owner-owned,
// <=1024-byte regular file holding the ROTATED Telegram bot token. This mirrors
// FIELDNOTE_GATEWAY_TOKEN_FILE used by scripts/production-start.mjs.
const TOKEN_FILE_ENV = 'FIELDNOTE_TG_TOKEN_FILE';

function tokenFilePath() {
  return process.env[TOKEN_FILE_ENV] || '';
}

// Optional, NON-SECRET public bot username used for group @mentions. It is read
// from FIELDNOTE_TG_BOT_USERNAME and validated exactly as lib/bot-gate.js does:
//   * leading '@' is stripped;
//   * the name is lower-cased;
//   * it must be a single token (no whitespace, no embedded '@').
// Returns '' when unset/empty/invalid (group mentions are then impossible, so
// the bot fails closed to private chat only). Never treated as a secret.
function botUsername() {
  const raw = String(process.env.FIELDNOTE_TG_BOT_USERNAME || '').trim();
  if (!raw) return '';
  let name = raw.charAt(0) === '@' ? raw.slice(1) : raw;
  if (!name) return '';
  if (/[\s@]/.test(name)) return '';
  return name.toLowerCase();
}

// Open the token file with O_RDONLY|O_NOFOLLOW and apply structural checks only.
// Returns { ok:true } or { ok:false, reason }. NEVER returns or logs the token.
function tokenFileConfigured() {
  const tokenPath = tokenFilePath();
  if (!tokenPath) return { ok: false, reason: 'FIELDNOTE_TG_TOKEN_FILE is not set.' };
  let descriptor;
  try {
    descriptor = fs.openSync(tokenPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const info = fs.fstatSync(descriptor);
    if (!info.isFile()) return { ok: false, reason: 'token path is not a regular file.' };
    if (info.uid !== process.getuid()) return { ok: false, reason: 'token file is not owned by this user.' };
    if ((info.mode & 0o077) !== 0) return { ok: false, reason: 'token file permissions are not 0600.' };
    if (info.size > 1024) return { ok: false, reason: 'token file is larger than 1024 bytes.' };
    // Structural regex on the file remains unread content-wise; only its size
    // and metadata are trusted here. The actual token validation/format check
    // is performed by the poller at the network boundary (never echoed).
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: 'token file could not be opened exclusively read-only.' };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

// The bot process may only start (poll) when BOTH the owner allowlist and the
// private token source are configured. This is the single choke point the
// deployment scripts and the poller consult; it never starts polling on its own.
//
// Token source selection (startup-only, no AWS import/network here):
//   * When FIELDNOTE_TG_TOKEN_PARAMETER is set, the canonical AWS SecureString
//     reference is used (validated by lib/bot-aws-token.validateConfig).
//   * Otherwise the existing private token FILE path is used.
function runnable() {
  const idsOk = (require('./bot-gate').ownerIds()).size > 0;
  if (!idsOk) return { ok: false, reason: 'No Telegram owner ids configured (FIELDNOTE_TG_OWNER_IDS).' };
  if (process.env.FIELDNOTE_TG_TOKEN_PARAMETER) {
    const aws = require('./bot-aws-token');
    const valid = aws.validateConfig(process.env);
    if (!valid.ok) return valid;
    return { ok: true };
  }
  const tok = tokenFileConfigured();
  if (!tok.ok) return tok;
  return { ok: true };
}

module.exports = { runnable, tokenFileConfigured, tokenFilePath, TOKEN_FILE_ENV, botUsername };

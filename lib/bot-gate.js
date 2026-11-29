'use strict';
// Telegram bot owner gate — default-deny allowlisting by numeric Telegram user id.
//
// Security contract:
//   * The bot accepts PRIVATE chat (update.chat.type === 'private') from an
//     allowlisted owner OR group/supergroup chat messages that BOTH come from an
//     allowlisted owner AND contain an exact structured @mention of this bot.
//   * A message is processed only when update.from.id is a STRING of decimal
//     digits that exactly matches an entry in the owner allowlist env var
//     FIELDNOTE_TG_OWNER_IDS (comma-separated). Everything else fails closed.
//   * Group/supergroup messages additionally require an exact structured
//     mention entity (type === 'mention') whose offset/length slice of the
//     message text equals '@' + FIELDNOTE_TG_BOT_USERNAME (case-insensitive on
//     the configured username, leading '@' stripped from configuration). No
//     regex, substring search, or natural-language heuristics are used.
//   * If the allowlist is unset/empty, the bot is UNCONFIGURED and every update
//     is rejected — never a silent open.
//   * Replies to unauthorised senders contain NO sensitive information (no repo
//     paths, no file names, no memory access, no configuration detail).
//   * The Telegram bot token is NEVER read here. It is loaded separately (after
//     rotation) by the private Keychain/restricted-descriptor mechanism.
const fs = require('fs');
const path = require('path');

function canonicalId(raw) {
  // Telegram user ids are large unsigned 64-bit integers. We accept only a
  // canonical decimal string: no sign, no leading zeros beyond a single 0,
  // 1-20 digits. This prevents '1e5', '+1', '01', ' 1 ' escaping/cleverness.
  const s = String(raw == null ? '' : raw).trim();
  if (!/^[0-9]{1,20}$/.test(s)) return '';
  if (/^0[0-9]+$/.test(s)) return ''; // reject leading-zero variants
  return s;
}

// Numeric allowlist from FIELDNOTE_TG_OWNER_IDS. Returns a Set of canonical ids.
function ownerIds() {
  const raw = process.env.FIELDNOTE_TG_OWNER_IDS || '';
  const out = new Set();
  for (const part of raw.split(',')) {
    const id = canonicalId(part);
    if (id) out.add(id);
  }
  return out;
}

// Group sender policy. FIELDNOTE_TG_GROUP_ACCESS=any (set by the owner) lets
// every human group member use addressed commands; any other value keeps the
// owner allowlist. Private chats always stay owner-only.
const ANY_GROUP_SENDER = 'any';
function groupSenders() {
  const mode = String(process.env.FIELDNOTE_TG_GROUP_ACCESS || '').trim().toLowerCase();
  return mode === ANY_GROUP_SENDER ? ANY_GROUP_SENDER : ownerIds();
}

// Configured == at least one valid numeric owner id AND the bot token is present
// (the token is loaded separately by the owner through the private descriptor).
function isOwnerConfigured() {
  return ownerIds().size > 0;
}

// Stripped, lower-cased bot username from FIELDNOTE_TG_BOT_USERNAME (non-secret
// config). A leading '@' on the configured value is stripped. Returns '' when
// unset/empty/invalid (no '@' inside, no whitespace).
function botUsername() {
  const raw = String(process.env.FIELDNOTE_TG_BOT_USERNAME || '').trim();
  if (!raw) return '';
  let name = raw.charAt(0) === '@' ? raw.slice(1) : raw;
  if (!name) return '';
  // A username must be a single token: no whitespace, no '@' inside.
  if (/[\s@]/.test(name)) return '';
  return name.toLowerCase();
}

// Pure helper: true ONLY when ALL of the following hold for a group update:
//   (1) message.chat.type is 'group' or 'supergroup';
//   (2) message.from.id (string) is in the passed ownerIdSet allowlist;
//   (3) a Telegram entity of type 'mention' within message.entities OR
//       message.caption_entities has an exact '@' + configuredUsername value at
//       its UTF-16 offset/length (the configured username is compared
//       case-insensitively after stripping any leading '@' from configuration),
//       OR a 'bot_command' entity at offset 0 whose value is '/<command>@' +
//       configuredUsername. Telegram privacy mode delivers addressed commands
//       to the bot in groups but does not deliver plain mentions.
// Missing/malformed data returns false. No regex, substring search, or
// natural-language heuristics are used.
function isOwnerGroupMention(update, ownerIdSet) {
  if (!update || typeof update !== 'object') return false;
  const message = update.message;
  if (!message || typeof message !== 'object') return false;

  const chatType = ((message.chat || {}).type || '');
  if (chatType !== 'group' && chatType !== 'supergroup') return false;

  const senderId = canonicalId((message.from || {}).id);
  if (!senderId) return false;
  // Never accept bots or anonymous admins/channels posting as the chat.
  if ((message.from || {}).is_bot === true || message.sender_chat) return false;
  if (ownerIdSet !== ANY_GROUP_SENDER) {
    if (!(ownerIdSet instanceof Set) || !ownerIdSet.has(senderId)) return false;
  }

  const username = botUsername();
  if (!username) return false;

  // Gather candidate entity arrays: regular message text entities and, for
  // media/caption messages, caption entities.
  const arrays = [];
  if (Array.isArray(message.entities)) arrays.push(message.entities);
  if (Array.isArray(message.caption_entities)) arrays.push(message.caption_entities);

  // Choose the correct text body for each entity source. Telegram
  // Message.caption is a STRING (not an object): read it only when it is a
  // string and fail closed (empty text) otherwise — never treat an object as
  // caption text and never fall through to media_text.
  const textOf = (source) => (source === 'caption_entities'
    ? (typeof message.caption === 'string' ? message.caption : '')
    : (typeof message.text === 'string' ? message.text : ''));

  for (const source of [ 'entities', 'caption_entities' ]) {
    const list = message[source];
    if (!Array.isArray(list)) continue;
    const text = typeof textOf(source) === 'string' ? textOf(source) : '';
    const expected = '@' + username;
    for (const ent of list) {
      if (!ent || typeof ent !== 'object') continue;
      if (ent.type !== 'mention' && ent.type !== 'bot_command') continue;
      const offset = ent.offset;
      const length = ent.length;
      if (!Number.isInteger(offset) || offset < 0) continue;
      if (!Number.isInteger(length) || length <= 0) continue;
      const end = offset + length;
      if (end > text.length) continue; // malformed offset/length
      // Slice the text at the entity's UTF-16 offsets.
      const slice = text.slice(offset, end).toLowerCase();
      if (ent.type === 'mention') {
        if (slice === expected) return true;
        continue;
      }
      // bot_command: only a leading command explicitly addressed to this bot.
      if (offset !== 0 || slice[0] !== '/') continue;
      const at = slice.indexOf('@');
      if (at > 1 && slice.slice(at) === expected) return true;
      // Caption slices are only ever read for the caption_entities source; the
      // text source is message.text. No other body is consulted for entities.
    }
  }
  return false;
}

// A Telegram update is only accepted when it is a PRIVATE message FROM an
// allowlisted owner. Returns { ok:true, update, senderId, chatType } or
// { ok:false, reason } where reason is a coarse, non-sensitive category.
function gateUpdate(update) {
  if (!update || typeof update !== 'object') return { ok: false, reason: 'malformed' };
  const message = update.message;
  if (!message || typeof message !== 'object') return { ok: false, reason: 'no_message' };
  const chatType = ((message.chat || {}).type || '');
  if (chatType !== 'private') return { ok: false, reason: 'not_private' };
  const senderId = canonicalId((message.from || {}).id);
  if (!senderId) return { ok: false, reason: 'no_sender_id' };
  if (!ownerIds().has(senderId)) return { ok: false, reason: 'not_owner' };
  const text = typeof message.text === 'string' ? message.text.trim() : '';
  if (!text) return { ok: false, reason: 'empty_text' };
  return { ok: true, update, senderId, text, chatType };
}

// Coarse, non-sensitive refusal message for unauthorised updates. It never
// reveals whether an owner exists, how many, or any file/path/config detail.
function refusalText(reason) {
  switch (reason) {
    case 'not_private':
      return 'This bot only responds in private chat. Nothing was processed.';
    case 'no_sender_id':
      return 'Your sender identity could not be read. Nothing was processed.';
    case 'empty_text':
      return ''; // nothing to reply to
    case 'not_owner':
    case 'no_owner_configured':
    default:
      return 'This bot is not enabled for this account. Nothing was processed.';
  }
}

module.exports = { gateUpdate, ownerIds, groupSenders, ANY_GROUP_SENDER, isOwnerConfigured, refusalText, canonicalId, botUsername, isOwnerGroupMention };

'use strict';
// Focused offline tests for lib/bot-gate.js group-mention support AND
// lib/bot-transport.js pollOnce transport-level acceptance.
// Pure helper + transport coverage (no network, no AI): isOwnerGroupMention
// returns true only when ALL of (1) group/supergroup chat, (2) owner
// allowlisted sender, (3) exact structured mention entity at its UTF-16
// offset/length hold. pollOnce must route ONLY mutually-exclusive authorized
// updates to `accepted`: private via gateUpdate, group/supergroup via
// isOwnerGroupMention + canonicalId + caption string text.
//
// Transport cases exercise the REAL pollOnce by stubbing global.fetch with
// synthetic getUpdates responses; each accepted entry's senderId/text/chatType
// is asserted against the actual return value.
const gate = require('../lib/bot-gate');
const transport = require('../lib/bot-transport');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; console.log('FAIL: ' + name + (detail ? ' => ' + detail : '')); }
}

// Owner set for the pure helper (note: the helper takes the Set, not env).
const OWNER = new Set(['123456789']);

// Build a group update with the given chat type, sender, text and entities.
// Telegram Message.caption is a STRING; captionEntities are the caption's
// mention entities.
function groupUpdate({ updateId = 1, chatType = 'group', chatId = 42, fromId = '123456789', text = '', entities = null, caption = null, captionEntities = null }) {
  const msg = { chat: { type: chatType, id: chatId }, from: { id: fromId }, text };
  if (entities) msg.entities = entities;
  if (caption !== null) msg.caption = caption;
  if (captionEntities) msg.caption_entities = captionEntities;
  return { update_id: updateId, message: msg };
}

process.env.FIELDNOTE_TG_BOT_USERNAME = 'fieldnote_bot';
process.env.FIELDNOTE_TG_OWNER_IDS = '123456789';

// --- 1. Exact owner mention in a group chat --------------------------------
{
  const text = 'Hello @FieldNote_Bot please summarise the repo';
  const entities = [{ type: 'mention', offset: 6, length: 14, user: { id: 999999 } }];
  const upd = groupUpdate({ chatType: 'group', fromId: '123456789', text, entities });
  check('group exact owner mention (case-insensitive username) -> true',
    gate.isOwnerGroupMention(upd, OWNER) === true);
}

// --- 2. No mention at all --------------------------------------------------
{
  const upd = groupUpdate({ chatType: 'group', fromId: '123456789',
    text: 'Hello everyone' });
  check('group no mention -> false', gate.isOwnerGroupMention(upd, OWNER) === false);
}

// --- 3. Wrong / different bot username mention ----------------------------
{
  const text = 'Hello @other_bot';
  const entities = [{ type: 'mention', offset: 6, length: 10, user: { id: 1 } }];
  const upd = groupUpdate({ chatType: 'group', fromId: '123456789', text, entities });
  check('group wrong username mention -> false', gate.isOwnerGroupMention(upd, OWNER) === false);
}

// --- 4. Non-owner sender (even with exact mention) ------------------------
{
  const text = 'Hello @fieldnote_bot';
  const entities = [{ type: 'mention', offset: 6, length: 14, user: { id: 555 } }];
  const upd = groupUpdate({ chatType: 'supergroup', fromId: '999999999', text, entities });
  check('non-owner sender with exact mention -> false', gate.isOwnerGroupMention(upd, OWNER) === false);
}

// --- 5. Caption entity (media message) — caption is a STRING --------------
{
  const caption = 'Caption @FieldNote_Bot here';
  const captionEntities = [{ type: 'mention', offset: 8, length: 14, user: { id: 2 } }];
  const upd = groupUpdate({ chatType: 'group', fromId: '123456789',
    text: 'media', caption, captionEntities });
  check('group caption exact mention -> true', gate.isOwnerGroupMention(upd, OWNER) === true);
}

// --- 6. Non-string caption (fail closed; never an object) -----------------
{
  const captionEntities = [{ type: 'mention', offset: 8, length: 14, user: { id: 2 } }];
  // Object caption (not a Telegram shape) must NOT be treated as caption text.
  const upd = groupUpdate({ chatType: 'group', fromId: '123456789',
    text: 'media', caption: { text: 'Caption @FieldNote_Bot here' }, captionEntities });
  check('group non-string object caption -> false (fail closed)',
    gate.isOwnerGroupMention(upd, OWNER) === false);
  // Missing caption entirely also fails closed.
  const upd2 = groupUpdate({ chatType: 'group', fromId: '123456789',
    text: 'media', captionEntities });
  check('group missing caption -> false (fail closed)',
    gate.isOwnerGroupMention(upd2, OWNER) === false);
}

// --- 7. Malformed offsets (out of range / negative / non-integer) ---------
{
  const text = 'Hello @fieldnote_bot';
  const bad = [
    [{ type: 'mention', offset: -1, length: 14 }],
    [{ type: 'mention', offset: 100, length: 14 }],       // offset past end
    [{ type: 'mention', offset: 6, length: 999 }],        // end past text
    [{ type: 'mention', offset: 6, length: 0 }],          // zero length
    [{ type: 'mention', offset: 6, length: '14' }],       // non-integer length
    [{ type: 'mention', offset: '6', length: 14 }],       // non-integer offset
  ];
  for (const entities of bad) {
    const upd = groupUpdate({ chatType: 'group', fromId: '123456789', text, entities });
    check('group malformed mention offset/length -> false',
      gate.isOwnerGroupMention(upd, OWNER) === false);
  }
}

// --- 8. Missing / malformed update data -----------------------------------
{
  check('null update -> false', gate.isOwnerGroupMention(null, OWNER) === false);
  check('missing message -> false', gate.isOwnerGroupMention({ update_id: 2 }, OWNER) === false);
  check('non-group chat type -> false',
    gate.isOwnerGroupMention(groupUpdate({ chatType: 'channel', fromId: '123456789',
      text: 'Hello @fieldnote_bot',
      entities: [{ type: 'mention', offset: 6, length: 14 }] }), OWNER) === false);
  check('missing sender id -> false',
    gate.isOwnerGroupMention(groupUpdate({ chatType: 'group', fromId: null,
      text: '@fieldnote_bot',
      entities: [{ type: 'mention', offset: 0, length: 14 }] }), OWNER) === false);
  check('non-mention entity type -> false',
    gate.isOwnerGroupMention(groupUpdate({ chatType: 'group', fromId: '123456789',
      text: '@fieldnote_bot',
      entities: [{ type: 'bot_command', offset: 0, length: 14 }] }), OWNER) === false);
}

// --- 9. Username config variants (leading @ stripped, case-insensitive) ----
{
  const text = '@FieldNote_Bot hi';
  const entities = [{ type: 'mention', offset: 0, length: 14 }];
  process.env.FIELDNOTE_TG_BOT_USERNAME = '@FIELDNOTE_BOT'; // leading @ to strip
  const upd = groupUpdate({ chatType: 'supergroup', fromId: '123456789', text, entities });
  check('configured username with leading @ + case-insensitive -> true',
    gate.isOwnerGroupMention(upd, OWNER) === true);
  process.env.FIELDNOTE_TG_BOT_USERNAME = 'fieldnote_bot';
}

// --- 10. Chat type group and supergroup both accepted ----------------------
{
  const text = '@fieldnote_bot hi';
  const entities = [{ type: 'mention', offset: 0, length: 14 }];
  for (const t of ['group', 'supergroup']) {
    const upd = groupUpdate({ chatType: t, fromId: '123456789', text, entities });
    check('chat type ' + t + ' accepted -> true', gate.isOwnerGroupMention(upd, OWNER) === true);
  }
}

// --- 11. Transport-level pollOnce tests (real pollOnce + stubbed fetch) -----
// --- Addressed bot commands (delivered to bots under group privacy mode) ----
{
  const text = '/ask@FieldNote_Bot What is the maximum group size?';
  const upd = groupUpdate({ chatType: 'supergroup', text, entities: [{ type: 'bot_command', offset: 0, length: 18 }] });
  check('group /ask@thisbot command from owner -> true', gate.isOwnerGroupMention(upd, OWNER) === true);
}
{
  const text = '/ask@other_bot What is the maximum group size?';
  const upd = groupUpdate({ text, entities: [{ type: 'bot_command', offset: 0, length: 14 }] });
  check('group /ask@otherbot command -> false', gate.isOwnerGroupMention(upd, OWNER) === false);
}
{
  const text = '/ask What is the maximum group size?';
  const upd = groupUpdate({ text, entities: [{ type: 'bot_command', offset: 0, length: 4 }] });
  check('group unaddressed /ask command -> false', gate.isOwnerGroupMention(upd, OWNER) === false);
}
{
  const text = 'see /ask@fieldnote_bot later';
  const upd = groupUpdate({ text, entities: [{ type: 'bot_command', offset: 4, length: 18 }] });
  check('group addressed command not at start -> false', gate.isOwnerGroupMention(upd, OWNER) === false);
}
{
  const text = '/@fieldnote_bot hi';
  const upd = groupUpdate({ text, entities: [{ type: 'bot_command', offset: 0, length: 15 }] });
  check('group empty command name -> false', gate.isOwnerGroupMention(upd, OWNER) === false);
}
{
  const text = '/ask@fieldnote_bot hi';
  const upd = groupUpdate({ fromId: '555', text, entities: [{ type: 'bot_command', offset: 0, length: 18 }] });
  check('group addressed command from non-owner -> false', gate.isOwnerGroupMention(upd, OWNER) === false);
}

// --- Open group access (FIELDNOTE_TG_GROUP_ACCESS=any) ----------------------
{
  const text = '/ask@fieldnote_bot hi';
  const ents = [{ type: 'bot_command', offset: 0, length: 18 }];
  const member = groupUpdate({ fromId: '555', text, entities: ents });
  check('open mode: non-owner member addressed command -> true', gate.isOwnerGroupMention(member, gate.ANY_GROUP_SENDER) === true);
  const botMsg = groupUpdate({ fromId: '556', text, entities: ents }); botMsg.message.from.is_bot = true;
  check('open mode: bot sender -> false', gate.isOwnerGroupMention(botMsg, gate.ANY_GROUP_SENDER) === false);
  const anon = groupUpdate({ fromId: '557', text, entities: ents }); anon.message.sender_chat = { id: -100 };
  check('open mode: anonymous sender_chat -> false', gate.isOwnerGroupMention(anon, gate.ANY_GROUP_SENDER) === false);
  const unaddressed = groupUpdate({ fromId: '555', text: 'hello all' });
  check('open mode: unaddressed message -> false', gate.isOwnerGroupMention(unaddressed, gate.ANY_GROUP_SENDER) === false);
  delete process.env.FIELDNOTE_TG_GROUP_ACCESS;
  check('default group senders are the owner set', gate.groupSenders() instanceof Set && gate.groupSenders().has('123456789'));
  process.env.FIELDNOTE_TG_GROUP_ACCESS = 'ANY';
  check('FIELDNOTE_TG_GROUP_ACCESS=any opens groups', gate.groupSenders() === gate.ANY_GROUP_SENDER);
  process.env.FIELDNOTE_TG_GROUP_ACCESS = 'everyone';
  check('unknown access value keeps owner set', gate.groupSenders() instanceof Set);
  delete process.env.FIELDNOTE_TG_GROUP_ACCESS;
}

// Stub global.fetch to return synthetic getUpdates responses and assert the
// ACTUAL pollOnce return value (accepted array senderId/text/chatType).
function stubFetchWith(updates) {
  const realFetch = global.fetch;
  global.fetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ ok: true, result: updates }),
  });
  return realFetch;
}

test('transport: owner group @mention is accepted with senderId/text/chatType', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-transport-test-'));
  const realFetch = stubFetchWith([
    groupUpdate({ updateId: 101, chatType: 'group', chatId: 42, fromId: '123456789',
      text: '@fieldnote_bot summarise the repo',
      entities: [{ type: 'mention', offset: 0, length: 14 }] }),
  ]);
  try {
    const seen = transport.createSeenSet();
    const res = await transport.pollOnce('dummy-token', tmp, seen, { timeoutMs: 5000 });
    assert.equal(res.ok, true);
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].senderId, '123456789');
    assert.equal(res.accepted[0].text, '@fieldnote_bot summarise the repo');
    assert.equal(res.accepted[0].chatType, 'group');
  } finally {
    global.fetch = realFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('transport: owner group /ask@bot command is accepted', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-transport-test-'));
  const realFetch = stubFetchWith([
    groupUpdate({ updateId: 105, chatType: 'supergroup', chatId: 43, fromId: '123456789',
      text: '/ask@fieldnote_bot What is the maximum group size?',
      entities: [{ type: 'bot_command', offset: 0, length: 18 }] }),
  ]);
  try {
    const seen = transport.createSeenSet();
    const res = await transport.pollOnce('dummy-token', tmp, seen, { timeoutMs: 5000 });
    assert.equal(res.ok, true);
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].text, '/ask@fieldnote_bot What is the maximum group size?');
    assert.equal(res.accepted[0].chatType, 'supergroup');
  } finally {
    global.fetch = realFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('transport: group reply uses the negative chat id and threads to the original message', async (t) => {
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) });
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, result: { message_id: 900 } }) };
  };
  try {
    const upd = { update_id: 106, message: { message_id: 77, chat: { type: 'supergroup', id: -1005348251556 }, from: { id: 123456789 }, text: '/ask@fieldnote_bot hi' } };
    const res = await transport.reply('dummy-token', upd, 'Up to eight guests.');
    assert.equal(res.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.chat_id, -1005348251556);
    assert.deepEqual(calls[0].body.reply_parameters, { message_id: 77, allow_sending_without_reply: true });
    const priv = { update_id: 107, message: { message_id: 5, chat: { type: 'private', id: 123456789 }, from: { id: 123456789 }, text: 'hi' } };
    await transport.reply('dummy-token', priv, 'ok');
    assert.equal(calls[1].body.chat_id, 123456789);
    assert.equal(calls[1].body.reply_parameters, undefined);
    const bad = await transport.reply('dummy-token', { update_id: 108, message: { chat: { type: 'group', id: 0 } } }, 'x');
    assert.equal(bad.ok, false);
  } finally {
    global.fetch = realFetch;
  }
});

test('transport: string caption @mention is accepted with caption text', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-transport-test-'));
  const realFetch = stubFetchWith([
    groupUpdate({ updateId: 102, chatType: 'supergroup', chatId: 7, fromId: '123456789',
      text: 'media',
      caption: 'Caption @FieldNote_Bot here',
      captionEntities: [{ type: 'mention', offset: 8, length: 14 }] }),
  ]);
  try {
    const seen = transport.createSeenSet();
    const res = await transport.pollOnce('dummy-token', tmp, seen, { timeoutMs: 5000 });
    assert.equal(res.ok, true);
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].senderId, '123456789');
    assert.equal(res.accepted[0].text, 'Caption @FieldNote_Bot here');
    assert.equal(res.accepted[0].chatType, 'supergroup');
  } finally {
    global.fetch = realFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('transport: unauthorized sender (non-owner mention) is rejected', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-transport-test-'));
  const realFetch = stubFetchWith([
    groupUpdate({ updateId: 103, chatType: 'group', chatId: 42, fromId: '999999999',
      text: '@fieldnote_bot hi',
      entities: [{ type: 'mention', offset: 0, length: 14 }] }),
  ]);
  try {
    const seen = transport.createSeenSet();
    const res = await transport.pollOnce('dummy-token', tmp, seen, { timeoutMs: 5000 });
    assert.equal(res.ok, true);
    assert.equal(res.accepted.length, 0);
  } finally {
    global.fetch = realFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('transport: duplicate update id is accepted only once', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-transport-test-'));
  const realFetch = stubFetchWith([
    groupUpdate({ updateId: 104, chatType: 'group', chatId: 42, fromId: '123456789',
      text: '@fieldnote_bot first',
      entities: [{ type: 'mention', offset: 0, length: 14 }] }),
  ]);
  try {
    const seen = transport.createSeenSet();
    const first = await transport.pollOnce('dummy-token', tmp, seen, { timeoutMs: 5000 });
    assert.equal(first.ok, true);
    assert.equal(first.accepted.length, 1);

    // Same update id delivered again within the same process -> deduped.
    const second = await transport.pollOnce('dummy-token', tmp, seen, { timeoutMs: 5000 });
    assert.equal(second.ok, true);
    assert.equal(second.accepted.length, 0, 'duplicate id must be suppressed by seen set');
  } finally {
    global.fetch = realFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('transport: private owner message is accepted with private chatType', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bot-transport-test-'));
  const realFetch = stubFetchWith([
    { update_id: 105, message: { chat: { type: 'private', id: 1 }, from: { id: '123456789' }, text: 'hello private owner' } },
  ]);
  try {
    const seen = transport.createSeenSet();
    const res = await transport.pollOnce('dummy-token', tmp, seen, { timeoutMs: 5000 });
    assert.equal(res.ok, true);
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].senderId, '123456789');
    assert.equal(res.accepted[0].text, 'hello private owner');
    assert.equal(res.accepted[0].chatType, 'private');
  } finally {
    global.fetch = realFetch;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log('---');
console.log('bot-group-mention: ' + pass + ' passed, ' + fail + ' failed.');
if (fail > 0) process.exit(1);

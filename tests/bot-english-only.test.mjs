// tests/bot-english-only.test.mjs
// English-only behaviour of the host worker: /start and /help are answered
// locally in English, the bridge instruction asks the model to refuse
// non-English input with a fixed sentence, and malformed non-Latin replies are
// never sent to Telegram. Offline: fake workbench client, temp runtime dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createHostWorker,
  isLatinScriptText,
  UNSUPPORTED_LANGUAGE_REPLY,
  INVALID_REPLY_TEXT,
} from '../scripts/fieldnote-telegram-host-worker.mjs';

process.env.FIELDNOTE_TG_BOT_USERNAME = 'fieldnote_bot';

function makeFakeClient(summary) {
  const calls = { create: [], configure: [], submit: [] };
  let n = 0;
  return {
    calls,
    async createSession() { const v = { id: 'sid-' + (++n) + '-1111-4111-8111-111111111111', status: 'idle', events: [] }; calls.create.push(v); return v; },
    async configureSession(a) { calls.configure.push(a); return { id: a.sessionId, status: 'idle', events: [], computerEnabled: a.computerEnabled, browserEnabled: a.browserEnabled }; },
    async submitAndWait(a) { calls.submit.push(a); return { status: 'completed_increment', summary, checks: [], artifacts: [], remaining: [] }; },
  };
}

async function runtimeDir(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fieldnote-english-test-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

function ctx(text, chatType = 'private') {
  const replies = [];
  return { senderId: '9001', text, chatType, update: { message: { chat: { id: chatType === 'private' ? 9001 : -42 } } }, replies, async reply(t) { replies.push(t); } };
}

test('isLatinScriptText accepts English and rejects other scripts', () => {
  assert.equal(isLatinScriptText('The maximum group size is 8 guests — café, 10–30. 👍'), true);
  assert.equal(isLatinScriptText(''), true);
  assert.equal(isLatinScriptText('はい, Fieldnote Studio の website'), false);
  assert.equal(isLatinScriptText('最多八位客人'), false);
  assert.equal(isLatinScriptText('ั น'), false);
  assert.equal(isLatinScriptText('Привет'), false);
});

for (const cmd of ['/start', '/start true', '/help', '/start@fieldnote_bot', '/START@FieldNote_Bot payload']) {
  test('welcome command answered locally in English: ' + cmd, async (t) => {
    const client = makeFakeClient('unused');
    const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
    const c = ctx(cmd, cmd.includes('@') ? 'supergroup' : 'private');
    const res = await onUpdate(c);
    assert.equal(res.ok, true);
    assert.equal(client.calls.submit.length, 0, 'welcome must not reach the Harness');
    assert.equal(c.replies.length, 1);
    assert.match(c.replies[0], /only support English/);
    assert.equal(isLatinScriptText(c.replies[0]), true);
  });
}

test('/start for another bot is not treated as a welcome command', async (t) => {
  const client = makeFakeClient('An English answer.');
  const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
  await onUpdate(ctx('/start@other_bot'));
  assert.equal(client.calls.submit.length, 1);
});

test('bridge instruction requires English and names the fixed unsupported reply', async (t) => {
  const client = makeFakeClient('An English answer.');
  const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
  await onUpdate(ctx('What is the maximum group size?'));
  const msg = client.calls.submit[0].message;
  assert.ok(msg.includes('ENGLISH ONLY'));
  assert.ok(msg.includes(UNSUPPORTED_LANGUAGE_REPLY));
  assert.ok(!msg.includes('Simplified Chinese'));
});

test('model refusal for non-English input is relayed unchanged', async (t) => {
  const client = makeFakeClient(UNSUPPORTED_LANGUAGE_REPLY);
  const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
  const c = ctx('最多可以预订多少人？');
  const res = await onUpdate(c);
  assert.equal(c.replies[0], UNSUPPORTED_LANGUAGE_REPLY);
  assert.equal(res.replyText, UNSUPPORTED_LANGUAGE_REPLY);
});

test('a non-Latin model reply is replaced and never sent', async (t) => {
  const garbled = 'はい, Fieldnote Studio の website は Telegram ボット を ั น ั';
  const client = makeFakeClient(garbled);
  const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
  const c = ctx('What does the website do?');
  const res = await onUpdate(c);
  assert.equal(c.replies.length, 1);
  assert.equal(c.replies[0], INVALID_REPLY_TEXT);
  assert.equal(res.replyText, INVALID_REPLY_TEXT);
});

test('an English model reply is sent unchanged', async (t) => {
  const client = makeFakeClient('The maximum group size for a booking is 8 guests.');
  const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
  const c = ctx('What is the maximum group size?', 'supergroup');
  await onUpdate(c);
  assert.equal(c.replies[0], 'The maximum group size for a booking is 8 guests.');
});

test('bridge instruction tells the model to answer business questions from shared facts first', async (t) => {
  const client = makeFakeClient('The maximum group size for a booking is 8 guests.');
  const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
  await onUpdate(ctx('What is the maximum group size for a booking?'));
  const msg = client.calls.submit[0].message;
  assert.ok(msg.includes('answer from the shared project memory facts below'));
  assert.ok(msg.includes('search the workspace before you ask the user for more information'));
});

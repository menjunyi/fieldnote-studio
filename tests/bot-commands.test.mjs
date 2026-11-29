// tests/bot-commands.test.mjs
// Addressed command handling in the host worker: /invite and /start work bare
// or as /cmd@thisbot, in groups as well as private chat; commands addressed to
// another bot are not treated as ours. Offline: fake client, temp runtime dir.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHostWorker, welcomeText } from '../scripts/fieldnote-telegram-host-worker.mjs';

process.env.FIELDNOTE_TG_BOT_USERNAME = 'fieldnote_bot';

function fakeClient() {
  const calls = { submit: [] };
  return {
    calls,
    async createSession() { return { id: 'sid-1-1111-4111-8111-111111111111', status: 'idle', events: [] }; },
    async configureSession(a) { return { id: a.sessionId, status: 'idle', events: [], computerEnabled: a.computerEnabled, browserEnabled: a.browserEnabled }; },
    async submitAndWait(a) { calls.submit.push(a); return { status: 'completed_increment', summary: 'An English answer.', checks: [], artifacts: [], remaining: [] }; },
  };
}

async function runtimeDir(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fieldnote-commands-test-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return dir;
}

function ctx(text, chatType) {
  const replies = [];
  const photos = [];
  return {
    senderId: '9001', text, chatType,
    update: { message: { chat: { id: chatType === 'private' ? 9001 : -42 } } },
    replies, photos,
    async reply(t) { replies.push(t); },
    async replyPhoto(photo, opts) { photos.push({ bytes: photo.length, caption: opts && opts.caption }); return { ok: true, messageId: 1 }; },
  };
}

for (const [text, chatType] of [['/invite', 'private'], ['/invite@fieldnote_bot', 'supergroup'], ['/INVITE@FieldNote_Bot', 'group'], ['/invite', 'group']]) {
  test('invite QR is sent for ' + text + ' in ' + chatType, async (t) => {
    const client = fakeClient();
    const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
    const c = ctx(text, chatType);
    const res = await onUpdate(c);
    assert.equal(res.ok, true);
    assert.equal(client.calls.submit.length, 0, 'invite must not reach the Harness');
    assert.equal(c.photos.length, 1);
    assert.ok(c.photos[0].caption.includes('https://t.me/fieldnote_bot?startgroup=true'));
    if (chatType === 'private') assert.deepEqual(c.replies, ['Group invite QR sent privately.']);
    else assert.deepEqual(c.replies, [], 'group gets the QR photo only');
  });
}

test('/invite@other_bot is not handled as our invite command', async (t) => {
  const client = fakeClient();
  const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
  const c = ctx('/invite@other_bot', 'supergroup');
  await onUpdate(c);
  assert.equal(c.photos.length, 0);
  assert.equal(client.calls.submit.length, 1);
});

test('/start in a group gives group instructions', async (t) => {
  const client = fakeClient();
  const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
  const c = ctx('/start@fieldnote_bot', 'supergroup');
  await onUpdate(c);
  assert.equal(client.calls.submit.length, 0);
  assert.equal(c.replies[0], welcomeText('fieldnote_bot', true));
  assert.ok(c.replies[0].includes('@fieldnote_bot <your question>'));
  assert.ok(!c.replies[0].includes('private chat'));
});

test('/start in private chat gives private instructions', async (t) => {
  const client = fakeClient();
  const { onUpdate } = createHostWorker({ runtimeData: await runtimeDir(t), client });
  const c = ctx('/start', 'private');
  await onUpdate(c);
  assert.equal(c.replies[0], welcomeText('fieldnote_bot', false));
  assert.ok(c.replies[0].includes('In this private chat'));
});

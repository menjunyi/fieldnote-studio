import { test } from 'node:test';
import assert from 'node:assert/strict';
import transport from '../lib/bot-transport.js';

test('sendPhoto uploads the generated PNG and caption to the validated chat', async (t) => {
  const oldFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, options) => {
    captured = { url: String(url), options };
    return {
      ok: true,
      status: 200,
      async text() { return JSON.stringify({ ok: true, result: { message_id: 81 } }); },
    };
  };
  t.after(() => { globalThis.fetch = oldFetch; });
  const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const result = await transport.sendPhoto('123456:private-token', 42, png, { caption: 'Scan to add the bot to a group.' });
  assert.deepEqual(result, { ok: true, messageId: 81 });
  assert.equal(captured.options.method, 'POST');
  assert.ok(captured.options.body instanceof FormData);
  assert.equal(captured.options.body.get('chat_id'), '42');
  assert.equal(captured.options.body.get('caption'), 'Scan to add the bot to a group.');
  const photo = captured.options.body.get('photo');
  assert.equal(photo.type, 'image/png');
  assert.deepEqual([...new Uint8Array(await photo.arrayBuffer())], [...png]);
  assert.match(captured.url, /sendPhoto$/);
});

test('sendPhoto rejects invalid input before making a request', async (t) => {
  const oldFetch = globalThis.fetch;
  let called = false;
  globalThis.fetch = async () => { called = true; throw new Error('unexpected network call'); };
  t.after(() => { globalThis.fetch = oldFetch; });
  const result = await transport.sendPhoto('token', 0, Buffer.from('x'));
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'bad_args');
  assert.equal(called, false);
});

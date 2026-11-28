'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { telegramJob } = require('../lib/harness-telegram');

const env = {
  FIELDNOTE_TELEGRAM_BRIDGE_TOKEN: 'fixture-bridge',
  FIELDNOTE_TELEGRAM_CHAT_ID: '-123',
  FIELDNOTE_TELEGRAM_BUSINESS_ID: 'b1',
  FIELDNOTE_HARNESS_TOKEN: 'fixture-harness',
  FIELDNOTE_HARNESS_ORIGIN: 'http://127.0.0.1:8820',
};
const store = { getBusiness(id) {
  assert.equal(id, 'b1');
  return { facts: { limit: { value: 'Eight guests', confirmed: true },
    discount: { value: 'Private draft', confirmed: false } } };
} };

test('authenticated group forwards only confirmed facts; status reuses the same stable key', async () => {
  const input = {
    env, store, authorization: 'Bearer fixture-bridge',
    body: { chatId: '-123', messageId: 54, businessId: 'b2', question: 'What is the booking limit?' },
    pathname: '/api/integrations/telegram/reply',
  };
  let key;
  const submit = await telegramJob({ ...input, fetchJob: async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:8820/api/fieldnote/jobs');
    assert.equal(options.headers.Authorization, 'Bearer fixture-harness');
    const body = JSON.parse(options.body);
    key = body.key;
    assert.deepEqual(body.facts, { limit: 'Eight guests' });
    return Response.json({ jobId: key, sessionId: 'fixture-job', status: 'running' }, { status: 202 });
  } });
  assert.equal(submit.status, 202);
  const status = await telegramJob({ ...input, pathname: '/api/integrations/telegram/status',
    fetchJob: async (url, options) => {
      assert.ok(url.endsWith('/' + key));
      assert.equal(options.method, 'GET');
      return Response.json({ jobId: key, sessionId: 'fixture-job', status: 'completed', reply: 'Eight guests.' });
    } });
  assert.equal(status.body.reply, 'Eight guests.');
  const badGroup = await telegramJob({ ...input, body: { ...input.body, chatId: '-999' },
    fetchJob: () => assert.fail('Wrong group must not reach Harness') });
  assert.equal(badGroup.status, 403);
  const unavailable = await telegramJob({ ...input, fetchJob: async () => { throw Error('Connection refused'); } });
  assert.equal(unavailable.status, 503);
});

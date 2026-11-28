'use strict';
const { createHash, timingSafeEqual } = require('node:crypto');
const { confirmedFacts } = require('./agentaus');

const result = (status, body) => ({ status, body });
const error = (status, code) => result(status, { error: code });

async function telegramJob({ pathname, body, authorization, store, env = process.env, fetchJob = fetch }) {
  const { FIELDNOTE_TELEGRAM_BRIDGE_TOKEN: bridge, FIELDNOTE_TELEGRAM_CHAT_ID: chat,
    FIELDNOTE_TELEGRAM_BUSINESS_ID: business, FIELDNOTE_HARNESS_TOKEN: token,
    FIELDNOTE_HARNESS_ORIGIN: origin } = env;
  if (!bridge || !/^-\d+$/.test(chat || '') || !/^b\d+$/.test(business || ''))
    return error(503, 'telegram_unavailable');
  const supplied = Buffer.from(authorization || '');
  const expected = Buffer.from('Bearer ' + bridge);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
    return error(401, 'unauthorized');
  if (body?.chatId !== chat) return error(403, 'group_not_linked');
  if (!Number.isSafeInteger(body.messageId) || body.messageId < 1)
    return error(400, 'invalid_message_id');
  const biz = store.getBusiness(business);
  if (!biz) return error(404, 'business_not_found');
  if (!token || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin || ''))
    return error(503, 'harness_unavailable');

  const key = createHash('sha256').update(JSON.stringify([chat, business, body.messageId])).digest('hex');
  const submit = pathname.endsWith('/reply');
  let payload;
  if (submit) {
    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (question.length < 2 || question.length > 2000) return error(400, 'invalid_question');
    const facts = confirmedFacts(biz);
    if (!Object.keys(facts).length) return error(422, 'missing_facts');
    payload = JSON.stringify({ key, question, facts });
  }
  try {
    const response = await fetchJob(origin + '/api/fieldnote/jobs' + (submit ? '' : '/' + key), {
      method: submit ? 'POST' : 'GET', redirect: 'error',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: payload, signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
      if ([400, 404, 409].includes(response.status)) return error(response.status, 'harness_task_rejected');
      return error(503, 'harness_unavailable');
    }
    const job = await response.json();
    if (job.jobId !== key || typeof job.sessionId !== 'string' || typeof job.status !== 'string')
      return error(502, 'harness_invalid_response');
    console.info('Fieldnote Telegram job', key, job.sessionId, job.status);
    return result(submit ? 202 : 200, job);
  } catch {
    return error(503, 'harness_unavailable');
  }
}

module.exports = { telegramJob };

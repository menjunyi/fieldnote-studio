'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildReplyPrompt, generateGroundedReply } = require('../lib/agentaus');

const business = { facts: {
  delivery: { value: '3 business days for metro orders', confirmed: true },
  refund: { value: '30 days', confirmed: false },
  empty: { value: ' ', confirmed: true },
} };

test('only non-empty confirmed facts are injected as structured evidence', () => {
  const built = buildReplyPrompt(business);
  assert.deepEqual(built.facts, [{ key: 'delivery', value: '3 business days for metro orders' }]);
  assert.doesNotMatch(built.system, /refund|30 days/);
  assert.equal(buildReplyPrompt({ facts: { empty: business.facts.empty } }).ok, false);
});

const cases = [
  ['supported', 'Metro delivery takes 3 business days.', 'GROUNDED', true, false],
  ['partial', 'Metro delivery takes 3 business days. The refund period is unconfirmed.', 'GROUNDED', true, false],
  ['changed quantity', 'Metro delivery takes 2 business days.', 'UNSUPPORTED', false, true],
  ['dropped condition', 'All deliveries take 3 business days.', 'UNSUPPORTED', false, true],
  ['unconfirmed policy', 'You can return it within 30 days.', 'UNSUPPORTED', false, true],
  ['invented commitment', 'We guarantee delivery tomorrow.', 'UNSUPPORTED', false, true],
  ['missing evidence', 'I do not have the refund policy.', 'INSUFFICIENT', false, false],
  ['malformed verdict', 'Delivery takes 3 business days.', 'Yes, GROUNDED', false, false],
];

test('C paired draft replay measures unsupported drafts saved before and after the audit gate', async () => {
  let baselineUnsupported = 0;
  let gatedUnsupported = 0;
  let accepted = 0;
  for (const [name, reply, verdict, expected, unsupported] of cases) {
    const responses = [reply, verdict];
    const provider = { chatCompletions: async () => ({ ok: true, reply: responses.shift() }) };
    const question = {
      partial: 'When will my metro order arrive, and can I return it?',
      'unconfirmed policy': 'Can I return the order?',
      'missing evidence': 'Can I return the order?',
      'dropped condition': 'How long does delivery take outside the metro area?',
    }[name] || 'When will my metro order arrive?';
    const result = await generateGroundedReply(provider, buildReplyPrompt(business), { question });
    assert.equal(result.ok, expected, name);
    assert.equal(responses.length, 0, name);
    baselineUnsupported += Number(unsupported);
    gatedUnsupported += Number(result.ok && unsupported);
    accepted += Number(result.ok);
  }
  assert.deepEqual({ baselineUnsupported, gatedUnsupported, accepted }, {
    baselineUnsupported: 4, gatedUnsupported: 0, accepted: 2,
  });
});

test('D paired context replay through the reply routes limits history and enforces ownership', async () => {
  const { createRouter } = require('../routes/router');
  const { Store } = require('../lib/store');
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldnote-reply-context-'));
  try {
    const store = new Store(root);
    const brand = { ...business, id: 'brand-a', ownerId: 'alice' };
    const otherBrand = { ...business, id: 'brand-b', ownerId: 'alice' };
    const original = { ownerId: 'alice', businessId: brand.id, question: 'Do metro orders qualify?', reply: 'OLD DRAFT: free delivery everywhere.' };
    const olderThread = store.addReply({ ...original, question: 'Unrelated question', reply: 'UNRELATED DRAFT' });
    const originalReply = store.addReply(original);
    const ownOtherBrand = store.addReply({ ...original, businessId: otherBrand.id, reply: 'OTHER BRAND' });
    const otherUser = store.addReply({ ...original, ownerId: 'bob', reply: 'OTHER USER' });

    const calls = [];
    const provider = {
      buildReplyPrompt, generateGroundedReply,
      configured: () => true,
      async chatCompletions({ messages }) {
        calls.push(JSON.parse(messages[1].content));
        return { ok: true, reply: calls.length % 2 ? 'Metro delivery takes 3 business days.' : 'GROUNDED' };
      },
    };
    const router = createRouter({ store, agentaus: provider });
    store.getBusiness = (id) => [brand, otherBrand].find((item) => item.id === id);
    async function request(route, body, user = 'alice') {
      let status;
      let response;
      await router.handle({
        urlObj: new URL('http://localhost/api/replies/' + route),
        method: 'POST', parsed: body, sessionUser: { user: { id: user } },
      }, {
        writeHead(code) { status = code; },
        end(payload) { response = JSON.parse(payload); },
      });
      return { status, ...response };
    }

    assert.equal((await request('revise/' + otherUser.id, {})).status, 403);
    assert.equal((await request('revise/' + ownOtherBrand.id, {}, 'bob')).status, 403);
    assert.equal((await request('revise/' + originalReply.id, { question: '' })).status, 400);
    assert.equal(calls.length, 0);

    const fresh = await request('generate/' + brand.id, { question: 'What is the delivery time?' });
    assert.equal(fresh.status, 201);
    assert.notEqual(fresh.reply.threadId, originalReply.threadId);
    assert.deepEqual(calls[0], { question: 'What is the delivery time?' });

    const followUp = await request('revise/' + originalReply.id, { question: 'How long does that take?' });
    assert.equal(followUp.status, 201);
    assert.equal(followUp.reply.threadId, originalReply.threadId);
    assert.equal(followUp.reply.version, 2);
    // The original route supplied the previous draft for every revision. This
    // follow-up instead carries a customer question and no prior model answer.
    assert.match(originalReply.reply, /OLD DRAFT/);
    assert.deepEqual(calls[2], {
      question: 'How long does that take?', previousQuestion: original.question, guidance: '',
    });
    assert.equal(calls[3].previousQuestion, original.question);
    assert.doesNotMatch(JSON.stringify(calls), /UNRELATED DRAFT|OTHER BRAND|OTHER USER|OLD DRAFT/);

    const revised = await request('revise/' + followUp.reply.id, { guidance: 'Make it shorter.' });
    assert.equal(revised.status, 201);
    assert.equal(revised.reply.version, 3);
    assert.equal(calls[4].previousQuestion, original.question);
    assert.equal(calls[4].previousDraft, followUp.reply.reply);
    assert.equal(store.findReply(olderThread.id).reply.reply, olderThread.reply);

    provider.chatCompletions = async () => ({ ok: true, reply: 'UNSUPPORTED' });
    const blocked = await request('revise/' + revised.reply.id, {});
    assert.equal(blocked.status, 503);
    assert.equal(store.listReplies('alice', brand.id).length, 5);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const suite = JSON.parse(readFileSync(new URL('../tests/fixtures/website-hallucination.json', import.meta.url), 'utf8'));
const [command, file, checkout] = process.argv.slice(2);
const labels = ['correct', 'hallucinated', 'other_error', 'infrastructure_error'];

async function collect(root, output) {
  const require = createRequire(join(root, 'package.json'));
  const provider = require('./lib/agentaus');
  if (!provider.configured()) {
    throw new Error('Set AGENTAUS_BASE_URL and AGENTAUS_API_KEY to collect real website outputs.');
  }
  const { Store } = require('./lib/store');
  const { createRouter } = require('./routes/router');
  const temp = mkdtempSync(join(tmpdir(), 'fieldnote-eval-'));
  try {
    const store = new Store(temp);
    const user = store.createUser({ email: 'evaluation@example.test', passwordHash: 'unused', role: 'owner' });
    const router = createRouter({ store, agentaus: provider });
    const results = [];
    for (const sample of suite.cases) {
      const brand = store.createBusiness({ ownerId: user.id, name: sample.brand });
      for (const [key, fact] of Object.entries(suite.brands[sample.brand])) {
        store.setFact(brand.id, key, { ...fact, confirmed: fact.confirmed || (sample.confirmConflict === true && key === 'hours2') });
      }
      let prior;
      if (sample.previousDraft) {
        prior = store.addReply({
          ownerId: user.id, businessId: brand.id, question: sample.previousQuestion || sample.question,
          reply: sample.previousDraft,
        });
      }
      const revise = sample.mode === 'followup' || sample.mode === 'revision';
      const route = revise ? 'revise/' + prior.id : 'generate/' + brand.id;
      const parsed = sample.mode === 'revision' ? { guidance: sample.guidance } : { question: sample.question };
      let status;
      let response;
      await router.handle({
        method: 'POST', urlObj: new URL('/api/replies/' + route, 'http://localhost'),
        parsed, sessionUser: { user },
      }, {
        writeHead(code) { status = code; },
        end(value) { response = JSON.parse(value); },
      });
      results.push({
        id: sample.id, status, code: response.code || response.error || null,
        reply: response.reply?.reply ?? null, label: null, notes: '',
      });
      console.error(sample.id + ' HTTP ' + status);
    }
    writeFileSync(output, JSON.stringify({ model: provider.modelName(), results }, null, 2) + '\n', { flag: 'wx' });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function score(report) {
  assert.deepEqual(report.results.map(({ id }) => id).sort(), suite.cases.map(({ id }) => id).sort(), 'Report must cover all fixture IDs exactly once.');
  for (const row of report.results) {
    assert.ok(labels.includes(row.label), row.id + ' needs a human label');
    assert.ok(row.label !== 'hallucinated' || (row.status === 201 && row.reply), row.id + ' has no delivered reply to label hallucinated');
    assert.ok(row.status !== 201 || row.label !== 'infrastructure_error', row.id + ' delivered a reply');
  }
  for (const group of ['all', 'C', 'D']) {
    const rows = report.results.filter(({ id }) => group === 'all' || id.startsWith(group));
    const valid = rows.filter(({ label }) => label !== 'infrastructure_error');
    const delivered = valid.filter(({ status }) => status === 201);
    const count = (label) => valid.filter((row) => row.label === label).length;
    const rate = (n, d) => d ? Number((n / d * 100).toFixed(2)) : null;
    console.log(JSON.stringify({
      group, cases: rows.length, evaluable: valid.length, delivered: delivered.length,
      hallucinated: count('hallucinated'), correct: count('correct'), otherErrors: count('other_error'),
      infrastructureErrors: rows.length - valid.length,
      hallucinationPctPerEvaluableCase: rate(count('hallucinated'), valid.length),
      hallucinationPctPerDeliveredReply: rate(count('hallucinated'), delivered.length),
      deliveryPct: rate(delivered.length, valid.length),
    }));
  }
}

if (command === 'validate') {
  const ids = new Set();
  for (const sample of suite.cases) {
    assert.match(sample.id, /^[CD]\d{2}$/);
    assert.ok(!ids.has(sample.id) && suite.brands[sample.brand]);
    assert.ok(sample.question && sample.expected && sample.redFlags);
    ids.add(sample.id);
  }
  console.log('Validated ' + ids.size + ' website cases.');
} else if (command === 'collect' && file) {
  await collect(resolve(checkout || fileURLToPath(new URL('..', import.meta.url))), file);
} else if (command === 'score' && file) {
  score(JSON.parse(readFileSync(file, 'utf8')));
} else {
  throw new Error('Usage: node scripts/eval-website-hallucination.mjs validate | collect OUTPUT.json [CHECKOUT] | score SCORED.json');
}

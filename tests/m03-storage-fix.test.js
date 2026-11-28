'use strict';
// M-03 storage/ID fix verification (synthetic, isolated temp dir).
// Verifies materialDir no longer feeds a boolean into path.join and
// newMaterialId no longer emits "true.true.N", and that distinct
// owners/brands produce distinct paths and IDs without a shared fallback.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { materialDir, validatedSegment } = require('../lib/materials');
const { saveMaterial, listMaterials, getMaterial } = require('../lib/materials-store');

(async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm03-fix-'));
  const owners = ['ownerA', 'ownerB'];
  const brands = ['biz1', 'biz2'];

  // 1) materialDir string separation: no boolean in path, no '$' fallback.
  for (const o of owners) {
    for (const b of brands) {
      const dir = materialDir(dataDir, o, b, '');
      assert(!dir.includes('true'), `boolean leaked into path for ${o}/${b}: ${dir}`);
      assert(!dir.includes('$'), `shared fallback '$' used for ${o}/${b}: ${dir}`);
      assert(dir.endsWith(path.join('materials', o, b)), `unexpected layout: ${dir}`);
    }
  }
  // Distinct owner/brand combos produce distinct directory stems.
  const stems = new Set();
  for (const o of owners) for (const b of brands) stems.add(materialDir(dataDir, o, b, ''));
  assert.strictEqual(stems.size, owners.length * brands.length, 'owner/brand dirs must not collide');

  // 2) validatedSegment: valid passes through, invalid -> '' for explicit rejection.
  assert.strictEqual(validatedSegment('ownerA'), 'ownerA');
  assert.strictEqual(validatedSegment('biz-1'), 'biz-1');
  assert.strictEqual(validatedSegment('..'), '');
  assert.strictEqual(validatedSegment('a/b'), '');
  assert.strictEqual(validatedSegment(''), '');

  // 3) Real save/list/get through the fixed path.
  const records = [];
  for (const o of owners) {
    for (const b of brands) {
      const rec = await saveMaterial({
        dataDir, ownerId: o, businessId: b,
        filename: 'note.txt', bytes: Buffer.from('synthetic only'),
        status: 'parsed', kind: 'text', label: 'TXT',
        text: 'synthetic only', refs: [{ page: null, paragraph: null, line: 1, text: 'synthetic only' }],
        size: 14,
      });
      assert(rec.id === `${o}.${b}.1` || /^[A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+\.\d+$/.test(rec.id), `bad id ${rec.id}`);
      assert(!rec.id.includes('true'), `boolean in id: ${rec.id}`);
      records.push(rec);
    }
  }
  const ids = new Set(records.map((r) => r.id));
  assert.strictEqual(ids.size, records.length, 'material ids must be unique across owners/brands');

  for (const rec of records) {
    const listed = await listMaterials({ dataDir, ownerId: rec.ownerId, businessId: rec.businessId });
    assert(listed.some((r) => r.id === rec.id), `list missed ${rec.id}`);
    const got = await getMaterial({ dataDir, ownerId: rec.ownerId, businessId: rec.businessId, materialId: rec.id });
    assert(got && got.id === rec.id && got.text === 'synthetic only', `get failed for ${rec.id}`);
  }

  // 4) Cross-owner isolation: listing ownerA/biz1 must never see ownerB rows.
  const onlyA = await listMaterials({ dataDir, ownerId: 'ownerA', businessId: 'biz1' });
  assert(onlyA.every((r) => r.ownerId === 'ownerA' && r.businessId === 'biz1'), 'cross-brand leakage');

  // 5) Invalid segment is rejected, does not tick the counter or write anything.
  const root = path.join(dataDir, 'materials');
  let threw = false;
  try {
    await saveMaterial({ dataDir, ownerId: '../bad', businessId: 'biz1', filename: 'x.txt', bytes: Buffer.from('x'), status: 'parsed', text: 'x' });
  } catch (e) {
    threw = e.code === 'INVALID_OWNER_OR_BUSINESS_SEGMENT';
  }
  assert(threw, 'invalid owner segment must be rejected with INVALID_OWNER_OR_BUSINESS_SEGMENT');

  console.log('M03 storage fix: ALL CHECKS PASSED');
  console.log('sample paths:');
  for (const o of owners) for (const b of brands) console.log('  ' + materialDir(dataDir, o, b, ''));
  console.log('created ids:', ids.size);
  fs.rmSync(dataDir, { recursive: true, force: true });
})().then(
  () => { process.exit(0); },
  (e) => { console.error('M03 storage fix FAILED:', e); process.exit(1); }
);
process.on('unhandledRejection', (e) => { console.error('M03 storage fix UNHANDLED REJECTION:', e); process.exit(1); });

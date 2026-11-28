'use strict';
// M-03 data-retention fix verification. Synthetic materials only, in isolated
// fresh os.tmpdir per scenario. NEVER touches real VM data.
//
// (A) Fresh temp storage with NO preseeded counter/parents: save/list/get works.
//     Multiple CONCURRENT saves produce distinct ids and FULL records.
// (B) After ownerA/biz1 already has records, snapshot SOURCE+METADATA hashes,
//     UNLINK the temporary materials/_seq.json (truly missing), then save the
//     same owner/brand: EXCLUSIVE directory creation must FAIL CLOSED
//     (STORAGE_ID_COLLISION), all prior source+metadata bytes UNCHANGED, and NO
//     false new success. The counter is never enumerated as a directory and a
//     newly attempted id is never included in the prior-id snapshot.
// (C) A CORRUPT counter after a saved baseline fails closed (COUNTER_CORRUPT)
//     and keeps all baseline source+metadata hashes.
// (D) Injected failure while WRITING the original source .part: the injected
//     operation really ran and threw (EIO), NO visible new parsed row, and all
//     prior source+metadata hashes are unchanged.
// (E) Injected failure during the source COMMIT (rename to original.<ext>): the
//     injected operation really ran and threw (EIO), NO visible new parsed row,
//     and all prior source+metadata hashes are unchanged.
// A counter collision must NEVER be allowed to substitute for the injected
// failure (asserted via a distinct non-collision EIO code on a fresh id).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const fsp = require('fs/promises');
const store = require('../lib/materials-store');

function sha(bytes) {
  return crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
}

function freshDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function recDir(dataDir, ownerId, businessId, id) {
  return path.join(dataDir, 'materials', ownerId, businessId, id);
}

function save(dataDir, ownerId, businessId, filename, text) {
  return store.saveMaterial({
    dataDir,
    ownerId,
    businessId,
    filename,
    bytes: Buffer.from(text),
    status: 'parsed',
    kind: 'text',
    label: 'TXT',
    text,
    refs: text ? [{ page: null, paragraph: null, line: 1, text: text }] : [],
  });
}

async function snapshot(dataDir, ownerId, businessId) {
  const rows = await store.listMaterials({ dataDir, ownerId, businessId });
  const out = {};
  for (const rec of rows) {
    const d = recDir(dataDir, ownerId, businessId, rec.id);
    out[rec.id] = {
      source: sha(fs.readFileSync(path.join(d, 'original.txt'))),
      metadata: sha(fs.readFileSync(path.join(d, 'data.json'))),
    };
  }
  return out;
}

async function assertUnchanged(dataDir, ownerId, businessId, before) {
  const rows = await store.listMaterials({ dataDir, ownerId, businessId });
  assert.strictEqual(rows.length, Object.keys(before).length, 'row count changed');
  for (const rec of rows) {
    const d = recDir(dataDir, ownerId, businessId, rec.id);
    if (!before[rec.id]) {
      assert(false, 'unexpected new row appeared: ' + rec.id);
    }
    assert.strictEqual(
      sha(fs.readFileSync(path.join(d, 'original.txt'))),
      before[rec.id].source,
      'source hash changed for ' + rec.id
    );
    assert.strictEqual(
      sha(fs.readFileSync(path.join(d, 'data.json'))),
      before[rec.id].metadata,
      'metadata hash changed for ' + rec.id
    );
  }
}

async function scenarioA() {
  const dataDir = freshDir('m03A-');
  try {
    // Normal save / list / get on a pristine temp dir (no counter, no parents).
    const a = await save(dataDir, 'ownerA', 'biz1', 'a.txt', 'alpha source');
    assert(/^ownerA\.biz1\.\d+$/.test(a.id), 'bad id ' + a.id);
    const srcP = path.join(recDir(dataDir, 'ownerA', 'biz1', a.id), 'original.txt');
    assert.strictEqual(fs.readFileSync(srcP, 'utf8'), 'alpha source', 'source bytes not persisted');

    const listed = await store.listMaterials({ dataDir, ownerId: 'ownerA', businessId: 'biz1' });
    assert(
      listed.some((r) => r.id === a.id && r.text === 'alpha source'),
      'list missed the saved record'
    );
    const got = await store.getMaterial({
      dataDir, ownerId: 'ownerA', businessId: 'biz1', materialId: a.id,
    });
    assert(got && got.id === a.id && got.text === 'alpha source', 'get failed');

    // Multiple concurrent saves: distinct ids and full records.
    const concurrent = await Promise.all(
      Array.from({ length: 8 }, (_, i) => save(dataDir, 'ownerA', 'biz1', 'c' + i + '.txt', 'concurrent ' + i))
    );
    const ids = concurrent.map((r) => r.id);
    assert.strictEqual(new Set(ids).size, ids.length, 'concurrent saves reused an id');
    const all = await store.listMaterials({ dataDir, ownerId: 'ownerA', businessId: 'biz1' });
    concurrent.forEach((r, i) => {
      const expectText = 'concurrent ' + i;
      const row = all.find((x) => x.id === r.id);
      assert(row, 'concurrent record missing: ' + r.id);
      assert.strictEqual(row.ownerId, 'ownerA', 'ownerId wrong for ' + r.id);
      assert.strictEqual(row.businessId, 'biz1', 'businessId wrong for ' + r.id);
      assert.strictEqual(row.text, expectText, 'parsed text wrong for ' + r.id + ' (' + r.text + ')');
      const p = path.join(recDir(dataDir, 'ownerA', 'biz1', r.id), 'original.txt');
      assert.strictEqual(fs.readFileSync(p, 'utf8'), expectText, 'concurrent source bytes corrupted ' + r.id);
    });
    console.log('  (A) fresh temp storage: save/list/get OK; ' + ids.length + ' concurrent saves with distinct ids');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function scenarioB() {
  const dataDir = freshDir('m03B-');
  try {
    // Baseline record, then snapshot its source+metadata hashes.
    await save(dataDir, 'ownerA', 'biz1', 'f0.txt', 'baseline0');
    const before = await snapshot(dataDir, 'ownerA', 'biz1');
    assert(Object.keys(before).length >= 1, 'scenario B needs an existing first record');

    // Truly MISSING counter: unlink the temporary materials/_seq.json.
    fs.rmSync(path.join(dataDir, 'materials', '_seq.json'), { force: true });

    // Same owner/brand save must fail closed on the exclusive directory create.
    let threw = null;
    try {
      await save(dataDir, 'ownerA', 'biz1', 'b.txt', 'new bytes');
    } catch (e) {
      threw = e;
    }
    assert(threw, 'missing-counter same-owner save must fail closed; did not throw');
    assert.strictEqual(
      threw.code,
      'STORAGE_ID_COLLISION',
      'expected exclusive collision, got ' + threw.code
    );
    // No false new success and all prior source+metadata hashes byte-identical.
    await assertUnchanged(dataDir, 'ownerA', 'biz1', before);
    console.log('  (B) missing counter after record: same-owner save fails closed (' + threw.code + '), prior hashes unchanged');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function scenarioC() {
  const dataDir = freshDir('m03C-');
  try {
    await save(dataDir, 'ownerA', 'biz1', 'c0.txt', 'baselineC');
    const before = await snapshot(dataDir, 'ownerA', 'biz1');

    // Corrupt the counter AFTER the saved baseline.
    fs.writeFileSync(path.join(dataDir, 'materials', '_seq.json'), '{not json!!', 'utf8');
    let threw = null;
    try {
      await save(dataDir, 'ownerA', 'biz1', 'c1.txt', 'no persist');
    } catch (e) {
      threw = e;
    }
    assert(threw, 'corrupt counter must fail closed; did not throw');
    assert.strictEqual(threw.code, 'COUNTER_CORRUPT', 'expected COUNTER_CORRUPT, got ' + threw.code);
    await assertUnchanged(dataDir, 'ownerA', 'biz1', before);
    console.log('  (C) corrupt counter after baseline: fails closed (' + threw.code + '), prior hashes unchanged');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function scenarioD() {
  const dataDir = freshDir('m03D-');
  try {
    // Baseline with normal io in place.
    await save(dataDir, 'ownerA', 'biz1', 'd0.txt', 'baselineD');
    const before = await snapshot(dataDir, 'ownerA', 'biz1');

    const origWriteFile = fsp.writeFile;
    let wrotePart = false;
    fsp.writeFile = async function (file, data, opt) {
      if (String(file).endsWith('.part')) {
        wrotePart = true;
        const e = new Error('injected original-write failure');
        e.code = 'EIO';
        throw e;
      }
      return origWriteFile.call(this, file, data, opt);
    };
    try {
      let threw = null;
      try {
        await save(dataDir, 'ownerA', 'biz1', 'd1.txt', 'no persist D');
      } catch (e) {
        threw = e;
      }
      assert(wrotePart, 'injected .part write never ran');
      assert(threw, 'injected original-source write failure did not throw');
      assert.notStrictEqual(
        threw.code,
        'STORAGE_ID_COLLISION',
        'counter collision substituted for the injected failure'
      );
      assert.strictEqual(threw.code, 'EIO', 'expected injected EIO, got ' + threw.code);
      await assertUnchanged(dataDir, 'ownerA', 'biz1', before);
      console.log('  (D) injected original .part write failure: ran+threw (' + threw.code + '), no new row, prior hashes unchanged');
    } finally {
      fsp.writeFile = origWriteFile;
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function scenarioE() {
  const dataDir = freshDir('m03E-');
  try {
    // Baseline with normal io in place.
    await save(dataDir, 'ownerA', 'biz1', 'e0.txt', 'baselineE');
    const before = await snapshot(dataDir, 'ownerA', 'biz1');

    const origRename = fsp.rename;
    let didRename = false;
    fsp.rename = async function (from, to) {
      didRename = true;
      const e = new Error('injected commit/rename failure');
      e.code = 'EIO';
      throw e;
    };
    try {
      let threw = null;
      try {
        await save(dataDir, 'ownerA', 'biz1', 'e1.txt', 'no persist E');
      } catch (e) {
        threw = e;
      }
      assert(didRename, 'injected rename never ran');
      assert(threw, 'injected commit/rename failure did not throw');
      assert.notStrictEqual(
        threw.code,
        'STORAGE_ID_COLLISION',
        'counter collision substituted for the injected failure'
      );
      assert.strictEqual(threw.code, 'EIO', 'expected injected EIO, got ' + threw.code);
      await assertUnchanged(dataDir, 'ownerA', 'biz1', before);
      console.log('  (E) injected commit/rename failure: ran+threw (' + threw.code + '), no new row, prior hashes unchanged');
    } finally {
      fsp.rename = origRename;
    }
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function main() {
  console.log('M03 retention fix: running isolated fresh os.tmpdir scenarios...');
  await scenarioA();
  await scenarioB();
  await scenarioC();
  await scenarioD();
  await scenarioE();
  console.log('M03 retention fix: ALL CHECKS PASSED');
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error('M03 retention fix FAILED:', e);
    process.exit(1);
  }
);
process.on('unhandledRejection', (e) => {
  console.error('M03 retention fix UNHANDLED REJECTION:', e);
  process.exit(1);
});

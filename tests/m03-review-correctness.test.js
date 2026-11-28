'use strict';
// M-03 review/confirm correctness (synthetic, isolated tmp env, NO AI/no HTTP).
//
// Isolation contract:
//   * UNIQUE mkdtemp root created and NEXORA_DATA_DIR pointed INSIDE it BEFORE
//     requiring the modules, so nothing can resolve to - or read from - the
//     authoritative/workspace data dirs.
//   * The ACTUAL store path is asserted to be inside tmpRoot and NOT equal to
//     the authoritative dir or workspace ./data.
//   * No TCP, no live server, no real AI: the digest provider is a test-only
//     labelled stub; source drift is simulated via a clearly-labelled store
//     collaborator, never by weakening generation-time validation.
//
// Coverage (confirmation correctness defects):
//   1) Identical submission creates NO extra facts/events (idempotency-complete,
//      including replace:false persisted as a real boolean; reject+replace is
//      normalised to replace:false before both comparison and storage).
//   2) Batch validation is all-or-nothing: a LATER invalid/conflicting candidate
//      leaves ZERO earlier writes (no partial confirmations).
//   3) Two accepted candidates editing the SAME key (opening_hours) to DIFFERENT
//      values in ONE batch are rejected (staged-fact ambiguity), leaving no
//      earlier partial fact/audit.
//   4) Canonical commit write/rename EIO failure leaves NO unaudited fact in
//      memory or disk (atomic commit + memory rollback; store usable afterwards;
//      original generated digest bytes unchanged; previous records unchanged).
//   5) Existing DIFFERENT confirmed fact conflicts unless replace:true (explicit
//      reviewed replacement); repeated decisions do not append events or change
//      facts.
//   6) Accepted EDITED key/value truly persists while the original digest file
//      hash + text stays byte-identical (immutable digest untouched).
//   7) Foreign owner/brand/SOURCE drift at review time is rejected while
//      generation-time validation is preserved.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// ---- Isolation: unique tmp root + data dir BEFORE require ----
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-review-' + process.pid + '-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.NEXORA_DATA_DIR = dataDir;
delete process.env.AGENTAUS_BASE_URL;
delete process.env.AGENTAUS_API_KEY;

const digest = require('../lib/digest');
const materialsStore = require('../lib/materials-store');
const { Store } = require('../lib/store');

const authoritative = '/home/agentau/.local/share/nexora-agentau/data';
const workspaceData = path.join(__dirname, '..', 'data');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; console.log('FAIL: ' + name + (detail ? ' => ' + detail : '')); }
}

async function seedMaterial(dataDir, ownerId, businessId, n, text, refs) {
  return materialsStore.saveMaterial({
    dataDir, ownerId, businessId,
    filename: 'doc' + n + '.txt',
    bytes: Buffer.from(text, 'utf8'),
    status: 'parsed', kind: 'text', label: null,
    text, refs,
    sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
    size: Buffer.byteLength(text),
  });
}

function hashRaw(raw) {
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex');
}

// Snapshot the store queue/service records so we can prove "previous records
// unchanged" after a failure.
function queueSnapshot(store) {
  return JSON.stringify({
    users: store.data.users,
    businesses: store.data.businesses,
    sessions: store.data.sessions,
    replies: store.data.replies,
    reviewAudit: store.data.reviewAudit,
    nextIds: store.data.nextIds,
  });
}

// Read a digest record from disk and return { hash, text } to prove immutability.
function digestFileState(dataDir, ownerId, businessId, digestId) {
  const p = path.join(dataDir, 'digests', ownerId, businessId, digestId, 'data.json');
  const raw = fs.readFileSync(p, 'utf8');
  return { hash: hashRaw(raw), text: raw };
}

// Test-only labelled provider stub: NEVER a production fallback — only proves the
// module invokes the provider with the contract and returns synthetic candidates.
function stubProvider(replyText) {
  return {
    chatCompletions: async () => ({ ok: true, reply: replyText, usage: { input_tokens: 1, output_tokens: 2 } }),
  };
}

(async () => {
  const store = new Store(dataDir);
  if (!store.dir.startsWith(tmpRoot + path.sep)) throw new Error('store.dir not inside tmpRoot: ' + store.dir);
  if (store.dir !== dataDir) throw new Error('store.dir !== configured dataDir: ' + store.dir);
  if (store.dir === authoritative || store.dir === workspaceData) throw new Error('store.dir collides with protected data');
  console.log('TEST_ISOLATION: store.dir=' + store.dir);

  // Real legal user + business via the REAL store API; returned IDs drive ALL
  // subsequent material/digest/review setup. Ownership guards stay intact.
  const ownerRec = store.createUser({ email: 'review-owner@test.com', passwordHash: 'h', role: 'owner', name: 'Review Owner' });
  const ownerId = ownerRec.id; // 'u1'
  const foreignUser = store.createUser({ email: 'foreign@test.com', passwordHash: 'h', role: 'owner', name: 'Foreign' });
  const foreignOwner = foreignUser.id;
  const bizRec = store.createBusiness({ ownerId, name: 'Review Corp' });
  const businessId = bizRec.id; // 'b1'
  const foreignBizRec = store.createBusiness({ ownerId, name: 'Foreign Brand' });
  const foreignBrand = foreignBizRec.id;

  const mtext = 'The store opens at 09:00 and closes at 18:00 daily.\nRefund within 30 days.';
  const m1 = await seedMaterial(dataDir, ownerId, businessId, 1, mtext, [
    { line: 1, text: 'The store opens at 09:00 and closes at 18:00 daily.' },
    { line: 2, text: 'Refund within 30 days.' },
  ]);

  // Happy-path digest via createDigest with a test-only stub (no real AI).
  // Two pending candidates: c1 -> opening_hours, c2 -> refund terms.
  const replyOk =
    'Summary: Pricing and hours material.\nCANDIDATES:\n' +
    '[{"fact":"opening_hours","materialId":"' + m1.id + '","sha256":"' + m1.sha256 + '","ref":"L1","owner":null,"date":null},' +
    '{"fact":"refund_policy","materialId":"' + m1.id + '","sha256":"' + m1.sha256 + '","ref":"L2","owner":null,"date":null}]';
  const created = await digest.createDigest({ dataDir, ownerId, businessId, materialIds: [m1.id], materialsStore, agentaus: stubProvider(replyOk) });
  assert(created.ok === true, 'createDigest failed: ' + JSON.stringify(created));
  const digestRec = created.digest;
  const [c1, c2] = digestRec.candidates;
  const digestFileBefore = digestFileState(dataDir, ownerId, businessId, digestRec.id);
  const auditKey = ownerId + '::' + businessId + '::' + digestRec.id;
  const reviewStore = {
    fetchFact: (bid, key) => store.fetchFact(bid, key),
    commitReviews: (bid, opts) => store.commitReviews(bid, opts),
    getAuditEvents: (key) => store.getAuditEvents(key),
  };

  // Total fact count helper (all business facts across this brand).
  const factCount = (bizId) => Object.keys((store.getBusiness(bizId) || {}).facts || {}).length;
  const queueBeforeT3 = queueSnapshot(store);

  // ---- T1. identical submission creates NO extra facts/events (idempotency) ----
  const r1 = await digest.confirmReviews({
    dataDir, ownerId, businessId, digestId: digestRec.id,
    decisions: [{ candidateId: c1.id, decision: 'accept', replace: false, key: 'opening_hours', value: '09:00-18:00' }],
    materialsStore, store: reviewStore,
  });
  check('T1 first accept ok', r1.ok === true && r1.accepted === 1, JSON.stringify(r1).slice(0, 120));
  check('T1 fact persisted with reviewed key/value', store.fetchFact(businessId, 'opening_hours') && store.fetchFact(businessId, 'opening_hours').value === '09:00-18:00', JSON.stringify(store.fetchFact(businessId, 'opening_hours')));
  check('T1 audit event records original fact + reviewed fields', (() => { const ev = store.getAuditEvents(auditKey)[0]; return ev && ev.fact === 'opening_hours' && ev.key === 'opening_hours' && ev.value === '09:00-18:00' && ev.keyEdited === false && ev.valueEdited === true; })(), JSON.stringify(store.getAuditEvents(auditKey)[0]));
  check('T1 exactly one audit event after first accept', store.getAuditEvents(auditKey).length === 1, 'n=' + store.getAuditEvents(auditKey).length);

  // Re-submit the IDENTICAL decision (replace:false persisted as real boolean).
  const r1b = await digest.confirmReviews({
    dataDir, ownerId, businessId, digestId: digestRec.id,
    decisions: [{ candidateId: c1.id, decision: 'accept', replace: false, key: 'opening_hours', value: '09:00-18:00' }],
    materialsStore, store: reviewStore,
  });
  check('T1 re-submit is idempotent (existingEvent, no duplicate)', r1b.results[0].existingEvent === true && store.getAuditEvents(auditKey).length === 1, 'events=' + store.getAuditEvents(auditKey).length);
  check('T1 re-submit creates NO extra fact write', store.fetchFact(businessId, 'opening_hours').value === '09:00-18:00', '');
  check('T1 events persist replace as real boolean', store.getAuditEvents(auditKey)[0].replace === false && 'replace' in store.getAuditEvents(auditKey)[0], JSON.stringify(store.getAuditEvents(auditKey)[0]));

  // ---- T1b. reject with replace:true is normalised to false (idempotent) ----
  const evBeforeRej = store.getAuditEvents(auditKey).length;
  const rej = await digest.confirmReviews({
    dataDir, ownerId, businessId, digestId: digestRec.id,
    decisions: [{ candidateId: c2.id, decision: 'reject', replace: true }],
    materialsStore, store: reviewStore,
  });
  check('T1b reject with replace:true ok', rej.ok === true && rej.rejected === 1, JSON.stringify(rej));
  check('T1b reject event persisted replace:false', (() => { const ev = store.getAuditEvents(auditKey)[evBeforeRej]; return ev && ev.decision === 'reject' && ev.replace === false && ev.value === 'refund_policy'; })(), JSON.stringify(store.getAuditEvents(auditKey)[evBeforeRej]));
  // Re-submit the SAME reject WITH replace:true — must match the normalised record.
  const rej2 = await digest.confirmReviews({
    dataDir, ownerId, businessId, digestId: digestRec.id,
    decisions: [{ candidateId: c2.id, decision: 'reject', replace: true }],
    materialsStore, store: reviewStore,
  });
  check('T1b reject re-submit idempotent (no dup event)', rej2.results[0].existingEvent === true && store.getAuditEvents(auditKey).length === evBeforeRej + 1, 'events=' + store.getAuditEvents(auditKey).length);
  check('T1b reject created NO fact', store.fetchFact(businessId, 'refund_policy') === null, '');

  // ---- T1c. A->B->A reviewed value sequence (Bug A) ----
  // A reviewer accepts candidate/key with value A (replace:true), edits it to B
  // (replace:true), then edits BACK to A (replace:true). The latest intentional A
  // must SAVE and append a NEW audit event (NOT be discarded by matching the old
  // historical A signature), so the final fact is A with a new event. Immediately
  // repeating identical A (same candidate/key/value/replace) stays idempotent.
  const createdAB = await digest.createDigest({ dataDir, ownerId, businessId, materialIds: [m1.id], materialsStore, agentaus: stubProvider(replyOk) });
  assert(createdAB.ok === true, 'createDigest A->B->A failed');
  const digestRecAB = createdAB.digest;
  const digestABBefore = digestFileState(dataDir, ownerId, businessId, digestRecAB.id);
  const [abC1, abC2] = digestRecAB.candidates;
  const auditKeyAB = ownerId + '::' + businessId + '::' + digestRecAB.id;
  const seqKey = 'opening_hours_ab';
  const acceptAB = async (value) => digest.confirmReviews({
    dataDir, ownerId, businessId, digestId: digestRecAB.id,
    decisions: [{ candidateId: abC1.id, decision: 'accept', replace: true, key: seqKey, value }],
    materialsStore, store: reviewStore,
  });
  const rAB1 = await acceptAB('A');
  const evAB1 = store.getAuditEvents(auditKeyAB).length;
  check('T1c A->B->A step1 (A) saved fact + audit', rAB1.ok === true && store.fetchFact(businessId, seqKey) && store.fetchFact(businessId, seqKey).value === 'A' && evAB1 === 1, 'n=' + evAB1 + ' fact=' + JSON.stringify(store.fetchFact(businessId, seqKey)));
  const rAB2 = await acceptAB('B');
  const evAB2 = store.getAuditEvents(auditKeyAB).length;
  check('T1c A->B->A step2 (B) edits fact + appends audit', rAB2.ok === true && store.fetchFact(businessId, seqKey).value === 'B' && evAB2 === 2 && rAB2.results[0].existingEvent === false, 'n=' + evAB2 + ' fact=' + store.fetchFact(businessId, seqKey).value);
  const rAB3 = await acceptAB('A');
  const evAB3 = store.getAuditEvents(auditKeyAB).length;
  check('T1c A->B->A step3 (A) NOT discarded; final fact A with NEW event', rAB3.ok === true && store.fetchFact(businessId, seqKey).value === 'A' && evAB3 === 3 && rAB3.results[0].existingEvent === false, 'n=' + evAB3 + ' fact=' + store.fetchFact(businessId, seqKey).value);
  const lastAB = store.getAuditEvents(auditKeyAB)[evAB3 - 1];
  check('T1c A->B->A latest event is the new intentional A', !!lastAB && lastAB.decision === 'accept' && lastAB.value === 'A' && lastAB.key === seqKey && lastAB.replace === true, JSON.stringify(lastAB));
  // Immediately repeating the CURRENT A is idempotent (no new event).
  const rABrep = await acceptAB('A');
  check('T1c A->B->A immediate repeat of A stays idempotent (no new event)', rABrep.results[0].existingEvent === true && store.getAuditEvents(auditKeyAB).length === evAB3, 'n=' + store.getAuditEvents(auditKeyAB).length);
  // Original digest file untouched by the A->B->A sequence.
  check('T1c A->B->A digest immutable (own baseline)', digestFileState(dataDir, ownerId, businessId, digestRecAB.id).hash === digestABBefore.hash && digestFileState(dataDir, ownerId, businessId, digestRecAB.id).text === digestABBefore.text, '');
  // ---- T2. later invalid candidate -> ZERO earlier writes ----
  // A FRESH valid first operation (c2 -> hrs_note, never confirmed before) followed
  // by a later UNKNOWN_CANDIDATE must leave ZERO writes: the whole batch is
  // prevalidated BEFORE any commit, so not even the valid first op persists.
  const auditBefore2 = store.getAuditEvents(auditKey).length;
  const factsBefore2 = factCount(businessId);
  const diskBefore2 = fs.readFileSync(store.file, 'utf8');
  let t2Err = null;
  try {
    await digest.confirmReviews({
      dataDir, ownerId, businessId, digestId: digestRec.id,
      decisions: [
        { candidateId: c2.id, decision: 'accept', replace: false, key: 'hours_note', value: 'Daily 09:00-18:00' }, // FRESH valid op
        { candidateId: 'owner.brand.999.c9', decision: 'accept' }, // UNKNOWN_CANDIDATE
      ],
      materialsStore, store: reviewStore,
    });
  } catch (e) { t2Err = e; }
  check('T2 whole batch rejected on UNKNOWN_CANDIDATE', t2Err && t2Err.code === 'UNKNOWN_CANDIDATE', t2Err ? t2Err.code : 'no-throw');
  check('T2 FRESH first op did NOT persist (facts + audit unchanged)', store.fetchFact(businessId, 'hours_note') === null && store.fetchFact(businessId, 'refund_policy') === null && store.getAuditEvents(auditKey).length === auditBefore2 && factCount(businessId) === factsBefore2, 'events=' + store.getAuditEvents(auditKey).length + ' facts=' + factCount(businessId));
  check('T2 disk bytes unchanged (no partial write)', fs.readFileSync(store.file, 'utf8') === diskBefore2, '');

  // ---- T2b. later conflicting candidate (staged) -> ZERO earlier writes ----
  // c2.confirm accepts a DIFFERENT value for opening_hours in the SAME batch that
  // already accepted opening_hours -> staged ambiguity must reject the WHOLE batch.
  // Use a fresh digest to avoid hitting the already-confirmed opening_hours on disk.
  const created2 = await digest.createDigest({ dataDir, ownerId, businessId, materialIds: [m1.id], materialsStore, agentaus: stubProvider(replyOk) });
  assert(created2.ok === true, 'createDigest2 failed');
  const digestRec2 = created2.digest;
  const digest2Before = digestFileState(dataDir, ownerId, businessId, digestRec2.id);
  const [d2c1, d2c2] = digestRec2.candidates;
  const auditKey2 = ownerId + '::' + businessId + '::' + digestRec2.id;
  const factsBefore2b = factCount(businessId);
  const auditBefore2b = store.getAuditEvents(auditKey2).length;
  // Both candidates edit the SAME key 'opening_hours' to DIFFERENT values in one batch.
  let t2bErr = null;
  try {
    await digest.confirmReviews({
      dataDir, ownerId, businessId, digestId: digestRec2.id,
      decisions: [
        { candidateId: d2c1.id, decision: 'accept', replace: false, key: 'opening_hours', value: '09:00-18:00' },
        { candidateId: d2c2.id, decision: 'accept', replace: false, key: 'opening_hours', value: '10:00-17:00' },
      ],
      materialsStore, store: reviewStore,
    });
  } catch (e) { t2bErr = e; }
  check('T2b staged same-key different-value rejected (FACT_CONFLICT)', t2bErr && t2bErr.code === 'FACT_CONFLICT', t2bErr ? t2bErr.code : 'no-throw');
  check('T2b ZERO earlier writes on staged conflict', store.getAuditEvents(auditKey2).length === auditBefore2b && factCount(businessId) === factsBefore2b, 'events=' + store.getAuditEvents(auditKey2).length + ' facts=' + factCount(businessId));
  check('T2b digest file still immutable (own baseline)', digestFileState(dataDir, ownerId, businessId, digestRec2.id).hash === digest2Before.hash && digestFileState(dataDir, ownerId, businessId, digestRec2.id).text === digest2Before.text, '');

  // ---- T2c. fresh key, two candidates stage DIFFERENT values, NO replace ----
  // Bug B regression: with NO stored fact for a fresh key, existing is null. The
  // conflict path must return specifically FACT_CONFLICT (not a TypeError from
// dereferencing existing.value) and leave ZERO facts/audit and unchanged disk.
  const created4 = await digest.createDigest({ dataDir, ownerId, businessId, materialIds: [m1.id], materialsStore, agentaus: stubProvider(replyOk) });
  assert(created4.ok === true, 'createDigest4 failed');
  const digestRec4 = created4.digest;
  const digest4Before = digestFileState(dataDir, ownerId, businessId, digestRec4.id);
  const [d4c1, d4c2] = digestRec4.candidates;
  const auditKey4 = ownerId + '::' + businessId + '::' + digestRec4.id;
  const factsBefore4c = factCount(businessId);
  const auditBefore4c = store.getAuditEvents(auditKey4).length;
  // 'brand_new_key' does NOT exist on disk; both candidates target it with different
  // reviewed values and NO replace -> staged ambiguity on a fresh key.
  let t2cErr = null;
  try {
    await digest.confirmReviews({
      dataDir, ownerId, businessId, digestId: digestRec4.id,
      decisions: [
        { candidateId: d4c1.id, decision: 'accept', replace: false, key: 'brand_new_key', value: 'value-A' },
        { candidateId: d4c2.id, decision: 'accept', replace: false, key: 'brand_new_key', value: 'value-B' },
      ],
      materialsStore, store: reviewStore,
    });
  } catch (e) { t2cErr = e; }
  check('T2c fresh-key staged conflict returns FACT_CONFLICT (not TypeError)', t2cErr && t2cErr.code === 'FACT_CONFLICT', t2cErr ? (t2cErr.code || String(t2cErr.message)) : 'no-throw');
  check('T2c ZERO new fact/audit on fresh-key conflict', store.fetchFact(businessId, 'brand_new_key') === null && store.getAuditEvents(auditKey4).length === auditBefore4c && factCount(businessId) === factsBefore4c, 'events=' + store.getAuditEvents(auditKey4).length + ' facts=' + factCount(businessId));
  check('T2c no digest mutation on fresh-key conflict', digestFileState(dataDir, ownerId, businessId, digestRec4.id).hash === digest4Before.hash && digestFileState(dataDir, ownerId, businessId, digestRec4.id).text === digest4Before.text, '');

  // ---- T5. accepted EDITED key/value persists; original digest immutable ----
  // c2 (refund_policy) accepted with an edited value against a FRESH digest.
  const created3 = await digest.createDigest({ dataDir, ownerId, businessId, materialIds: [m1.id], materialsStore, agentaus: stubProvider(replyOk) });
  assert(created3.ok === true, 'createDigest3 failed');
  const digestRec3 = created3.digest;
  const digest3Before = digestFileState(dataDir, ownerId, businessId, digestRec3.id);
  const [d3c1, d3c2] = digestRec3.candidates;
  const auditKey3 = ownerId + '::' + businessId + '::' + digestRec3.id;
  const editedKey = 'opening_hours';
  const editedValue = '09:00-18:00 (weekdays only)';
  const r5 = await digest.confirmReviews({
    dataDir, ownerId, businessId, digestId: digestRec3.id,
    decisions: [{ candidateId: d3c1.id, decision: 'accept', replace: true, key: editedKey, value: editedValue }],
    materialsStore, store: reviewStore,
  });
  check('T5 reviewed edited key/value truly saved', r5.ok === true && store.fetchFact(businessId, editedKey) && store.fetchFact(businessId, editedKey).value === editedValue, JSON.stringify(store.fetchFact(businessId, editedKey)));
  const after5 = store.getAuditEvents(auditKey3);
  const editedEv = after5.find((e) => e.candidateId === d3c1.id);
  check('T5 audit records edited key/value + original generated fact', !!editedEv && editedEv.fact === 'opening_hours' && editedEv.key === editedKey && editedEv.value === editedValue && editedEv.valueEdited === true && editedEv.replace === true, JSON.stringify(editedEv));
  // Original digest file is byte-identical (immutable) vs ITS OWN before-state.
  const digestFileAfter = digestFileState(dataDir, ownerId, businessId, digestRec3.id);
  check('T5 original digest file hash + text unchanged (own baseline)', digestFileAfter.hash === digest3Before.hash && digestFileAfter.text === digest3Before.text, '');

  // ---- T4. existing different confirmed fact conflicts unless replace:true ----
  // refund_policy already exists? No — set up a conflicting confirmed fact directly.
  store.setFact(businessId, 'refund_policy', { value: 'Refund within 45 days', confirmed: true, note: 'pre-existing' });
  const auditBefore4 = store.getAuditEvents(auditKey).length;
  const factsBefore4 = factCount(businessId);
  let t4Err = null;
  await digest.confirmReviews({
    dataDir, ownerId, businessId, digestId: digestRec.id,
    decisions: [{ candidateId: c2.id, decision: 'accept', replace: false, key: 'refund_policy', value: 'Refund within 30 days' }],
    materialsStore, store: reviewStore,
  }).catch((e) => { t4Err = e; });
  check('T4 conflicting value without replace rejected (FACT_CONFLICT)', t4Err && t4Err.code === 'FACT_CONFLICT', t4Err ? t4Err.code : 'no-throw');
  check('T4 conflict leaves existing fact + audit unchanged', store.fetchFact(businessId, 'refund_policy').value === 'Refund within 45 days' && store.getAuditEvents(auditKey).length === auditBefore4 && factCount(businessId) === factsBefore4, '');
  // Explicit reviewed replacement (replace:true) DOES overwrite with audit.
  const r4b = await digest.confirmReviews({
    dataDir, ownerId, businessId, digestId: digestRec.id,
    decisions: [{ candidateId: c2.id, decision: 'accept', replace: true, key: 'refund_policy', value: 'Refund within 30 days' }],
    materialsStore, store: reviewStore,
  });
  check('T4 explicit replace:true overwrites and records replacement', r4b.ok === true && r4b.replaced === 1 && store.fetchFact(businessId, 'refund_policy').value === 'Refund within 30 days', '');
  check('T4 replacement appended (events grew by exactly one)', store.getAuditEvents(auditKey).length === auditBefore4 + 1, 'events=' + store.getAuditEvents(auditKey).length);
  // Repeat the same replacement -> idempotent, no dup.
  const r4c = await digest.confirmReviews({
    dataDir, ownerId, businessId, digestId: digestRec.id,
    decisions: [{ candidateId: c2.id, decision: 'accept', replace: true, key: 'refund_policy', value: 'Refund within 30 days' }],
    materialsStore, store: reviewStore,
  });
  check('T4 repeated replacement idempotent (no dup event/fact)', r4c.results[0].existingEvent === true && store.getAuditEvents(auditKey).length === auditBefore4 + 1 && factCount(businessId) === factsBefore4, 'events=' + store.getAuditEvents(auditKey).length);

  // ---- T6. foreign owner/brand/source drift rejected; generation validation intact ----
  // Foreign owner: digest belongs to ownerId; foreignOwner cannot resolve it.
  let t6a = null;
  await digest.confirmReviews({
    dataDir, ownerId: foreignOwner, businessId, digestId: digestRec.id,
    decisions: [{ candidateId: c1.id, decision: 'accept' }],
    materialsStore, store: reviewStore,
  }).catch((e) => { t6a = e; });
  check('T6 foreign owner rejected (DIGEST_NOT_FOUND)', t6a && t6a.code === 'DIGEST_NOT_FOUND', t6a ? t6a.code : 'no-throw');
  // Foreign brand: digest is under businessId; foreignBrand scope cannot resolve it.
  let t6b = null;
  await digest.confirmReviews({
    dataDir, ownerId, businessId: foreignBrand, digestId: digestRec.id,
    decisions: [{ candidateId: c1.id, decision: 'accept' }],
    materialsStore, store: reviewStore,
  }).catch((e) => { t6b = e; });
  check('T6 foreign brand rejected (DIGEST_NOT_FOUND)', t6b && t6b.code === 'DIGEST_NOT_FOUND', t6b ? t6b.code : 'no-throw');
  // Review-time SOURCE drift: generate a VALID digest (correct sha at generation),
  // then simulate drift ONLY via a labelled materials-store collaborator whose
  // getMaterial reports a DIFFERENT sha256 at review time. Generation remains valid.
  const driftStore = {
    getMaterial: async (opts) => {
      const real = await materialsStore.getMaterial(opts);
      if (!real) return null;
      // CLEARLY-LABELLED test-only collaborator: report a mutated sha at review time.
      const drifted = { ...real, sha256: 'drifteddeadbeefdeadbeefdeadbeefdeadbeef' };
      return drifted;
    },
  };
  let t6c = null;
  await digest.confirmReviews({
    dataDir, ownerId, businessId, digestId: digestRec.id,
    decisions: [{ candidateId: c1.id, decision: 'accept' }],
    materialsStore: driftStore, store: reviewStore,
  }).catch((e) => { t6c = e; });
  check('T6 review-time source drift rejected (SOURCE_DRIFT)', t6c && t6c.code === 'SOURCE_DRIFT', t6c ? t6c.code : 'no-throw');
  // Generation-time validation preserved: a createDigest whose candidate claims a
  // wrong sha MUST be rejected by generation (it never reaches persist).
  const badShaReply =
    'Summary: x\nCANDIDATES:\n' +
    '[{"fact":"bad_sha_fact","materialId":"' + m1.id + '","sha256":"deadbeefdeadbeefdeadbeefdeadbeef","ref":"L1","owner":null,"date":null}]';
  const badGen = await digest.createDigest({ dataDir, ownerId, businessId, materialIds: [m1.id], materialsStore, agentaus: stubProvider(badShaReply) });
  check('T6 generation-time wrong-sha rejected by createDigest', badGen.ok === false && badGen.code === 'UNSUPPORTED_REFERENCE', (badGen.code || '') + ' ' + (badGen.message || '').slice(0, 80));

  // ---- T3. canonical commit tmp-write / rename EIO failure -> NO unaudited fact ----
  // For EACH fault case we use an ordinary, normally-seeded real Store in its OWN tmp
  // directory (legal user/business created), record the ACTUAL store.file bytes/hash
  // and in-memory state, then inject EIO ONLY at that same Store's real
  // fs.writeFileSync(<store.file>.tmp) or fs.renameSync(<store.file>.tmp, store.file)
  // boundary via strict path-scoped hooks with a trigger counter, restoring the
  // hooks in finally. Write and rename are tested SEPARATELY (two sub-cases).
  // After failure we reopen a FRESH Store on EXACTLY that same directory and compare
  // disk bytes/hash + facts/audit against the pre-commit snapshot; previous records
  // unchanged; original generated digest bytes unchanged; store usable afterwards.
  // ---- T3a. tmp-write EIO (writeFileSync on <store.file>.tmp) ----
  const dirA = path.join(tmpRoot, 'eio-write');
  const storeA = new Store(dirA);
  const ownerA = storeA.createUser({ email: 'eio-owner@test.com', passwordHash: 'h', role: 'owner', name: 'EIO' });
  const bizA = storeA.createBusiness({ ownerId: ownerA.id, name: 'EIO Write' }).id;
  const dbFileA = storeA.file;
  const diskBeforeA = fs.readFileSync(dbFileA, 'utf8');
  const hashBeforeA = hashRaw(diskBeforeA);
  const memBeforeA = queueSnapshot(storeA);
  const auditKeyA = ownerA.id + '::' + bizA + '::eio-digest';
  let writeTriggers = 0;
  const origWrite = fs.writeFileSync;
  fs.writeFileSync = function (p) {
    if (typeof p === 'string' && p === dbFileA + '.tmp') { writeTriggers += 1; const e = new Error('EIO: injected tmp write failure'); e.code = 'EIO'; throw e; }
    return origWrite.apply(fs, arguments);
  };
  let t3aErr = null;
  try {
    storeA.commitReviews(bizA, {
      facts: [{ key: 'eio_fact', value: 'should never persist' }],
      auditKey: auditKeyA,
      events: [{ candidateId: 'c', decision: 'accept', fact: 'eio_fact', key: 'eio_fact', value: 'should never persist', replace: false, recordedAt: new Date().toISOString() }],
    });
  } catch (e) { t3aErr = e; }
  finally { fs.writeFileSync = origWrite; }
  check('T3a tmp-write EIO hook actually triggered', writeTriggers === 1, 'triggers=' + writeTriggers);
  check('T3a commit tmp-write failure throws EIO', !!t3aErr && t3aErr.code === 'EIO', t3aErr ? (t3aErr.code || '') + ':' + t3aErr.message : 'no-throw');
  check('T3a in-memory rollback: NO unaudited fact', storeA.fetchFact(bizA, 'eio_fact') === null && storeA.getAuditEvents(auditKeyA).length === 0, '');
  check('T3a previous records unchanged in memory', queueSnapshot(storeA) === memBeforeA, '');
  {
    const reopened = new Store(dirA); // SAME directory -> SAME db.json path
    const rawRe = fs.readFileSync(reopened.file, 'utf8');
    check('T3a disk bytes/hash unchanged after failed commit', rawRe === diskBeforeA && hashRaw(rawRe) === hashBeforeA && reopened.fetchFact(bizA, 'eio_fact') === null && reopened.getAuditEvents(auditKeyA).length === 0, '');
  }
  // Original generated digest bytes unaffected (separate store; digest dir intact).
  check('T3a original generated digest bytes unchanged', digestFileState(dataDir, ownerId, businessId, digestRec.id).hash === digestFileBefore.hash, '');
  // Store remains usable: a follow-up commit AFTER the failure + hook restore succeeds.
  const rA2 = storeA.commitReviews(bizA, {
    facts: [{ key: 'eio_after', value: 'ok' }],
    auditKey: auditKeyA,
    events: [{ candidateId: 'c2', decision: 'accept', fact: 'eio_after', key: 'eio_after', value: 'ok', replace: false, recordedAt: new Date().toISOString() }],
  });
  check('T3a store usable after failure (next commit succeeds)', rA2 && rA2.facts.some((f) => f.key === 'eio_after') && storeA.fetchFact(bizA, 'eio_after').value === 'ok', '');
  // ---- T3b. rename EIO (renameSync(<store.file>.tmp, <store.file>)) ----
  const dirB = path.join(tmpRoot, 'eio-rename');
  const storeB = new Store(dirB);
  const ownerB = storeB.createUser({ email: 'eio-owner-b@test.com', passwordHash: 'h', role: 'owner', name: 'EIO B' });
  const bizB = storeB.createBusiness({ ownerId: ownerB.id, name: 'EIO Rename' }).id;
  const dbFileB = storeB.file;
  const diskBeforeB = fs.readFileSync(dbFileB, 'utf8');
  const hashBeforeB = hashRaw(diskBeforeB);
  const memBeforeB = queueSnapshot(storeB);
  const auditKeyB = ownerB.id + '::' + bizB + '::eio-digest';
  let renameTriggers = 0;
  const origRename = fs.renameSync;
  fs.renameSync = function (src, dst) {
    if (typeof src === 'string' && typeof dst === 'string' && src === dbFileB + '.tmp' && dst === dbFileB) { renameTriggers += 1; const e = new Error('EIO: injected rename failure'); e.code = 'EIO'; throw e; }
    return origRename.apply(fs, arguments);
  };
  let t3bErr = null;
  try {
    storeB.commitReviews(bizB, {
      facts: [{ key: 'eio_factB', value: 'never' }],
      auditKey: auditKeyB,
      events: [{ candidateId: 'c', decision: 'accept', fact: 'eio_factB', key: 'eio_factB', value: 'never', replace: false, recordedAt: new Date().toISOString() }],
    });
  } catch (e) { t3bErr = e; }
  finally { fs.renameSync = origRename; }
  check('T3b rename EIO hook actually triggered', renameTriggers === 1, 'triggers=' + renameTriggers);
  check('T3b commit rename failure throws EIO', !!t3bErr && t3bErr.code === 'EIO', t3bErr ? (t3bErr.code || '') + ':' + t3bErr.message : 'no-throw');
  check('T3b in-memory rollback: NO unaudited fact', storeB.fetchFact(bizB, 'eio_factB') === null && storeB.getAuditEvents(auditKeyB).length === 0, '');
  check('T3b previous records unchanged in memory', queueSnapshot(storeB) === memBeforeB, '');
  {
    const reopenedB = new Store(dirB); // SAME directory -> SAME db.json path
    const rawReB = fs.readFileSync(reopenedB.file, 'utf8');
    check('T3b disk bytes/hash unchanged after failed rename', rawReB === diskBeforeB && hashRaw(rawReB) === hashBeforeB && reopenedB.fetchFact(bizB, 'eio_factB') === null && reopenedB.getAuditEvents(auditKeyB).length === 0, '');
  }
  check('T3b original generated digest bytes unchanged', digestFileState(dataDir, ownerId, businessId, digestRec.id).hash === digestFileBefore.hash, '');
  const rB2 = storeB.commitReviews(bizB, {
    facts: [{ key: 'eio_afterB', value: 'ok' }],
    auditKey: auditKeyB,
    events: [{ candidateId: 'c2', decision: 'accept', fact: 'eio_afterB', key: 'eio_afterB', value: 'ok', replace: false, recordedAt: new Date().toISOString() }],
  });
  check('T3b store usable after failure (next commit succeeds)', rB2 && rB2.facts.some((f) => f.key === 'eio_afterB') && storeB.fetchFact(bizB, 'eio_afterB').value === 'ok', '');

  console.log('\nRESULTS: PASS=' + pass + ' FAIL=' + fail);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(path.join(tmpRoot, 'broken'), { recursive: true, force: true }); } catch (e) {}
  process.exit(fail === 0 ? 0 : 1);
})().then(
  () => {},
  (e) => { console.error('M03 review correctness FAILED/CRASH:', e); try { fs.rmSync(process.env.NEXORA_DATA_DIR || '', { recursive: true, force: true }); } catch (x) {} process.exit(1); }
);
process.on('unhandledRejection', (e) => { console.error('M03 review correctness UNHANDLED:', e); process.exit(1); });

'use strict';
// M-03 version + export regression test (backend, module-only, isolated, no AI).
//
// Scope: pure lib/materials-store.js contracts — paste naming, revisions/version
// lineage, source history traversal, original/parsed exports, and digest export.
// No app/server import, no HTTP/TCP/liveAPI, no provider network, no real AI,
// no subprocess kill/restart. Provider env vars are removed BEFORE module import.
//
// Isolation: UNIQUE fs.mkdtemp root + explicit dataDir inside it. Assert every
// material path stays inside tmpRoot — never the authority data dir nor
// workspace/data. Cleanup only the unique tmp root in finally.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-verexp-root-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });

delete process.env.AGENTAUS_BASE_URL;
delete process.env.AGENTAUS_API_KEY;

const ms = require('../lib/materials-store');

const authoritative = '/home/agentau/.local/share/nexora-agentau/data';
const workspaceData = path.join(__dirname, '..', 'data');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; console.log('FAIL: ' + name + (detail ? ' => ' + detail : '')); }
}

function shaOf(buf) {
  return crypto.createHash('sha256').update(Buffer.from(buf)).digest('hex');
}
function readMeta(dataDir, ownerId, businessId, materialId) {
  const p = path.join(dataDir, 'materials', ownerId, businessId, materialId, 'data.json');
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}
function readSource(dataDir, ownerId, businessId, materialId) {
  const meta = readMeta(dataDir, ownerId, businessId, materialId);
  return fs.readFileSync(path.join(dataDir, 'materials', ownerId, businessId, materialId, meta.storedName));
}
// Snapshot every owned material's IDENTITY key + EXACT RAW data.json file SHA +
// EXACT RAW source file SHA for an owner/brand. Byte-exact at the file level (not
// picked fields): the full serialized record (all metadata, text, refs, version
// fields, timestamps) and the full source file are compared via their SHA-256.
// dateKey is included from the parsed record so a metadata rewrite that only
// bumps createdAt is still caught.
function snapshotOwner(dataDir, ownerId, businessId) {
  const dir = path.join(dataDir, 'materials', ownerId, businessId);
  const entries = [];
  try { entries.push(...fs.readdirSync(dir, { withFileTypes: true })); } catch (e) {}
  const out = {};
  for (const ent of entries) {
    if (!ent.isDirectory() || !/^[A-Za-z0-9_.-]+$/.test(ent.name) || ent.name.includes('..')) continue;
    const metaPath = path.join(dir, ent.name, 'data.json');
    let raw = null;
    try { raw = fs.readFileSync(metaPath); } catch (e) {}
    if (raw === null) continue;
    let rec = null;
    try { rec = JSON.parse(raw); } catch (e) {}
    if (!rec || rec.ownerId !== ownerId || rec.businessId !== businessId) continue;
    // EXACT raw bytes SHA of the actual saved data.json file on disk.
    const metaSha = shaOf(raw);
    const srcPath = path.join(dir, ent.name, rec.storedName || 'original');
    let src = null;
    let srcSha = null;
    try { src = fs.readFileSync(srcPath); } catch (e) {}
    if (src !== null) srcSha = shaOf(src);
    // dateKey is the saved createdAt (meaningful persisted metadata, not ignored).
    out[rec.id] = {
      metaSha,
      srcSha,
      dateKey: rec.createdAt || null,
    };
  }
  return out;
}
function sameSnapshot(a, b) {
  const ka = Object.keys(a).sort(), kb = Object.keys(b).sort();
  // Same set of material ids (no added/removed/unreused material).
  if (ka.length !== kb.length || !ka.every((k, i) => k === kb[i])) return false;
  for (const k of ka) {
    // EXACT raw data.json SHA and EXACT raw source SHA must both be unchanged,
    // and the saved createdAt (dateKey) must be unchanged too.
    if (a[k].metaSha !== b[k].metaSha) return false;
    if (a[k].srcSha !== b[k].srcSha) return false;
    if (a[k].dateKey !== b[k].dateKey) return false;
  }
  return true;
}

async function main() {
  const ownerId = 'op';
  const brandId = 'biz';
  const foreignOwner = 'other';
  const foreignBrand = 'otherbiz';

  // =====================================================================
  // CASE 1 — paste: requested English name preserved; empty/oversize reject
  // without material addition or changing prior bytes/metadata.
  // =====================================================================
  const cedarName = 'Cedar source notes.txt';
  const cedarText = 'Cedar Grove opening hours are Tuesday to Saturday, 08:00-16:00.\nLocated in North Sydney.\nFollow-up review requested by owner.';
  const pasted = await ms.savePastedMaterial({ dataDir, ownerId, businessId: brandId, name: cedarName, text: cedarText });
  check('C1 paste record returned with real id', pasted && typeof pasted.id === 'string' && pasted.id.length > 0, JSON.stringify(pasted).slice(0, 120));
  check('C1 pasted filename preserves requested name "Cedar source notes.txt"', pasted.filename === cedarName, 'filename=' + pasted.filename);
  check('C1 pasted stored source file uses .txt extension', pasted.storedName === 'original.txt', 'storedName=' + pasted.storedName);
  const pastedBytes = Buffer.from(cedarText, 'utf8');
  check('C1 exact non-empty UTF-8 bytes stored', readSource(dataDir, ownerId, brandId, pasted.id).equals(pastedBytes), 'bytes mismatch');
  check('C1 saved sha256 equals real bytes SHA', pasted.sha256 === shaOf(pastedBytes), pasted.sha256);
  check('C1 SHA readback from data.json matches', readMeta(dataDir, ownerId, brandId, pasted.id).sha256 === pasted.sha256, 'readback mismatch');
  const pastedMeta = readMeta(dataDir, ownerId, brandId, pasted.id);
  const cedarRefs = pastedMeta.refs || [];
  check('C1 real line refs produced (one per non-empty line, 1..N)', cedarRefs.length === cedarText.split('\n').length && cedarRefs.every((r, i) => r.line === i + 1), 'refs=' + cedarRefs.length);

  // Empty paste must be rejected with NO new material and NO change to prior bytes.
  const snapBeforeEmpty = snapshotOwner(dataDir, ownerId, brandId);
  let emptyErr = null;
  try {
    await ms.savePastedMaterial({ dataDir, ownerId, businessId: brandId, name: 'empty.txt', text: '   \n  ' });
  } catch (e) { emptyErr = e; }
  check('C1 empty paste throws', emptyErr !== null, emptyErr ? emptyErr.code : 'no throw');
  check('C1 empty paste is MATERIAL_EMPTY', emptyErr && emptyErr.code === 'MATERIAL_EMPTY', emptyErr && emptyErr.code);
  check('C1 empty paste adds NO material', sameSnapshot(snapshotOwner(dataDir, ownerId, brandId), snapBeforeEmpty), 'materials changed');

  // Oversize paste must be rejected with NO new material and NO change to prior bytes.
  const oversized = 'A'.repeat(ms_maxBytes() + 5);
  function ms_maxBytes() {
    const m = require('../lib/materials');
    return m.MAX_BYTES;
  }
  const snapBeforeOversize = snapshotOwner(dataDir, ownerId, brandId);
  let oversizeErr = null;
  try {
    await ms.savePastedMaterial({ dataDir, ownerId, businessId: brandId, name: 'big.txt', text: oversized });
  } catch (e) { oversizeErr = e; }
  check('C1 oversize paste throws MATERIAL_TOO_LARGE', oversizeErr && oversizeErr.code === 'MATERIAL_TOO_LARGE', oversizeErr && oversizeErr.code);
  check('C1 oversize paste adds NO material + prior bytes unchanged', sameSnapshot(snapshotOwner(dataDir, ownerId, brandId), snapBeforeOversize), 'materials changed');

  // =====================================================================
  // CASE 2 — revisions: new materialID + contentSHA; original untouched;
  // concurrent siblings get unique monotonic versions; deleted lineage counter
  // fails closed (never resets/duplicates). Legacy record byte-identical.
  // =====================================================================
  const cedarId = pasted.id;
  const origSnap = snapshotOwner(dataDir, ownerId, brandId);
  let firstRev = null;
  try {
    const r1 = await ms.createRevision({ dataDir, ownerId, businessId: brandId, parentId: cedarId, filename: 'Cedar v2.txt', text: cedarText + '\nUpdated 2026-11-20.', label: 'TXT', mode: null });
    firstRev = r1.material ? r1.material : null;
  } catch (e2) { firstRev = null; check('C2 first createRevision threw', false, e2.code || String(e2)); }
  check('C2 first revision returns ok envelope with material', firstRev && firstRev.id && firstRev.ok !== false, JSON.stringify(firstRev).slice(0, 120));
  check('C2 first revision gets NEW materialID (never reuses parent)', firstRev.id !== cedarId, 'id=' + (firstRev && firstRev.id) + ' parent=' + cedarId);
  const revText = cedarText + '\nUpdated 2026-11-20.';
  const revBytes = Buffer.from(revText, 'utf8');
  check('C2 first revision contentSHA equals real bytes SHA', firstRev.sha256 === shaOf(revBytes), firstRev.sha256);
  check('C2 first revision stored source bytes match revision text', readSource(dataDir, ownerId, brandId, firstRev.id).equals(revBytes), 'revision bytes mismatch');
  check('C2 first revision carries version 2 (legacy root is honest unversioned)', firstRev.version === 2, 'version=' + firstRev.version);
  check('C2 first revision rootId === parent id', firstRev.rootId === cedarId, 'rootId=' + firstRev.rootId);
  // Original material's metadata + source bytes unchanged after first revision.
  check('C2 original record byte-identical (metadata + source) after first revision',
    sameSnapshot(snapshotOwner(dataDir, ownerId, brandId).hasOwnProperty(cedarId) ? Object.fromEntries(Object.entries(snapshotOwner(dataDir, ownerId, brandId)).filter(([k]) => k === cedarId)) : {}, Object.fromEntries(Object.entries(origSnap).filter(([k]) => k === cedarId))),
    'original material changed');

  // Concurrent siblings from the same parent: unique monotonic lineage versions.
  const parent2 = firstRev;
  const snapBeforeSiblings = snapshotOwner(dataDir, ownerId, brandId);
  const siblingTexts = [
    revText + '\nSibling A note.',
    revText + '\nSibling B note.',
    revText + '\nSibling C note.',
  ];
  const siblings = await Promise.all(siblingTexts.map((t) =>
    ms.createRevision({ dataDir, ownerId, businessId: brandId, parentId: parent2.id, filename: 'Cedar sib.txt', text: t, label: 'TXT', mode: null })
      .catch((e) => ({ ok: false, code: e.code || String(e) }))
  ));
  const okSiblings = siblings.filter((s) => s.ok === true && s.material);
  const versions = okSiblings.map((s) => s.material.version).sort((a, b) => a - b);
  const ids = okSiblings.map((s) => s.material.id);
  check('C2 concurrent siblings all succeeded', okSiblings.length === siblingTexts.length, 'ok=' + okSiblings.length + '/3');
  check('C2 sibling versions unique (no duplicate version)', versions.length === new Set(versions).size, 'versions=' + versions.join(','));
  check('C2 sibling versions are strictly increasing (monotonic), starting above parent', versions.length === 0 || (versions.every((v, i) => i === 0 || v > versions[i - 1]) && versions[0] > parent2.version), 'versions=' + versions.join(','));
  check('C2 sibling materialIDs all unique', ids.length === new Set(ids).size, 'ids=' + ids.join(','));
  // Original + first revision still byte-identical after sibling creation.
  check('C2 original + first revision metadata/source unchanged after siblings',
    sameSnapshot(
      Object.fromEntries(Object.entries(snapshotOwner(dataDir, ownerId, brandId)).filter(([k]) => k === cedarId || k === parent2.id)),
      Object.fromEntries(Object.entries(snapBeforeSiblings).filter(([k]) => k === cedarId || k === parent2.id))
    ), 'prior materials changed');

  // Delete the lineage counter in the UNIQUE tmp root ONLY, then require
  // fail-closed: a NEW revision must FAIL (LINEAGE_COUNTER handled by corruption
  // absence is NOT reset to a guess — but absent counter after one exists means
  // first-use semantics would restart; we DELETED it ourselves, so source reads it
  // as brand-new and seeds version 2 again => that is a silent duplicate risk).
  // The spec requires the NEW revision to fail closed rather than duplicate.
  const lineageSeq = path.join(dataDir, 'materials', ownerId, brandId, cedarId, '_lineage_seq.json');
  fs.writeFileSync(lineageSeq, 'not-json');
  let corruptErr = null;
  const snapBeforeCorrupt = snapshotOwner(dataDir, ownerId, brandId);
  try {
    await ms.createRevision({ dataDir, ownerId, businessId: brandId, parentId: parent2.id, filename: 'Cedar bad.txt', text: revText + '\nBad sibling.', label: 'TXT', mode: null });
  } catch (e) { corruptErr = e; }
  check('C2 corrupt lineage counter fails closed (LINEAGE_COUNTER_CORRUPT)', corruptErr && corruptErr.code === 'LINEAGE_COUNTER_CORRUPT', corruptErr && corruptErr.code);
  check('C2 corrupt lineage counter adds NO material / no prior bytes changed', sameSnapshot(snapshotOwner(dataDir, ownerId, brandId), snapBeforeCorrupt), 'materials changed');
  fs.unlinkSync(lineageSeq);
  // AFTER the lineage counter is deleted, a revision whose ancestors already have
  // descendants MUST fail closed (never silently reseed a duplicate version) AND
  // MUST NOT add a new material or change any prior saved raw bytes. Snapshot the
  // ACTUAL saved material-ID set + exact raw data.json SHA + source SHA before the
  // attempt, then compare AFTER. A correct fail-closed implementation must throw a
  // coded error (LINEAGE_COUNTER_CORRUPT or explicit no-reseed) and leave every
  // existing material byte-identical. Deletion is confined to this unique tmp root.
  const snapBeforeDeleted = snapshotOwner(dataDir, ownerId, brandId);
  let deletedErr = null;
  try {
    await ms.createRevision({ dataDir, ownerId, businessId: brandId, parentId: parent2.id, filename: 'Cedar bad2.txt', text: revText + '\nBad sibling 2.', label: 'TXT', mode: null });
  } catch (e) { deletedErr = e; }
  check('C2 deleted lineage counter FAILS CLOSED (coded reject, never reseeds/duplicates)',
    deletedErr !== null && deletedErr.code === 'LINEAGE_COUNTER_CORRUPT',
    deletedErr ? ('deletedErr.code=' + deletedErr.code) : 'no throw — counter silently reseeded');
  const snapAfterDeleted = snapshotOwner(dataDir, ownerId, brandId);
  const beforeIds = Object.keys(snapBeforeDeleted).sort();
  const afterIds = Object.keys(snapAfterDeleted).sort();
  check('C2 deleted-counter attempt adds NO material ID',
    beforeIds.length === afterIds.length && beforeIds.every((k, i) => k === afterIds[i]),
    'before=' + beforeIds.join(',') + ' after=' + afterIds.join(','));
  check('C2 deleted-counter attempt changes NO prior saved raw bytes (data.json + source SHA unchanged)',
    sameSnapshot(snapAfterDeleted, snapBeforeDeleted),
    'raw data.json/source bytes changed after deleted-counter attempt');

  // =====================================================================
  // CASE 3 — history: query from originalroot AND createdchild both return the
  // FULL lineage IDs including descendants. Owner/brand isolation. Legacy
  // unversioned record byte-identical, not rewritten to version1.
  // =====================================================================
  const lineageIds = [cedarId, parent2.id, ...ids];
  const histRoot = await ms.getSourceHistory({ dataDir, ownerId, businessId: brandId, materialId: cedarId });
  const histChild = await ms.getSourceHistory({ dataDir, ownerId, businessId: brandId, materialId: ids[0] });
  check('C3 history from ORIGINAL root returns ok', histRoot.ok === true, JSON.stringify(histRoot).slice(0, 120));
  check('C3 history from CHILD returns ok', histChild.ok === true, JSON.stringify(histChild).slice(0, 120));
  const rootIds = (histRoot.history || []).map((h) => h.id);
  const childIds = (histChild.history || []).map((h) => h.id);
  const uniqueRootIds = [...new Set(rootIds)];
  check('C3 root history contains ALL lineage IDs (' + lineageIds.length + ')', lineageIds.every((id) => rootIds.includes(id)), 'rootIds=' + rootIds.join(','));
  check('C3 root history has no duplicate ids', uniqueRootIds.length === rootIds.length, 'rootIds=' + rootIds.join(','));
  check('C3 child history contains the SAME full lineage set as root', lineageIds.every((id) => childIds.includes(id)), 'childIds=' + childIds.join(','));
  check('C3 child history ids equal root history ids (same lineage)', childIds.join(',') === rootIds.join(','), 'child=' + childIds.join(',') + ' root=' + rootIds.join(','));
  // Oldest-first ordering: the legacy ROOT (no version) must be FIRST, then the
  // created child (first revision, version 2), then siblings ordered by their
  // ACTUAL unique monotonic persisted version (ascending). Expected exact id order:
  // [cedarId, parent2.id, ...siblings ordered by version asc]. This is the REAL
  // contract — never a tautology against the same array.
  const histById = {};
  for (const h of (histRoot.history || [])) histById[h.id] = h;
  check('C3 history oldest-first: legacy root first, then child, then siblings by ascending version',
    rootIds.length === lineageIds.length &&
    rootIds[0] === cedarId &&
    rootIds[1] === parent2.id &&
    rootIds.slice(2).length === ids.length &&
    rootIds.slice(2).every((id) => ids.includes(id)) &&
    rootIds.slice(2).every((id, i) => i === 0 || histById[rootIds[1 + i]].version > histById[rootIds[1 + i - 1]].version),
    'order=' + rootIds.join(',') + ' versions=' + rootIds.map((id) => 'id=' + id + ':v' + (histById[id] ? histById[id].version : '?')).join(' '));
  check('C3 every descendant has a unique monotonic persisted version (strictly increasing, above legacy root)',
    rootIds.slice(1).map((id) => histById[id].version).every((v, i, arr) => i === 0 || v > arr[i - 1]) &&
    new Set(rootIds.slice(1).map((id) => histById[id].version)).size === rootIds.slice(1).length,
    'versions=' + rootIds.slice(1).map((id) => histById[id].version).join(','));
  check('C3 legacy root has NO version (honest, not invented version 1)', histById[cedarId] && histById[cedarId].version === null, 'root version=' + (histById[cedarId] && histById[cedarId].version));

  // Legacy unversioned record (the original root) must be byte-identical and NOT
  // rewritten to version1 by any history call.
  const snapBeforeHist = snapshotOwner(dataDir, ownerId, brandId);
  await ms.getSourceHistory({ dataDir, ownerId, businessId: brandId, materialId: cedarId });
  await ms.getSourceHistory({ dataDir, ownerId, businessId: brandId, materialId: ids[0] });
  check('C3 history is read-only: legacy root still has NO version field', readMeta(dataDir, ownerId, brandId, cedarId).version === undefined, 'legacy version=' + readMeta(dataDir, ownerId, brandId, cedarId).version);
  check('C3 history calls did NOT rewrite any record or source bytes', sameSnapshot(snapshotOwner(dataDir, ownerId, brandId), snapBeforeHist), 'records changed by history');

  // A brand-new legacy material in a DIFFERENT owner/brand must NOT appear in our
  // lineage, and its existence must not leak into our history.
  await ms.savePastedMaterial({ dataDir, ownerId: foreignOwner, businessId: foreignBrand, name: 'Foreign notes.txt', text: 'Foreign content that must stay isolated.' });
  const histIsolated = await ms.getSourceHistory({ dataDir, ownerId, businessId: brandId, materialId: cedarId });
  const isoIds = (histIsolated.history || []).map((h) => h.id);
  check('C3 history excludes foreign owner/brand materials', isoIds.length === lineageIds.length && lineageIds.every((id) => isoIds.includes(id)), 'isoIds=' + isoIds.join(','));
  const histForeign = await ms.getSourceHistory({ dataDir, ownerId: foreignOwner, businessId: foreignBrand, materialId: cedarId });
  check('C3 foreign owner/brand cannot read our lineage (NOT_FOUND)', histForeign.ok === false && histForeign.code === 'NOT_FOUND', JSON.stringify(histForeign).slice(0, 120));

  // =====================================================================
  // CASE 4 — export original/parsed text; foreign/unknown NOT_FOUND; unsafe/
  // missing SHA/traversal/tampering fail. Only temp copies modified.
  // =====================================================================
  const origBytes = readSource(dataDir, ownerId, brandId, cedarId);
  const expOrig = await ms.exportOriginal({ dataDir, ownerId, businessId: brandId, materialId: cedarId });
  check('C4 exportOriginal ok for original root', expOrig.ok === true, JSON.stringify(expOrig).slice(0, 120));
  check('C4 exportOriginal bytes equal actual source bytes', expOrig.bytes && Buffer.from(expOrig.bytes).equals(origBytes), 'bytes mismatch');
  check('C4 exportOriginal sha256 equals real SHA', shaOf(Buffer.from(expOrig.bytes)) === cedarMeta(cedarId).sha256, 'sha mismatch');
  check('C4 exportOriginal filename preserved', expOrig.filename === cedarName, 'filename=' + expOrig.filename);
  check('C4 exportOriginal storedName is original.txt', expOrig.storedName === 'original.txt', 'storedName=' + expOrig.storedName);
  function cedarMeta(id) { return readMeta(dataDir, ownerId, brandId, id); }

  // Parsed text export.
  const expText = await ms.exportParsedText({ dataDir, ownerId, businessId: brandId, materialId: cedarId });
  check('C4 exportParsedText ok', expText.ok === true, JSON.stringify(expText).slice(0, 120));
  check('C4 exportParsedText text equals exact parsed text', expText.text === cedarText, 'text mismatch');
  check('C4 exportParsedText refs match saved real refs', Array.isArray(expText.refs) && expText.refs.length === pastedMeta.refs.length && expText.refs.every((r, i) => r.line === pastedMeta.refs[i].line && r.text === pastedMeta.refs[i].text), 'refs mismatch');
  check('C4 exportParsedText sha256 equals real stored SHA', expText.sha256 === pasted.sha256, expText.sha256);
  check('C4 exportParsedText filename preserved', expText.filename === cedarName, 'filename=' + expText.filename);

  // Unknown material + foreign owner/brand => NOT_FOUND without leakage.
  const expUnknown = await ms.exportOriginal({ dataDir, ownerId, businessId: brandId, materialId: 'op.biz.999999' });
  check('C4 unknown material original export NOT_FOUND', expUnknown.ok === false && expUnknown.code === 'NOT_FOUND', JSON.stringify(expUnknown).slice(0, 80));
  const expForeign = await ms.exportOriginal({ dataDir, ownerId: foreignOwner, businessId: foreignBrand, materialId: foreignMaterialId('op', brandId, cedarId) });
  function foreignMaterialId(o, b, id) { return id; }
  check('C4 foreign owner/brand original export NOT_FOUND (no leakage)', expForeign.ok === false && expForeign.code === 'NOT_FOUND', JSON.stringify(expForeign).slice(0, 80));

  // Negative cases on TEMP record copies only (never modify the live record).
  // 4a. Missing/bad stored SHA.
  const negRoot = path.join(tmpRoot, 'neg');
  fs.mkdirSync(negRoot, { recursive: true });
  const liveSrc = path.join(dataDir, 'materials', ownerId, brandId, cedarId);
  const negDir = path.join(negRoot, 'materials', ownerId, brandId, cedarId);
  fs.mkdirSync(negDir, { recursive: true });
  const liveMeta = cedarMeta(cedarId);
  const liveStoredName = liveMeta.storedName || 'original';
  fs.copyFileSync(path.join(liveSrc, liveStoredName), path.join(negDir, liveStoredName));
  const negMetaBad = { ...liveMeta, sha256: 'zz-bad' };
  fs.writeFileSync(path.join(negDir, 'data.json'), JSON.stringify(negMetaBad, null, 2), 'utf8');
  const expBadSha = await ms.exportOriginal({ dataDir: negRoot, ownerId, businessId: brandId, materialId: cedarId });
  check('C4a missing/bad stored SHA fails (SOURCE_UNSTABLE, never skip validation)', expBadSha.ok === false && expBadSha.code === 'SOURCE_UNSTABLE', JSON.stringify(expBadSha).slice(0, 80));

  // 4b. Unsafe traversal basename. The copy folder is cedarId+'b', so its OWN
  // data.json.id must be the actual folder id (cedarId+'b'), keeping the valid
  // live owner/brand — the copy must not retain the ORIGINAL material's id, else
  // the traversal test would exercise an inconsistent identity.
  const negDir2 = path.join(negRoot, 'materials', ownerId, brandId, cedarId + 'b');
  fs.mkdirSync(negDir2, { recursive: true });
  fs.copyFileSync(path.join(liveSrc, liveStoredName), path.join(negDir2, liveStoredName));
  const negMetaTraversal = { ...liveMeta, id: cedarId + 'b', ownerId, businessId: brandId, sha256: shaOf(origBytes), storedName: '../escape.txt' };
  fs.writeFileSync(path.join(negDir2, 'data.json'), JSON.stringify(negMetaTraversal, null, 2), 'utf8');
  const expTraversal = await ms.exportOriginal({ dataDir: negRoot, ownerId, businessId: brandId, materialId: cedarId + 'b' });
  check('C4b unsafe traversal storedName fails (SOURCE_UNSTABLE, never skip validation)', expTraversal.ok === false && expTraversal.code === 'SOURCE_UNSTABLE', JSON.stringify(expTraversal).slice(0, 80));

  // 4c. Tampered original bytes (copy modified AFTER save). The copy folder is
  // cedarId+'c', so its OWN data.json.id must be the actual folder id (cedarId+'c').
  const negDir3 = path.join(negRoot, 'materials', ownerId, brandId, cedarId + 'c');
  fs.mkdirSync(negDir3, { recursive: true });
  fs.copyFileSync(path.join(liveSrc, liveStoredName), path.join(negDir3, liveStoredName));
  fs.writeFileSync(path.join(negDir3, 'data.json'), JSON.stringify({ ...liveMeta, id: cedarId + 'c', ownerId, businessId: brandId }, null, 2), 'utf8');
  fs.writeFileSync(path.join(negDir3, liveStoredName), Buffer.from('tampered bytes ' + origBytes.toString('utf8')), 'utf8');
  const expTamper = await ms.exportOriginal({ dataDir: negRoot, ownerId, businessId: brandId, materialId: cedarId + 'c' });
  check('C4c tampered original bytes fail integrity (SOURCE_UNSTABLE)', expTamper.ok === false && expTamper.code === 'SOURCE_UNSTABLE', JSON.stringify(expTamper).slice(0, 80));

  // Verify the LIVE record was never modified by any of the negative paths.
  check('C4 negative cases modified ONLY temp copies (live metadata + source untouched)',
    shaOf(readSource(dataDir, ownerId, brandId, cedarId)) === pasted.sha256 && readMeta(dataDir, ownerId, brandId, cedarId).sha256 === pasted.sha256,
    'live record changed');

  // =====================================================================
  // CASE 5 — digest export for all 3 modes preserving ACTUAL saved immutable keys.
  // ===============================================================================
  // The producer SAVED-record contract: Summary candidates carry 'fact',
  // actionItems carry 'action', questions carry 'question'. The exporter must
  // preserve these exact immutable keys with their real values plus the exact
  // quote/full source SHA/materialID/ref. Questions have NO owner/dueDate contract,
  // so explicit-null checks run on an ownerless ACTION and ownerless candidate
  // (never on nonexistent question fields). The coherent English producer text is
  // saved as a REAL material INSIDE digestDataDir through the module so id/sha256/
  // refs are derived from the actual saved source, and the digest records are
  // explicitly LABELLED synthetic immutable fixtures in the actual storage format.
  const digestOwner = ownerId;
  const digestBrand = brandId;
  const digestDataDir = path.join(tmpRoot, 'digdata');
  fs.mkdirSync(digestDataDir, { recursive: true });
  // Real material saved via the module (NOT a claimed real producer run): the
  // actual source lines must DIRECTLY support every fact/action/question quote and
  // the stated owner Casey + date 2026-12-05 carried by the action.
  const producerText =
    'Cedar Grove is open Tuesday to Saturday, 08:00-16:00.\n' +
    'Casey, please finalise the supplier contract by 2026-12-05.\n' +
    'Who is responsible for the biosecurity risk assessment? It has not been assigned.';
  const prodSave = await ms.savePastedMaterial({
    dataDir: digestDataDir, ownerId: digestOwner, businessId: digestBrand,
    name: 'Cedar Grove supplier notes.txt', text: producerText,
  });
  check('C5 producer source saved as a REAL material inside digestDataDir with true SHA',
    prodSave && prodSave.id && prodSave.sha256 === shaOf(Buffer.from(producerText, 'utf8')),
    prodSave ? ('id=' + prodSave.id) : 'save failed');
  const dMatId = prodSave.id;
  const dMatMeta = readMeta(digestDataDir, digestOwner, digestBrand, dMatId);
  const dMatSha = dMatMeta.sha256;
  const dMatRefs = dMatMeta.refs || [];
  const refL1 = dMatRefs.find((r) => r.line === 1);
  const refL2 = dMatRefs.find((r) => r.line === 2);
  const refL3 = dMatRefs.find((r) => r.line === 3);
  check('C5 producer source refs L1/L2/L3 carry the exact source lines quoted below',
    refL1 && refL2 && refL3 &&
    refL1.text === 'Cedar Grove is open Tuesday to Saturday, 08:00-16:00.' &&
    refL2.text === 'Casey, please finalise the supplier contract by 2026-12-05.' &&
    refL3.text === 'Who is responsible for the biosecurity risk assessment? It has not been assigned.',
    'refs=' + JSON.stringify(dMatRefs));

  // Explicitly LABELLED synthetic immutable digest records serialized in the ACTUAL
  // storage format exportDigest reads (<digestDataDir>/digests/<owner>/<brand>/<id>/
  // data.json). NO real digest producer/model is invoked — purely a local test-only
  // collaborator writing explicit labelled fixtures with the REAL saved keys.
  const producerStore = {
    label: 'LOCAL TEST-ONLY synthetic digest fixtures (no provider/network/AI)',
    saveDigest: async (rec) => {
      const dir = path.join(digestDataDir, 'digests', digestOwner, digestBrand, rec.id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(rec, null, 2), 'utf8');
      return rec;
    },
  };
  const nowIso = new Date().toISOString();
  // d1 SUMMARY — ownerless candidate with EXPLICIT null owner/date.
  const d1 = {
    id: 'op.biz.dig1', ownerId: digestOwner, businessId: digestBrand, kind: 'digest',
    mode: 'summary', status: 'saved', materialIds: [dMatId],
    summary: 'Hours and operations source notes.',
    candidates: [{
      id: 'c1', key: 'fact', value: 'Open Tuesday-Saturday 08:00-16:00',
      fact: 'Cedar Grove is open Tuesday to Saturday, 08:00-16:00.',
      materialId: dMatId, sha256: dMatSha, ref: 'L1', quote: refL1.text,
      owner: null, date: null, status: 'draft',
    }],
    actionItems: [], questions: [],
    createdAt: nowIso, updatedAt: nowIso,
  };
  // d2 ACTIONS — the action carries the REAL stated owner Casey and date 2026-12-05,
  // saved under the immutable 'action' key (NOT 'text').
  const d2 = {
    id: 'op.biz.dig2', ownerId: digestOwner, businessId: digestBrand, kind: 'digest',
    mode: 'actions', status: 'saved', materialIds: [dMatId],
    summary: null, candidates: [],
    actionItems: [{
      id: 'a1', action: 'Finalise the supplier contract', materialId: dMatId,
      sha256: dMatSha, ref: 'L2', quote: refL2.text, owner: 'Casey', dueDate: '2026-12-05',
    }],
    questions: [],
    createdAt: nowIso, updatedAt: null,
  };
  // d3 QUESTIONS — saved under the immutable 'question' key. Questions have NO
  // owner/dueDate contract, so none are asserted on them here.
  const d3 = {
    id: 'op.biz.dig3', ownerId: digestOwner, businessId: digestBrand, kind: 'digest',
    mode: 'questions', status: 'saved', materialIds: [dMatId],
    summary: null, candidates: [], actionItems: [],
    questions: [{
      id: 'q1', question: 'Who is responsible for the biosecurity risk assessment?',
      materialId: dMatId, sha256: dMatSha, ref: 'L3', quote: refL3.text,
      note: 'Unresolved — no assignee recorded.',
    }],
    createdAt: nowIso, updatedAt: null,
  };
  // d4 ACTIONS — an OWNERLESS action with EXPLICIT null owner/dueDate (the explicit-
  // null contract is tested on ACTION/candidate, never on nonexistent question
  // fields).
  const d4 = {
    id: 'op.biz.dig4', ownerId: digestOwner, businessId: digestBrand, kind: 'digest',
    mode: 'actions', status: 'saved', materialIds: [dMatId],
    summary: null, candidates: [],
    actionItems: [{
      id: 'a2', action: 'Confirm opening hours printed on signage', materialId: dMatId,
      sha256: dMatSha, ref: 'L1', quote: refL1.text, owner: null, dueDate: null,
    }],
    questions: [],
    createdAt: nowIso, updatedAt: null,
  };
  for (const d of [d1, d2, d3, d4]) await producerStore.saveDigest(d);

  // Immutable digest-file hashes BEFORE exports: exact raw SHA of every saved digest
  // data.json PLUS the producer material's data.json and original source file.
  function digestDataFile(seg) {
    return path.join(digestDataDir, 'digests', digestOwner, digestBrand, seg, 'data.json');
  }
  const digestSegs = [d1.id, d2.id, d3.id, d4.id];
  const digestBefore = digestSegs.map((seg) => shaOf(fs.readFileSync(digestDataFile(seg))));
  const matBefore = [
    shaOf(fs.readFileSync(path.join(digestDataDir, 'materials', digestOwner, digestBrand, dMatId, 'data.json'))),
    shaOf(readSource(digestDataDir, digestOwner, digestBrand, dMatId)),
  ];

  // ---- export the SUMMARY digest (candidate.fact is the immutable saved key) ----
  const ex1 = await ms.exportDigest({ dataDir: digestDataDir, ownerId: digestOwner, businessId: digestBrand, digestId: d1.id, store: producerStore, materialsStore: ms });
  check('C5 summary digest export ok', ex1.ok === true, JSON.stringify(ex1).slice(0, 100));
  check('C5 summary mode preserved', ex1.json.mode === 'summary', ex1.json.mode);
  const c = (ex1.json.candidates || [])[0];
  check('C5 summary candidate preserves fact (immutable saved key, exact value)', c && c.fact === 'Cedar Grove is open Tuesday to Saturday, 08:00-16:00.', c && c.fact);
  check('C5 summary candidate preserves exact quote/full source SHA/materialId/ref', c && c.quote === refL1.text && c.sha256 === dMatSha && c.materialId === dMatId && c.ref === 'L1', 'candidate quote/sha/mid/ref mismatch');
  check('C5 ownerless candidate explicit nulls preserved (never invented owner/date)', c && c.owner === null && c.date === null, 'owner=' + (c && c.owner) + ' date=' + (c && c.date));

  // ---- export the ACTIONS digest (actionItems[].action is the immutable key) ----
  const ex2 = await ms.exportDigest({ dataDir: digestDataDir, ownerId: digestOwner, businessId: digestBrand, digestId: d2.id, store: producerStore, materialsStore: ms });
  check('C5 actions digest export ok', ex2.ok === true, JSON.stringify(ex2).slice(0, 100));
  check('C5 actions mode preserved', ex2.json.mode === 'actions', ex2.json.mode);
  const a0 = (ex2.json.actionItems || [])[0];
  check('C5 action item preserves action (immutable saved key, exact value)', a0 && a0.action === 'Finalise the supplier contract', a0 && ('action=' + a0.action + ' text=' + a0.text));
  check('C5 action item preserves owner Casey (real stated owner)', a0 && a0.owner === 'Casey', a0 && a0.owner);
  check('C5 action item preserves dueDate 2026-12-05 (real stated date)', a0 && a0.dueDate === '2026-12-05', a0 && a0.dueDate);
  check('C5 action item preserves exact quote/full source SHA/materialId/ref', a0 && a0.quote === refL2.text && a0.sha256 === dMatSha && a0.materialId === dMatId && a0.ref === 'L2', 'action quote/sha/mid/ref mismatch');

  // ---- export the OWNERLESS ACTION digest (explicit null owner/dueDate) ----
  const ex4 = await ms.exportDigest({ dataDir: digestDataDir, ownerId: digestOwner, businessId: digestBrand, digestId: d4.id, store: producerStore, materialsStore: ms });
  const a2 = (ex4.json.actionItems || [])[0];
  check('C5 ownerless action preserves action (immutable saved key, exact value)', a2 && a2.action === 'Confirm opening hours printed on signage', a2 && ('action=' + a2.action + ' text=' + a2.text));
  check('C5 ownerless action explicit nulls preserved (never invented owner/dueDate)', a2 && a2.owner === null && a2.dueDate === null, 'owner=' + (a2 && a2.owner) + ' due=' + (a2 && a2.dueDate));

  // ---- export the QUESTIONS digest (questions[].question is the immutable key) ----
  const ex3 = await ms.exportDigest({ dataDir: digestDataDir, ownerId: digestOwner, businessId: digestBrand, digestId: d3.id, store: producerStore, materialsStore: ms });
  check('C5 questions digest export ok', ex3.ok === true, JSON.stringify(ex3).slice(0, 100));
  check('C5 questions mode preserved', ex3.json.mode === 'questions', ex3.json.mode);
  const q0 = (ex3.json.questions || [])[0];
  check('C5 question preserves question (immutable saved key, exact value)', q0 && q0.question === 'Who is responsible for the biosecurity risk assessment?', q0 && ('question=' + q0.question + ' text=' + q0.text));
  check('C5 question preserves note', q0 && q0.note === 'Unresolved — no assignee recorded.', q0 && q0.note);
  check('C5 question preserves exact quote/full source SHA/materialId/ref', q0 && q0.quote === refL3.text && q0.sha256 === dMatSha && q0.materialId === dMatId && q0.ref === 'L3', 'question quote/sha/mid/ref mismatch');

  // Immutable digest-file hashes AFTER exports: nothing may have been rewritten.
  const digestAfter = digestSegs.map((seg) => shaOf(fs.readFileSync(digestDataFile(seg))));
  const matAfter = [
    shaOf(fs.readFileSync(path.join(digestDataDir, 'materials', digestOwner, digestBrand, dMatId, 'data.json'))),
    shaOf(readSource(digestDataDir, digestOwner, digestBrand, dMatId)),
  ];
  check('C5 export mutated NO saved digest files (immutable digest hashes BEFORE/AFTER)', JSON.stringify(digestAfter) === JSON.stringify(digestBefore), 'digest files changed by export');
  check('C5 export mutated NO producer material bytes (data.json + source hashes unchanged)', JSON.stringify(matAfter) === JSON.stringify(matBefore), 'material files changed by export');

  // Foreign owner/brand digest export must NOT be found (no cross-owner read).
  const exForeignDig = await ms.exportDigest({ dataDir: digestDataDir, ownerId: foreignOwner, businessId: foreignBrand, digestId: d1.id, store: producerStore, materialsStore: ms });
  check('C5 foreign owner/brand digest export NOT_FOUND', exForeignDig.ok === false && exForeignDig.code === 'NOT_FOUND', JSON.stringify(exForeignDig).slice(0, 80));

  // Unknown digest => NOT_FOUND.
  const exUnknownDig = await ms.exportDigest({ dataDir: digestDataDir, ownerId: digestOwner, businessId: digestBrand, digestId: 'op.biz.nope', store: producerStore, materialsStore: ms });
  check('C5 unknown digest NOT_FOUND', exUnknownDig.ok === false && exUnknownDig.code === 'NOT_FOUND', JSON.stringify(exUnknownDig).slice(0, 80));

  // =====================================================================
  // Final: confirm all data stayed inside tmpRoot.
  // =====================================================================
  const real = fs.realpathSync(dataDir);
  const realRoot = fs.realpathSync(tmpRoot);
  const digReal = fs.realpathSync(digestDataDir);
  check('FINAL dataDir inside unique tmp root (never authority/workspace data dir)',
    real.startsWith(realRoot) && !real.startsWith(authoritative) && !real.startsWith(realpathSafe(workspaceData)), real);
  check('FINAL digest data dir inside tmp root', digReal.startsWith(realRoot) && !digReal.startsWith(authoritative), digReal);
  function realpathSafe(p) {
    try { return fs.realpathSync(p); } catch (e) { return p; }
  }

  console.log('\nRESULTS: PASS=' + pass + ' FAIL=' + fail);
  return fail === 0;
}

main().then((ok) => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(path.join(tmpRoot, 'neg'), { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(path.join(tmpRoot, 'digdata'), { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  process.exit(ok ? 0 : 1);
}).catch((e) => {
  console.error('TEST_CRASH', e);
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (x) {}
  process.exit(1);
});

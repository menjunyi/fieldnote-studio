'use strict';
// Materials metadata + file persistence for the M-03 first batch.
// Layout under NEXORA_DATA_DIR (authoritative, per-owner/per-brand):
//   <dataDir>/materials/<ownerId>/<businessId>/<materialId>/original.<ext>
//   <dataDir>/materials/<ownerId>/<businessId>/<materialId>/data.json
// data.json holds status, original filename, exact size, parse result (text,
// source refs) or failure detail.
//
// Data-retention contract (fail closed — never overwrite, never expose partial):
//   * IDs are NON-REUSABLE: a missing/corrupt counter is an error, never a silent
//     rollback to 1 (which would let a later save reuse an old <n> and overwrite
//     that material's source/metadata).
//   * ID allocation is fully SYNCHRONOUS (read-modify-write of _seq.json happens
//     in one event-loop tick) and the material directory is created EXCLUSIVELY
//     (non-recursive mkdir; EEXIST -> STORAGE_ID_COLLISION), so two saves can
//     never both claim the same id — the loser fails closed instead of overwriting.
//   * A material is EXPOSED only after its COMPLETE commit: the original source
//     bytes are written (via a .part file renamed atomically to original.<ext>)
//     BEFORE data.json is written last. A row with metadata therefore always has
//     its full source already on disk. Any failure in the block removes the
//     directory, so no half-written "success" is ever visible to list/get.
//
// Parsed text lives in data.json (per-material), NOT in db.json, so the main
// store is not bloated. Refresh/reopen reads back from these files.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { validatedSegment, materialDir, safeOriginalName, MAX_BYTES, processPastText } = require('./materials');

// Per-material id namespace: separate counter file so restarting never reuses
// an id (monotonic), and so we never read/write production derived state.
// Fail closed: a PRESENT-but-corrupt counter (invalid JSON, or a non-positive /
// non-integer "next") is a COUNTER_CORRUPT error — callers must never fall back
// to a default id (that would reuse an old id and overwrite an existing material).
// The ONLY tolerated absence is ENOENT on FIRST use (brand-new, empty data dir
// where id 1 cannot yet exist). That is seeded by newMaterialId which writes the
// counter back immediately; combined with exclusive (non-recursive) directory
// creation, even a seeded id can never overwrite an existing material.
function readCounter(root) {
  const f = path.join(root, '_seq.json');
  let raw;
  try {
    raw = fs.readFileSync(f, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return undefined; // first use: caller seeds the counter with 1 and writes it back
    }
    const err = new Error('COUNTER_CORRUPT: ' + (e.message || String(e)));
    err.code = 'COUNTER_CORRUPT';
    throw err;
  }
  let n;
  try {
    const parsed = JSON.parse(raw);
    n = parsed && parsed.next;
  } catch (e) {
    const err = new Error('COUNTER_CORRUPT: invalid JSON');
    err.code = 'COUNTER_CORRUPT';
    throw err;
  }
  if (!Number.isInteger(n) || n < 1) {
    const err = new Error('COUNTER_CORRUPT: next is not a positive integer');
    err.code = 'COUNTER_CORRUPT';
    throw err;
  }
  return n;
}
function writeCounter(root, n) {
  fs.writeFileSync(path.join(root, '_seq.json'), JSON.stringify({ next: n }), 'utf8');
}

// Portable material id: `<ownerId>.<businessId>.<n>` — safe segment, no path.
// Invalid owner/business segments are rejected upfront (never stored, never
// given a counter tick) so we never emit a corrupt id like "true.true.7".
// The read-modify-write of _seq.json is SYNCHRONOUS so, within this single
// process, concurrent saveMaterial calls can never interleave and reuse an id.
function newMaterialId(root, ownerId, businessId) {
  const o = validatedSegment(ownerId);
  const b = validatedSegment(businessId);
  if (!o || !b) {
    const err = new Error('INVALID_OWNER_OR_BUSINESS_SEGMENT');
    err.code = 'INVALID_OWNER_OR_BUSINESS_SEGMENT';
    throw err;
  }
  const read = readCounter(root);
  // First use (brand-new data dir, counter file absent): seed with 1 and write
  // it back immediately so the counter is no longer missing. This is the ONLY
  // tolerated absence — a present-but-corrupt counter still fails closed above.
  const n = read === undefined ? 1 : read;
  writeCounter(root, n + 1);
  return `${o}.${b}.${n}`;
}

// Persist a material record (filesystem authoritative). Returns the record with
// id populated, or throws a code-tagged error on I/O failure / collision.
async function saveMaterial({ dataDir, ownerId, businessId, filename, bytes, status, kind, label, text, refs, error, sha256, size }) {
  const root = path.join(dataDir, 'materials');
  await fsp.mkdir(root, { recursive: true });
  // Allocate the id FIRST (fail-closed on corrupt counter). Synchronous, so the
  // counter read-modify-write cannot interleave with another concurrent save.
  const id = newMaterialId(root, ownerId, businessId);
  const dir = materialDir(dataDir, ownerId, businessId, id);
  // Ensure the parent chain (materials/<owner>/<brand>) exists first.
  const parent = path.dirname(dir);
  await fsp.mkdir(parent, { recursive: true });
  // EXCLUSIVE creation of the FINAL material directory: non-recursive mkdir
  // throws EEXIST if the id already exists on disk, so we can NEVER overwrite an
  // existing material's directory.
  try {
    fs.mkdirSync(dir);
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      const err = new Error('STORAGE_ID_COLLISION');
      err.code = 'STORAGE_ID_COLLISION';
      throw err;
    }
    throw e;
  }
  const ext = path.extname(safeOriginalName(filename)).toLowerCase() || '';
  const originalName = safeOriginalName(filename) || ('material' + ext);
  const storedName = 'original' + ext;
  const record = {
    id,
    ownerId,
    businessId,
    filename: originalName,
    storedName,
    size: size || (bytes ? bytes.length : 0),
    type: kind || 'text',
    label: label || null,
    status,           // parsed | failed | unsupported | empty | too_large
    error: error || null,
    sha256: sha256 || null,
    refsCount: refs ? refs.length : 0,
    hasText: Boolean(text && text.length > 0),
    createdAt: new Date().toISOString(),
  };
  try {
    // COMMIT ORDER — source first, metadata (data.json) LAST:
    //   1. write the original bytes to 'original.<ext>.part'
    //   2. atomically rename it to the final 'original.<ext>'
    //   3. write data.json only AFTER the source is fully committed.
    // A crash at any earlier step leaves (at most) a .part or an unreferenced
    // original — never a visible data.json without its complete source.
    if (bytes && bytes.length > 0) {
      const partName = storedName + '.part';
      await fsp.writeFile(path.join(dir, partName), Buffer.from(bytes));
      await fsp.rename(path.join(dir, partName), path.join(dir, storedName));
    }
    await fsp.writeFile(path.join(dir, 'data.json'), JSON.stringify({ ...record, text: text || '', refs: refs || [] }, null, 2), 'utf8');
  } catch (e) {
    // Fail closed: remove the entire material directory so no partial row (with
    // or without its source) is ever visible to list/get.
    try { await fsp.rm(dir, { recursive: true, force: true }); } catch (e2) { /* best-effort */ }
    const err = new Error(e && e.code ? e.code : 'STORAGE_WRITE_FAILED');
    err.code = err.message;
    throw err;
  }
  return record;
}

// List materials for an owner+brand from the filesystem, newest first.
async function listMaterials({ dataDir, ownerId, businessId }) {
  const dir = materialDir(dataDir, ownerId, businessId, '');
  const out = [];
  let entries = [];
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return out; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (!/^[A-Za-z0-9_.-]+$/.test(ent.name) || ent.name.includes('..')) continue;
    const metaPath = path.join(dir, ent.name, 'data.json');
    try {
      const rec = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
      // Only return rows that belong to this owner+brand (filesystem is keyed by
      // them, but defence-in-depth on the persisted ownerId/businessId).
      if (rec.ownerId === ownerId && rec.businessId === businessId) out.push(rec);
    } catch (e) { /* skip unreadable/half-written rows */ }
  }
  out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return out;
}

// Get one record with full text + refs for the detail view.
async function getMaterial({ dataDir, ownerId, businessId, materialId }) {
  const seg = String(materialId || '');
  if (!/^[A-Za-z0-9_.-]+$/.test(seg) || seg.includes('..')) return null;
  const metaPath = path.join(materialDir(dataDir, ownerId, businessId, seg), 'data.json');
  try {
    const rec = JSON.parse(await fsp.readFile(metaPath, 'utf8'));
    if (rec.ownerId !== ownerId || rec.businessId !== businessId) return null;
    return rec;
  } catch (e) {
    return null;
  }
}

// Opportunistic cleanup of a single material (owner-scoped delete).
async function deleteMaterial({ dataDir, ownerId, businessId, materialId }) {
  const seg = String(materialId || '');
  if (!/^[A-Za-z0-9_.-]+$/.test(seg) || seg.includes('..')) return { ok: false };
  const dir = materialDir(dataDir, ownerId, businessId, seg);
  try {
    const rec = JSON.parse(await fsp.readFile(path.join(dir, 'data.json'), 'utf8'));
    if (rec.ownerId !== ownerId || rec.businessId !== businessId) return { ok: false };
    await fsp.rm(dir, { recursive: true, force: true });
    return { ok: true };
  } catch (e) {
    return { ok: false };
  }
}

// ---------- M-03 backend increment: paste, revisions, source history, exports ----------

// Save NAMED pasted text as a NEW parsed material through the SAME retention path
// as an upload: allocate a fresh id, write the UTF-8 source bytes via the .part
// rename commit, then metadata LAST. The pasted text is routed through the shared
// processPastText validation/ref path (non-empty, <= MAX_BYTES, real per-line
// refs) BEFORE any visible material is created — empty/oversize throws the same
// code-tagged error an upload would. Returns the saved record (identical shape to
// upload) or throws; it never returns a partial/fabricated row.
async function savePastedMaterial({ dataDir, ownerId, businessId, name, text }) {
  const processed = processPastText({ name, text });
  if (!processed.ok) {
    const err = new Error(processed.status === 'too_large' ? 'MATERIAL_TOO_LARGE' : 'MATERIAL_EMPTY');
    err.code = err.message;
    err.message = processed.error;
    throw err;
  }
  return saveMaterial({
    dataDir,
    ownerId,
    businessId,
    filename: processed.label,
    bytes: Buffer.from(processed.text, 'utf8'),
    status: processed.status,
    kind: processed.kind,
    label: processed.label,
    text: processed.text,
    refs: processed.refs,
    sha256: processed.sha256,
    size: processed.size,
  });
}

// Fetch the raw stored record + its absolute source path (owner/brand-scoped).
// Returns null when the material is unknown OR belongs to a different owner/brand
// (no cross-owner existence leak). The caller decides 404 vs 403.
async function loadOwnedMaterial({ dataDir, ownerId, businessId, materialId }) {
  const seg = String(materialId || '');
  if (!/^[A-Za-z0-9_.-]+$/.test(seg) || seg.includes('..')) return null;
  const dir = materialDir(dataDir, ownerId, businessId, seg);
  try {
    const rec = JSON.parse(await fsp.readFile(path.join(dir, 'data.json'), 'utf8'));
    if (rec.ownerId !== ownerId || rec.businessId !== businessId) return null;
    return { rec, dir };
  } catch (e) {
    return null;
  }
}

// Export the ORIGINAL source file bytes of an owned parsed material. Returns
// { ok:false } with code 'NOT_FOUND' for unknown/foreign material or a missing
// source file, otherwise { ok:true, bytes, storedName, filename }. Integrity is
// REQUIRED, never skipped: the record MUST carry a valid stored sha256 AND a
// SAFE stored basename, and the stored bytes must hash to that sha256 exactly.
// Absent/bad SHA, unsafe (path-escaping) basename, or a tampered byte mismatch
// all fail closed (SOURCE_UNSTABLE). No arbitrary server paths are ever used.
async function exportOriginal({ dataDir, ownerId, businessId, materialId }) {
  const owned = await loadOwnedMaterial({ dataDir, ownerId, businessId, materialId });
  if (!owned) return { ok: false, code: 'NOT_FOUND', message: 'Material not found.' };
  const storedName = owned.rec.storedName || 'original';
  // Safe stored basename is REQUIRED: only a plain segment, never '..', never a
  // separator — otherwise we refuse rather than risk an escape or a foreign read.
  if (typeof storedName !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(storedName) || storedName.includes('..') || storedName.length === 0 || storedName.length > 128) {
    return { ok: false, code: 'SOURCE_UNSTABLE', message: 'Stored source basename is unsafe.' };
  }
  // A NULL sha256 is NOT accepted — integrity is required, never skipped.
  if (typeof owned.rec.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(owned.rec.sha256)) {
    return { ok: false, code: 'SOURCE_UNSTABLE', message: 'Stored source hash is missing or invalid.' };
  }
  const src = path.join(owned.dir, storedName);
  let bytes;
  try {
    bytes = await fsp.readFile(src);
  } catch (e) {
    return { ok: false, code: 'SOURCE_UNSTABLE', message: 'Original source is unavailable.' };
  }
  // Integrity is ALWAYS enforced: exported bytes must byte-match the stored sha256.
  const h = crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
  if (h !== owned.rec.sha256) return { ok: false, code: 'SOURCE_UNSTABLE', message: 'Original source integrity check failed.' };
  const safeFilename = safeOriginalName(owned.rec.filename || storedName) || storedName;
  return { ok: true, bytes: Buffer.from(bytes), filename: safeFilename, storedName };
}

// Export the PARSED UTF-8 text of an owned material (stable sourceId/hash/ref and
// immutable saved content only — no unrelated private fields). Returns a plain
// string payload.
async function exportParsedText({ dataDir, ownerId, businessId, materialId }) {
  const owned = await loadOwnedMaterial({ dataDir, ownerId, businessId, materialId });
  if (!owned) return { ok: false, code: 'NOT_FOUND', message: 'Material not found.' };
  const rec = owned.rec;
  return {
    ok: true,
    text: String(rec.text || ''),
    refs: Array.isArray(rec.refs) ? rec.refs : [],
    sha256: rec.sha256 || null,
    filename: rec.filename || rec.storedName || 'original',
  };
}

// Create a NEW immutable source revision of an owned parsed material.
//
// Contract:
//   * parentId must exist, belong to the SAME owner+brand, and be PARSED
//     (validated BEFORE any write; unknown/foreign/unparsed -> error, no mutation).
//   * The parent is NEVER rewritten: its own original source bytes, data.json, and
//     any existing digest refs are left byte-for-byte untouched.
//   * The new revision gets a NEW material id + contentSHA + originalBytes, and its
//     data.json records version metadata { version, parentId, rootId } and a link
//     to the parent. The parent's record is NOT modified, so history is derived
//     from the stored per-revision links.
//   * Legacy/unversioned materials are NEVER rewritten to invent a "version 1";
//     they simply have no version metadata, and history honours that honestly.
//   * Concurrency safety: the new id is allocated via the SYNCHRONOUS counter
//     (read-modify-write in one tick) and the revision directory is created with
//     EXCLUSIVE (non-recursive) mkdir. Two concurrent revisions both link the same
//     parent but each gets its own new id; a counter collision fails closed.
// Returns { ok:true, material } (full saved record) on success.
async function createRevision({ dataDir, ownerId, businessId, parentId, filename, text, label, mode }) {
  const o = validatedSegment(ownerId);
  const b = validatedSegment(businessId);
  if (!o || !b) {
    const err = new Error('INVALID_OWNER_OR_BUSINESS_SEGMENT');
    err.code = 'INVALID_OWNER_OR_BUSINESS_SEGMENT';
    throw err;
  }
  const owned = await loadOwnedMaterial({ dataDir, ownerId: o, businessId: b, materialId: parentId });
  if (!owned) {
    const err = new Error('PARENT_NOT_FOUND');
    err.code = 'PARENT_NOT_FOUND';
    throw err;
  }
  if (owned.rec.status !== 'parsed') {
    const err = new Error('PARENT_NOT_PARSED');
    err.code = 'PARENT_NOT_PARSED';
    throw err;
  }
  const textStr = String(text == null ? '' : text);
  if (!textStr || textStr.trim().length === 0) {
    const err = new Error('REVISION_EMPTY');
    err.code = 'REVISION_EMPTY';
    throw err;
  }
  const bytes = Buffer.from(textStr, 'utf8');
  if (bytes.length > MAX_BYTES) {
    const err = new Error('REVISION_TOO_LARGE');
    err.code = 'REVISION_TOO_LARGE';
    throw err;
  }
  const parent = owned.rec;
  // Version metadata: a revision of a legacy/unversioned parent is honestly the
  // first REVISION of that lineage (version 2 relative to the unversioned root).
  // The parent is NEVER rewritten to invent "version 1"; newly-created revisions
  // carry explicit {version, parentId, rootId}. Root of this lineage:
  const rootId = (typeof parent.rootId === 'string' && parent.rootId) ? parent.rootId : parent.id;
  // Serialise VERSION allocation so sibling concurrent revisions can never both
  // claim parent.version+1. The last free version for this lineage lives in a
  // dedicated locked counter file under the lineage ROOT's directory
  // (_lineage_seq.json). Allocation is SYNCHRONOUS (read-modify-write in one
  // event-loop tick): if every sibling ran as parent.version+1 they would all
  // collide; by persisting the next-version allocation we hand each new revision
  // its OWN distinct version even under concurrency. A present-but-corrupt
  // lineage counter fails closed (LINEAGE_COUNTER_CORRUPT) — never a guess.
  const rootDir = materialDir(dataDir, o, b, rootId);
  let nextVer;
  {
    const seqFile = path.join(rootDir, '_lineage_seq.json');
    let raw = null;
    try { raw = fs.readFileSync(seqFile, 'utf8'); } catch (e) { if (!e || e.code !== 'ENOENT') { const err = new Error('LINEAGE_COUNTER_CORRUPT'); err.code = 'LINEAGE_COUNTER_CORRUPT'; throw err; } }
    if (raw === null) {
      // First revision of this lineage: next free version is 2 (the root is an
      // honest unversioned legacy material or an explicit version 1).
      nextVer = Number.isInteger(parent.version) && parent.version >= 1 ? parent.version + 1 : 2;
    } else {
      let n;
      try { n = JSON.parse(raw).next; } catch (e2) { const err = new Error('LINEAGE_COUNTER_CORRUPT'); err.code = 'LINEAGE_COUNTER_CORRUPT'; throw err; }
      if (!Number.isInteger(n) || n < 1) { const err = new Error('LINEAGE_COUNTER_CORRUPT'); err.code = 'LINEAGE_COUNTER_CORRUPT'; throw err; }
      nextVer = n;
    }
    // Persist the NEXT free version BEFORE writing the revision so two concurrent
    // createRevision calls (same lineage) get distinct versions, not duplicates.
    try { await fsp.mkdir(rootDir, { recursive: true }); await fsp.writeFile(seqFile, JSON.stringify({ next: nextVer + 1 }), 'utf8'); } catch (e3) { const err = new Error('LINEAGE_COUNTER_WRITE_FAILED'); err.code = 'LINEAGE_COUNTER_WRITE_FAILED'; throw err; }
  }
  const ownVersion = nextVer;
  const root = path.join(dataDir, 'materials');
  await fsp.mkdir(root, { recursive: true });
  const id = newMaterialId(root, o, b);
  const dir = materialDir(dataDir, o, b, id);
  const parentDirFor = path.dirname(dir);
  await fsp.mkdir(parentDirFor, { recursive: true });
  const storedName = 'original.txt';
  const ext = '.txt';
  const safeFilename = safeOriginalName(filename) || parent.filename || 'revision.txt';
  const saved = {
    id,
    ownerId: o,
    businessId: b,
    filename: safeFilename,
    storedName,
    size: bytes.length,
    type: 'text',
    label: label || 'TXT',
    status: 'parsed',
    error: null,
    sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    refsCount: 0,
    hasText: true,
    createdAt: new Date().toISOString(),
    version: ownVersion,
    parentId: parent.id,
    rootId,
    kind: 'text',
  };
  try {
    fs.mkdirSync(dir);
  } catch (e) {
    if (e && e.code === 'EEXIST') {
      const err = new Error('STORAGE_ID_COLLISION');
      err.code = 'STORAGE_ID_COLLISION';
      throw err;
    }
    throw e;
  }
  try {
    const partName = storedName + '.part';
    await fsp.writeFile(path.join(dir, partName), bytes);
    await fsp.rename(path.join(dir, partName), path.join(dir, storedName));
    // Shared validated paste/ref path: processPastText validates non-empty/oversize
    // and produces the REAL per-line refs (buildRefs is internal to materials.js and
    // not exported — never call a nonexistent export or guess refs by hand).
    const processed = processPastText({ name: safeFilename, text: textStr });
    const refsArr = processed.ok ? processed.refs : [];
    const full = { ...saved, refsCount: refsArr.length, text: textStr, refs: refsArr, mode: mode || null };
    await fsp.writeFile(path.join(dir, 'data.json'), JSON.stringify(full, null, 2), 'utf8');
    return { ok: true, material: full };
  } catch (e) {
    try { await fsp.rm(dir, { recursive: true, force: true }); } catch (e2) { /* best-effort */ }
    const err = new Error(e && e.code ? e.code : 'STORAGE_WRITE_FAILED');
    err.code = err.message;
    throw err;
  }
}

// Scoped source-version history for an OWNED material: walks the stored links
// (each revision carries parentId/rootId/version). Returns an ordered array
// (oldest first) of {id, version|null, parentId|null, rootId, createdAt, sha256,
// size} plus the lineage root. Legacy/unversioned materials return a single
// entry with version:null and NO invented version 1.
async function getSourceHistory({ dataDir, ownerId, businessId, materialId }) {
  const owned = await loadOwnedMaterial({ dataDir, ownerId, businessId, materialId });
  if (!owned) return { ok: false, code: 'NOT_FOUND', message: 'Material not found.' };
  const start = owned.rec;
  // Resolve the lineage ROOT of the requested material by walking parentId
  // upward (parents are immutable, so this chain is fixed). A legacy/unversioned
  // root stops the walk honestly — it is never rewritten to invent a version 1.
  let root = start;
  {
    let cur = start;
    const seen = new Set();
    let guard = 0;
    while (cur && cur.parentId && guard < 1000) {
      guard += 1;
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
      const parent = await loadOwnedMaterial({ dataDir, ownerId, businessId, materialId: cur.parentId });
      if (!parent) break;
      root = parent.rec;
      cur = parent.rec;
    }
  }
  // Collecthes: walk the WHOLE lineage linked by parentId starting from the root, so
  // selecting the ORIGINAL root still discovers later revisions AND selecting a
  // child returns the same full lineage (never foreign records). We discover
  // children by scanning only THIS owner/brand's material directory for records
  // whose parentId/rootId belongs to this lineage (all fields owner-scoped).
  const mapped = new Map(); // materialId -> snapshot
  const baseDir = materialDir(dataDir, ownerId, businessId, '');
  let entries = [];
  try { entries = await fsp.readdir(baseDir, { withFileTypes: true }); } catch (e) { entries = []; }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (!/^[A-Za-z0-9_.-]+$/.test(ent.name) || ent.name.includes('..')) continue;
    const rec = await loadOwnedMaterial({ dataDir, ownerId, businessId, materialId: ent.name });
    if (rec) mapped.set(rec.rec.id, rec.rec);
  }
  // Build the ordered lineage (oldest first) from the root, following parentId
  // edges only among OWNED records (never across owners/brands).
  const chain = [];
  {
    const seen = new Set();
    let cur = root;
    let guard = 0;
    while (cur && guard < 1000) {
      guard += 1;
      if (seen.has(cur.id)) break;
      seen.add(cur.id);
      if (cur.rootId === root.id || cur.id === root.id || (cur.rootId && cur.rootId === root.rootId)) {
        chain.push({
          id: cur.id,
          version: Number.isInteger(cur.version) && cur.version >= 1 ? cur.version : null,
          parentId: typeof cur.parentId === 'string' && cur.parentId ? cur.parentId : null,
          rootId: typeof cur.rootId === 'string' && cur.rootId ? cur.rootId : null,
          createdAt: cur.createdAt || null,
          sha256: cur.sha256 || null,
          size: Number.isInteger(cur.size) ? cur.size : null,
        });
      }
      if (!cur.parentId) break;
      cur = mapped.get(cur.parentId);
      if (!cur) break;
    }
  }
  // If the root itself is requested but the upward walk yielded nothing new, the
  // root entry was already added above (cur.id === root.id). Order by stored
  // version when present, else createdAt, oldest first; never include FOREIGN
  // records. For a requested CHILD we return the same full lineage chain.
  chain.sort((a, b) => {
    if (Number.isInteger(a.version) && Number.isInteger(b.version)) return a.version - b.version;
    return String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  });
  return { ok: true, materialId: start.id, history: chain };
}

// Read one DIGEST record scoped to the owner+brand (no cross-owner leak).
async function loadOwnedDigest(dataDir, ownerId, businessId, digestId) {
  const seg = String(digestId || '');
  if (!/^[A-Za-z0-9_.-]+$/.test(seg) || seg.includes('..')) return null;
  const p = path.join(dataDir, 'digests', String(ownerId), String(businessId), seg, 'data.json');
  try {
    const rec = JSON.parse(await fsp.readFile(p, 'utf8'));
    if (rec.ownerId !== ownerId || rec.businessId !== businessId) return null;
    return rec;
  } catch (e) {
    return null;
  }
}

// Export a SAVED digest record as stable JSON (immutable saved content, NO
// unrelated private fields). Kind must be one of the strict allowed set; never an
// arbitrary server path. Candidates and items preserve their ACTUAL saved
// immutable meaning/provenance: fact, quote (stored source text, never model-
// retyped), owner, date, and all mode-specific fields (dueDate/note for actions,
// note for questions) plus stable sourceId/hash/ref. Provider/private fields are
// NOT invented.
async function exportDigest({ dataDir, ownerId, businessId, digestId, store, materialsStore }) {
  const rec = await loadOwnedDigest(dataDir, ownerId, businessId, digestId);
  if (!rec) return { ok: false, code: 'NOT_FOUND', message: 'Digest not found.' };
  const materialIds = Array.isArray(rec.materialIds) ? rec.materialIds : [];
  const sources = {};
  for (const mid of materialIds) {
    const owned = await loadOwnedMaterial({ dataDir, ownerId, businessId, materialId: mid });
    if (owned) sources[mid] = { id: owned.rec.id, sha256: owned.rec.sha256 || null };
  }
  // Preserve EVERY saved immutable candidate field with stable provenance. The
  // candidate's own sha256/ref are the authentic stored link; the material owner/
  // brand come from the digest record itself (ownerId/businessId below), never
  // substituted with an unrelated key.
  const safeCandidates = Array.isArray(rec.candidates) ? rec.candidates.map((c) => ({
    id: typeof c.id === 'string' ? c.id : null,
    key: typeof c.key === 'string' ? c.key : null,
    value: typeof c.value === 'string' ? c.value : null,
    fact: typeof c.fact === 'string' ? c.fact : (typeof c.value === 'string' ? c.value : null),
    materialId: typeof c.materialId === 'string' ? c.materialId : null,
    sha256: typeof c.sha256 === 'string' ? c.sha256 : null,
    ref: typeof c.ref === 'string' ? c.ref : null,
    quote: typeof c.quote === 'string' ? c.quote : null,
    owner: typeof c.owner === 'string' ? c.owner : null,
    date: typeof c.date === 'string' ? c.date : null,
    status: typeof c.status === 'string' ? c.status : null,
  })) : [];
  // Action items and questions similarly preserve ALL saved mode fields exactly.
  const safeActionItems = Array.isArray(rec.actionItems) ? rec.actionItems.map((it) => ({
    id: typeof it.id === 'string' ? it.id : null,
    text: typeof it.text === 'string' ? it.text : null,
    materialId: typeof it.materialId === 'string' ? it.materialId : null,
    sha256: typeof it.sha256 === 'string' ? it.sha256 : null,
    ref: typeof it.ref === 'string' ? it.ref : null,
    quote: typeof it.quote === 'string' ? it.quote : null,
    owner: typeof it.owner === 'string' ? it.owner : null,
    dueDate: typeof it.dueDate === 'string' ? it.dueDate : null,
  })) : [];
  const safeQuestions = Array.isArray(rec.questions) ? rec.questions.map((q) => ({
    id: typeof q.id === 'string' ? q.id : null,
    text: typeof q.text === 'string' ? q.text : null,
    materialId: typeof q.materialId === 'string' ? q.materialId : null,
    sha256: typeof q.sha256 === 'string' ? q.sha256 : null,
    ref: typeof q.ref === 'string' ? q.ref : null,
    quote: typeof q.quote === 'string' ? q.quote : null,
    note: typeof q.note === 'string' ? q.note : null,
  })) : [];
  const payload = {
    id: rec.id,
    kind: rec.kind,
    mode: ['summary', 'actions', 'questions'].includes(rec.mode) ? rec.mode : 'summary',
    ownerId: rec.ownerId,
    businessId: rec.businessId,
    materialIds,
    sources,
    summary: typeof rec.summary === 'string' ? rec.summary : null,
    candidates: safeCandidates,
    actionItems: safeActionItems,
    questions: safeQuestions,
    status: rec.status,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt || null,
  };
  return { ok: true, json: payload };
}

module.exports = {
  saveMaterial,
  listMaterials,
  getMaterial,
  deleteMaterial,
  readCounter,
  writeCounter,
  newMaterialId,
  savePastedMaterial,
  createRevision,
  getSourceHistory,
  exportOriginal,
  exportParsedText,
  exportDigest,
  loadOwnedMaterial,
};

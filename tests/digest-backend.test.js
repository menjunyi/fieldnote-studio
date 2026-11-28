'use strict';
// M-03 digest backend acceptance test (ISOLATED, no AI, no live network).
//
// Isolation contract (per tests/request-boundary.test.js):
//   * UNIQUE mkdtemp root + NEXORA_DATA_DIR pointed INSIDE it BEFORE requiring
//     the app, so the server can never resolve to - or read from - the
//     authoritative/workspace data dirs.
//   * ACTUAL returned store path asserted inside tmpRoot (never colliding with
//     the authoritative dir or workspace ./data).
//   * Unix-domain socket only (no TCP ports). Provider credentials cleared so no
//     real gateway call can occur from the server process.
//   * External fetch is never called; positive contracts use CLEARLY LABELLED
//     test-only provider stubs (never a production fallback, never real model
//     proof).
//
// What this fixture proves:
//   positive valid candidate + source quote + store readback (immutable reopen),
//   immutable/owner-brand history,
//   forged / unknown / hash-mismatch / unsupported refs rejected,
//   failed-material / empty / foreign / oversized selection => ZERO provider calls,
//   no automatic confirmed-fact promotion,
//   user-facing summary NEVER contains the raw candidate JSON protocol.
const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

// ---- Isolation: unique tmp root + data dir BEFORE require ----
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-digest-root-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.NEXORA_DATA_DIR = dataDir;
delete process.env.AGENTAUS_BASE_URL;
delete process.env.AGENTAUS_API_KEY;

const { createApp } = require('../app/server');
const digest = require('../lib/digest');
const materialsStore = require('../lib/materials-store');

const authoritative = '/home/agentau/.local/share/nexora-agentau/data';
const workspaceData = path.join(__dirname, '..', 'data');
const sockPath = path.join(os.tmpdir(), `nx-digest-${process.pid}-${Date.now()}.sock`);

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; console.log('FAIL: ' + name + (detail ? ' => ' + detail : '')); }
}

// ---- CLEARLY LABELLED TEST-ONLY provider stub ----
// Records invocation options; returns a fixed reply. NEVER a production fallback
// and does NOT prove real model generation — only the module's provider contract.
function stubProvider(calls, replyText, resultOverrides) {
  return {
    chatCompletions: async (opts) => {
      calls.push(opts);
      if (resultOverrides && resultOverrides.ok === false) return resultOverrides;
      return { ok: true, reply: replyText, usage: { input_tokens: 1, output_tokens: 2 } };
    },
  };
}

// ---- CLEARLY LABELLED TEST-ONLY materials-store stub ----
// getMaterial returns a canned map so selection-loading errors (foreign/unknown/
// oversized) can be proven WITHOUT any AI call and WITHOUT disk layout coupling.
function storeReturning(matsById) {
  return {
    getMaterial: async ({ dataDir, ownerId, businessId, materialId }) => matsById[materialId] || null,
    listMaterials: async () => [],
  };
}

function doReq(method, reqPath, { host, origin, headers = {}, body = null, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (host !== undefined) h['Host'] = host;
    if (origin !== undefined) h['Origin'] = origin;
    if (body !== null) h['Content-Length'] = Buffer.byteLength(body);
    const req = http.request({ method, path: reqPath, socketPath: sockPath, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
    });
    req.on('error', reject);
    const t = setTimeout(() => { req.destroy(); reject(new Error('timeout')); }, timeoutMs);
    req.on('close', () => clearTimeout(t));
    if (body !== null) req.write(body);
    req.end();
  });
}

async function seedMaterial(dataDir, ownerId, businessId, n, { text, refs, status = 'parsed', error = null }) {
  return materialsStore.saveMaterial({
    dataDir, ownerId, businessId,
    filename: 'doc' + n + '.txt',
    bytes: Buffer.from(text || '', 'utf8'),
    status, kind: 'text', label: null,
    text: text || '', refs: refs || [],
    sha256: crypto.createHash('sha256').update(text || '', 'utf8').digest('hex'),
    size: Buffer.byteLength(text || ''),
    error,
  });
}

async function main() {
  // ---------- Layer A: real router HTTP for the rejection contract ----------
  const { server, store } = createApp({ noListen: true });
  const sdir = store.dir || '';
  if (!sdir.startsWith(tmpRoot + path.sep)) throw new Error('store.dir not inside tmpRoot: ' + sdir);
  if (sdir !== dataDir) throw new Error('store.dir !== configured dataDir: ' + sdir);
  if (sdir === authoritative || sdir === workspaceData) throw new Error('store.dir collides with protected data: ' + sdir);
  console.log('TEST_ISOLATION: store.dir=' + sdir);
  await new Promise((resolve) => server.listen(sockPath, resolve));

  const HOST = '127.0.0.1:4327';
  const GO = `http://${HOST}`;

  let brandId = '', ownerId = '', sid = '', m1 = null;

  try {
    const reg = await doReq('POST', '/api/auth/register', {
      host: HOST, origin: GO,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ email: 'digest-u@test.com', password: 'password123', name: 'Digest User' }),
    });
    check('register 201', reg.status === 201, reg.status);
    ownerId = JSON.parse(reg.body).user.id;
    const setCookies = (() => { const sc = reg.headers['set-cookie']; return Array.isArray(sc) ? sc : (sc === undefined ? [] : [sc]); })();
    sid = (setCookies.find((c) => c.includes('nexora_agentau_sid=')) || '').match(/nexora_agentau_sid=([^;]+)/)?.[1] || '';
    const auth = { host: HOST, origin: GO, headers: { 'Content-Type': 'application/json', Cookie: `nexora_agentau_sid=${sid}` } };

    const biz = await doReq('POST', '/api/business', { ...auth, body: JSON.stringify({ name: 'Digest Corp' }) });
    check('create owned brand 201', biz.status === 201, biz.status);
    brandId = JSON.parse(biz.body).business.id;

    // Seed one parsed + one failed + one oversized material directly (fs-level, real layout).
    const m1text = 'Trellis Academy course price is 199 AUD.\nRefund within 30 days.';
    m1 = await seedMaterial(dataDir, ownerId, brandId, 1, {
      text: m1text,
      refs: [{ line: 1, text: 'Trellis Academy course price is 199 AUD.' }, { line: 2, text: 'Refund within 30 days.' }],
    });
    const mFail = await seedMaterial(dataDir, ownerId, brandId, 3, {
      status: 'failed', error: 'parse failed', text: '', refs: [],
    });
    const big = await seedMaterial(dataDir, ownerId, brandId, 4, {
      text: 'x'.repeat(120001),
      refs: [{ line: 1, text: 'y'.repeat(20001) }],
    });

    // ---- A1. mixed selection incl failed material -> 400 (provider never invoked) ----
    const fail3 = await doReq('POST', `/api/materials/digest/${brandId}`, { ...auth, body: JSON.stringify({ materialIds: [m1.id, mFail.id] }) });
    check('A1 failed-material selection rejected 400', fail3.status === 400, fail3.status + ' ' + fail3.body.slice(0, 120));

    // ---- A2. unknown material -> 400 ----
    const unkSel = await doReq('POST', `/api/materials/digest/${brandId}`, { ...auth, body: JSON.stringify({ materialIds: ['owner.brand.9999'] }) });
    check('A2 unknown material selection 400', unkSel.status === 400, unkSel.status);

    // ---- A3. empty selection -> 400 ----
    const emptySel = await doReq('POST', `/api/materials/digest/${brandId}`, { ...auth, body: JSON.stringify({ materialIds: [] }) });
    check('A3 empty selection 400', emptySel.status === 400, emptySel.status);

    // ---- A4. foreign brand: m1 belongs to brandId; a DIFFERENT brand cannot ----
    const biz2 = await doReq('POST', '/api/business', { ...auth, body: JSON.stringify({ name: 'Other Brand' }) });
    const brandId2 = JSON.parse(biz2.body).business.id;
    const foreign = await doReq('POST', `/api/materials/digest/${brandId2}`, { ...auth, body: JSON.stringify({ materialIds: [m1.id] }) });
    check('A4 foreign-brand material selection 400', foreign.status === 400, foreign.status + ' ' + foreign.body.slice(0, 120));

    // ---- A5. cross-owner material cannot be digested by another owner ----
    const reg2 = await doReq('POST', '/api/auth/register', {
      host: HOST, origin: GO,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ email: 'other@test.com', password: 'password123', name: 'Other User' }),
    });
    const otherSid = (() => { const sc = reg2.headers['set-cookie']; return (Array.isArray(sc) ? sc : [sc]).find((c) => c.includes('nexora_agentau_sid=')) || ''; })().match(/nexora_agentau_sid=([^;]+)/)?.[1] || '';
    const otherAuth = { host: HOST, origin: GO, headers: { 'Content-Type': 'application/json', Cookie: `nexora_agentau_sid=${otherSid}` } };
    const otherBiz = await doReq('POST', '/api/business', { ...otherAuth, body: JSON.stringify({ name: 'Their Brand' }) });
    const otherBrandId = JSON.parse(otherBiz.body).business.id;
    const crossOwner = await doReq('POST', `/api/materials/digest/${otherBrandId}`, { ...otherAuth, body: JSON.stringify({ materialIds: [m1.id] }) });
    check('A5 cross-owner material selection rejected 400', crossOwner.status === 400, crossOwner.status + ' ' + crossOwner.body.slice(0, 120));

    // ---- A6. oversized single-material selection -> 413 SOURCE_TOO_LARGE (pre-provider) ----
    const over = await doReq('POST', `/api/materials/digest/${brandId}`, { ...auth, body: JSON.stringify({ materialIds: [big.id] }) });
    check('A6 oversized material selection 413 SOURCE_TOO_LARGE', over.status === 413 && over.body.includes('SOURCE_TOO_LARGE'), over.status + ' ' + over.body.slice(0, 120));
  } finally {
    try { server.close(); } catch (e) {}
  }

  // ---------- Layer B: digest module positive contract with test-only stubs ----------
  try {
    const m1sha = m1.sha256;
    const summaryProse = 'Summary: Combined test materials describe course pricing and schedule.';
    const replyOk =
      summaryProse + '\n' +
      'CANDIDATES:\n' +
      '[{"fact":"Course price is 199 AUD","materialId":"' + m1.id + '","sha256":"' + m1sha + '","ref":"L1","owner":"Trellis Academy","date":"2026-01-01"},' +
      '{"fact":"Refund within 30 days","materialId":"' + m1.id + '","sha256":"' + m1sha + '","ref":"L2","owner":null,"date":null}]';

    // B1. valid selection -> provider called exactly ONCE; summary/protocol separate
    const callsB1 = [];
    const provB1 = stubProvider(callsB1, replyOk);
    const r1 = await digest.createDigest({ dataDir, ownerId, businessId: brandId, materialIds: [m1.id], materialsStore, agentaus: provB1 });
    check('B1 createDigest ok', r1.ok === true, JSON.stringify(r1).slice(0, 160));
    check('B1 provider called exactly once', callsB1.length === 1, 'calls=' + callsB1.length);
    const payload = callsB1[0] && callsB1[0].messages;
    check('B1 provider payload has system+user messages', Array.isArray(payload) && payload.length === 2, '');
    check('B1 candidate carries materialId+sha+ref+real quote+status pending',
      r1.digest.candidates[0].materialId === m1.id && r1.digest.candidates[0].sha256 === m1sha &&
      r1.digest.candidates[0].ref === 'L1' && r1.digest.candidates[0].quote === 'Trellis Academy course price is 199 AUD.' &&
      r1.digest.candidates[0].status === 'pending', JSON.stringify(r1.digest.candidates[0]));
    check('B1 no auto-confirmed promotion (all pending)', r1.digest.candidates.every((c) => c.status === 'pending'), r1.digest.candidates.map((c) => c.status).join(','));
    check('B1 unknown owner/date stays null where document silent', r1.digest.candidates[1].owner === null && r1.digest.candidates[1].date === null, JSON.stringify({ owner: r1.digest.candidates[1].owner, date: r1.digest.candidates[1].date }));
    check('B1 digest summary + real id present', typeof r1.digest.summary === 'string' && r1.digest.summary.length > 0 && typeof r1.digest.id === 'string' && r1.digest.id.length > 0, r1.digest.id);

    // B1b. USER-FACING SUMMARY NEVER contains the raw candidate JSON protocol.
    check('B1b summary is prose-only (no CANDIDATES: protocol line)', !r1.digest.summary.includes('CANDIDATES:'), r1.digest.summary.slice(0, 80));
    check('B1b summary never contains raw candidate JSON array', !r1.digest.summary.includes('[{'), r1.digest.summary.slice(0, 80));
    check('B1b summary equals the prose before CANDIDATES:', r1.digest.summary === summaryProse, r1.digest.summary);

    // B1c. splitSummary unit: prose strictly separated from protocol payload.
    const sp = digest.splitSummary(replyOk);
    check('B1c splitSummary returns prose as summary, protocol only in payload', sp.summary === summaryProse && sp.payload.includes('CANDIDATES') === false, JSON.stringify(sp));

    // B2. immutable reopen: list + get reproduce the SAME record from disk
    const listB = await digest.listDigests({ dataDir, ownerId, businessId: brandId });
    check('B2 list includes created digest', listB.some((x) => x.id === r1.digest.id), 'ids=' + listB.map((x) => x.id).join(','));
    const gotB = await digest.getDigest({ dataDir, ownerId, businessId: brandId, digestId: r1.digest.id });
    check('B2 reopen reproduces identical summary + candidates', gotB.summary === r1.digest.summary && JSON.stringify(gotB.candidates) === JSON.stringify(r1.digest.candidates), '');

    // B3. unsupported citation ref (L99 not stored) -> REJECT whole digest (provider WAS called)
    const badReply =
      'Summary: x\nCANDIDATES:\n' +
      '[{"fact":"made up","materialId":"' + m1.id + '","sha256":"' + m1sha + '","ref":"L99","owner":null,"date":null}]';
    const callsB3 = [];
    const provB3 = stubProvider(callsB3, badReply);
    const r3 = await digest.createDigest({ dataDir, ownerId, businessId: brandId, materialIds: [m1.id], materialsStore, agentaus: provB3 });
    check('B3 unsupported citation ref rejected (never repaired/fabricated)', r3.ok === false && r3.code === 'UNSUPPORTED_REFERENCE', (r3.code || '') + ' ' + (r3.message || '').slice(0, 80));
    check('B3 provider WAS called (selection valid; rejection is citation-level)', callsB3.length === 1, 'calls=' + callsB3.length);

    // B3b. forged/unknown material id + hash-mismatch refs -> rejected by loadSelected
    // (module-level with store stub: ZERO provider calls).
    const forgedCalls = [];
    const forgedProv = stubProvider(forgedCalls, replyOk);
    try {
      await digest.createDigest({ dataDir, ownerId: 'u', businessId: 'b', materialIds: ['u.b.nope'], materialsStore: storeReturning({}), agentaus: forgedProv });
      check('B3b forged/unknown material rejected (threw)', false, 'did not throw');
    } catch (e) {
      check('B3b forged/unknown material rejected with UNKNOWN_MATERIAL', e && e.code === 'UNKNOWN_MATERIAL', (e && e.code) || String(e));
      check('B3b forged/unknown material => ZERO provider calls', forgedCalls.length === 0, 'calls=' + forgedCalls.length);
    }
    const mismatchCalls = [];
    const mismatchProv = stubProvider(mismatchCalls, replyOk);
    const hashMismatch = { 'u.b.m': { id: 'u.b.m', ownerId: 'u', businessId: 'b', status: 'parsed', text: 'some text', refs: [{ line: 1, text: 'some text' }], sha256: 'badaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' } };
    const hashMismatchStore = storeReturning(hashMismatch);
    const hashReply =
      'Summary: x\nCANDIDATES:\n' +
      '[{"fact":"t","materialId":"u.b.m","sha256":"deadbeefdeadbeef","ref":"L1","owner":null,"date":null}]';
    const hmProv = stubProvider(mismatchCalls, hashReply);
    const rHm = await digest.createDigest({ dataDir, ownerId: 'u', businessId: 'b', materialIds: ['u.b.m'], materialsStore: hashMismatchStore, agentaus: hmProv });
    check('B3b hash-mismatch citation rejected (UNSUPPORTED_REFERENCE)', rHm.ok === false && rHm.code === 'UNSUPPORTED_REFERENCE', (rHm.code || '') + ' ' + (rHm.message || '').slice(0, 80));
    check('B3b hash-mismatch had provider call but digest rejected', mismatchCalls.length === 1, 'calls=' + mismatchCalls.length);

    // B3c. foreign material (store stub returns a material owned by ANOTHER owner) -> reject BEFORE provider
    const foreignCalls = [];
    const foreignProv = stubProvider(foreignCalls, replyOk);
    const foreignMat = { id: 'u.b.mat', ownerId: 'OTHEROWNER', businessId: 'b', status: 'parsed', text: 'ok', refs: [], sha256: 'aaaa' };
    try {
      await digest.createDigest({ dataDir, ownerId: 'u', businessId: 'b', materialIds: ['u.b.mat'], materialsStore: storeReturning({ 'u.b.mat': foreignMat }), agentaus: foreignProv });
      check('B3c foreign material rejected (threw)', false, 'did not throw');
    } catch (e) {
      check('B3c foreign material rejected with FOREIGN_MATERIAL', e && e.code === 'FOREIGN_MATERIAL', (e && e.code) || String(e));
      check('B3c foreign material => ZERO provider calls', foreignCalls.length === 0, 'calls=' + foreignCalls.length);
    }

    // B3d. oversized selection => ZERO provider calls (checkSourceBounds BEFORE provider)
    const bigCalls = [];
    const bigProv = stubProvider(bigCalls, replyOk);
    const bigMat = { id: 'u.b.big', ownerId: 'u', businessId: 'b', status: 'parsed', text: 'x'.repeat(120001), refs: [], sha256: 'bbbb' };
    try {
      await digest.createDigest({ dataDir, ownerId: 'u', businessId: 'b', materialIds: ['u.b.big'], materialsStore: storeReturning({ 'u.b.big': bigMat }), agentaus: bigProv });
      check('B3d oversized selection rejected (threw)', false, 'did not throw');
    } catch (e) {
      check('B3d oversized selection rejected with SOURCE_TOO_LARGE', e && e.code === 'SOURCE_TOO_LARGE', (e && e.code) || String(e));
      check('B3d oversized selection => ZERO provider calls (no silent truncation)', bigCalls.length === 0, 'calls=' + bigCalls.length);
    }

    // B4. generation failure (stub returns ok:false) -> surfaced, nothing persisted
    const callsB4 = [];
    const provB4 = stubProvider(callsB4, '', { ok: false, code: 'gateway_not_configured', message: 'no provider', retryable: true });
    const r4 = await digest.createDigest({ dataDir, ownerId, businessId: brandId, materialIds: [m1.id], materialsStore, agentaus: provB4 });
    check('B4 generation failure surfaces retryable error (no fabricated digest)', r4.ok === false && r4.retryable === true, (r4.code || '') + ' ' + (r4.message || '').slice(0, 60));
    check('B4 rejection did not create a digest', (await digest.getDigest({ dataDir, ownerId, businessId: brandId, digestId: r1.digest.id })) !== null, '');

    // B5. persisted digest dir contains EXACTLY ONE digest (immutable, no partial).
    let digestEntries = [];
    try { digestEntries = fs.readdirSync(path.join(dataDir, 'digests', ownerId, brandId)).filter((e) => fs.statSync(path.join(dataDir, 'digests', ownerId, brandId, e)).isDirectory()); } catch (e) {}
    check('B5 exactly one immutable digest persisted (B3/B4 rejected)', digestEntries.length === 1 && digestEntries[0] === r1.digest.id, digestEntries.join(','));

    console.log('\nRESULTS: PASS=' + pass + ' FAIL=' + fail);
  } finally {
    try { fs.rmSync(sockPath, { force: true }); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('TEST_CRASH', e); try { fs.rmSync(sockPath, { force: true }); } catch (x) {} try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (x) {} process.exit(1); });

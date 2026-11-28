'use strict';
// M-03 explicit material-organisation MODE backend regression test (isolated, no AI).
//
// Bug/behaviour under test: createDigest now supports THREE explicit user-selected
// modes — summary (legacy default), actions, questions. Each mode produces a
// DIFFERENT result structure via the NEW single RESULT envelope
// {candidates, actionItems, questions} and its own mode-specific system prompt.
// Old bare-CANDIDATES parser compatibility is preserved separately and must not be
// weakened by the new envelope workflow.
//
// This fixture proves, using a LABELLED test-only provider stub:
//   * an omitted/undefined mode defaults to legacy Summary;
//   * an explicitly-invalid mode is rejected with INVALID_MODE before any provider
//     call and before any save;
//   * each selected mode (actions/questions) captures the ACTUAL mode-specific
//     system prompt and user message with real materialId/sha256/ref/quote;
//   * the NEW RESULT envelope parser distinguishes a genuinely explicit [] from a
//     missing/malformed envelope (MALFORMED_RESULT) with no silent empty fallback;
//   * a nonempty malformed item — valid citation but empty action/question text —
//     is rejected (EMPTY_MODE_ITEM), not silently skipped;
//   * a malformed candidate (empty fact with valid citation) is rejected
//     (EMPTY_CANDIDATE_FACT), not silently skipped;
//   * owner/dueDate are kept ONLY when the document states them, else null
//     (UI shows 'To confirm'); an explicitly-stated owner/due date are preserved;
//   * exact real materialId/SHA/ref/quote resolution; a non-selected/foreign ref in
//     a mode item rejects with UNSUPPORTED_REFERENCE;
//   * real selected-mode system+user bounds reject oversized input with
//     SOURCE_TOO_LARGE before any provider call, WITHOUT weakening the
//     150000-total / 120000-source / 20000-refs caps;
//   * immutable input/mode/output/list/reopen records and old-record reads without
//     rewriting their bytes;
//   * failed parse/citation cases save NO digest.
//
// A stub proves code behaviour only, NOT real model output. Isolation contract
// (per tests/request-boundary.test.js): UNIQUE mkdtemp root + NEXORA_DATA_DIR
// INSIDE it BEFORE requiring the app; actual returned records asserted in the
// unique tmp dataDir; provider credentials cleared before require.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-modes-root-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.NEXORA_DATA_DIR = dataDir;
delete process.env.AGENTAUS_BASE_URL;
delete process.env.AGENTAUS_API_KEY;

const digest = require('../lib/digest');

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; console.log('FAIL: ' + name + (detail ? ' => ' + detail : '')); }
}

// CLEARLY LABELLED TEST-ONLY provider stub: captures the ACTUAL system prompt and
// user message serialized to the model per call. Never a production fallback; does
// NOT prove real model semantic accuracy.
function stubProvider(calls, replyText) {
  return {
    chatCompletions: async (opts) => {
      calls.push(opts);
      return { ok: true, reply: replyText, usage: { input_tokens: 1, output_tokens: 2 } };
    },
  };
}

// CLEARLY LABELLED TEST-ONLY materials-store stub (module-level, no disk layout
// coupling) so selection/bound/mode/citation checks run WITHOUT a live server.
// createDigest calls materialsStore.getMaterial({dataDir, ownerId, businessId,
// materialId}) — we accept and ignore the extra args.
function storeReturning(matsById) {
  return {
    getMaterial: async () => null, // replaced below by singleMaterialStore; kept for clarity
    listMaterials: async () => [],
  };
}
function singleMaterialStore(mat) {
  return {
    getMaterial: async () => mat,
    listMaterials: async () => [mat],
  };
}

function buildEnvelope(over) {
  const base = {
    candidates: [],
    actionItems: [],
    questions: [],
  };
  return Object.assign(base, over);
}
function envReply(summary, env) {
  return summary + '\nRESULT:' + JSON.stringify(env);
}

async function main() {
  const ownerId = 'op';
  const brandId = 'biz';
  const actionText = 'Confirm the opening-hours notice before publishing to the public web page';
  const questionText = 'Whether the shop will offer online consultations has not been decided';
  // Coherent, INDEPENDENT English synthetic source. Each ref line is DISTINCT and
  // explicitly states the fact a mode item is grounded on: L1 marker, L3 opening
  // hours, L5 owner Casey, L6 due date 2026-12-05, L8 the required human action,
  // L9 the genuinely unresolved question. The synthetic text is test-only DATA; it
  // proves the generation INPUT resolves each citation to the exact stored snippet,
  // NEVER that a real model extracted that fact.
const fullText =
  'NEXORA-M03-ASCII-20261128\n' +
  'Brand: NEXORA\n' +
  'Opening hours are Tuesday to Saturday, 08:00-16:00\n' +
  'Owner of record: Casey\n' +
  'Due date for the confirmation notice: 2026-12-05\n' +
  'Action: the owner Casey must confirm the opening-hours notice before publishing.\n' +
  'Note: whether online consultations will be offered is still undecided.';
const sha = crypto.createHash('sha256').update(fullText, 'utf8').digest('hex');
const matId = ownerId + '.' + brandId + '.10';
const material = {
  id: matId, ownerId, businessId: brandId, status: 'parsed',
  text: fullText, sha256: sha,
  refs: [
    { line: 1, text: 'NEXORA-M03-ASCII-20261128' },
    { line: 3, text: 'Opening hours are Tuesday to Saturday, 08:00-16:00' },
    { line: 4, text: 'Owner of record: Casey' },
    { line: 5, text: 'Due date for the confirmation notice: 2026-12-05' },
    { line: 6, text: 'Action: the owner Casey must confirm the opening-hours notice before publishing.' },
    { line: 7, text: 'Note: whether online consultations will be offered is still undecided.' },
  ],
};
  const store = singleMaterialStore(material);

  // ---- 1. explicit mode validation -------------------------------------------
  // 1a. Omitted mode defaults to legacy Summary (no INVALID_MODE, no provider
  //     rejection), and the captured user message is the plain summary utterance.
  {
    const calls = [];
    const prov = stubProvider(calls, envReply('Summary: legacy ok', buildEnvelope({})));
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId],
      materialsStore: store, agentaus: prov, // NO mode key: legacy request
    });
    check('M1 omitted mode defaults to legacy Summary ok', r.ok === true && r.digest.mode === 'summary', JSON.stringify(r).slice(0, 140));
    const sys = calls[0] && calls[0].messages && calls[0].messages[0] ? calls[0].messages[0].content : '';
    const usr = calls[0] && calls[0].messages && calls[0].messages[1] ? calls[0].messages[1].content : '';
    check('M1 captured user message is the summary utterance',
      usr.includes('summary') && usr.includes('supplied documents now'), usr);
    check('M1 summary-mode system prompt is the mode-aware envelope preamble',
      sys.includes('RESULT:') && sys.includes('"candidates"') && sys.includes('"actionItems"') && sys.includes('"questions"'),
      'summary preamble missing envelope shape');
    check('M1 summary mode persists record mode=summary',
      r.digest.mode === 'summary' && r.digest.input && r.digest.input.mode === 'summary',
      JSON.stringify(r.digest.input ? r.digest.input.mode : null));
  }

  // 1b. Explicitly PROVIDED invalid mode ("auto", "", "keyword") is rejected with
  //     INVALID_MODE BEFORE any provider call and BEFORE any save.
  for (const badMode of ['auto', 'keyword', '  ', 'ACTIONSX']) {
    const bc = [];
    const bprov = stubProvider(bc, envReply('x', buildEnvelope({})));
    let threw = null;
    try {
      await digest.createDigest({
        dataDir, ownerId, businessId: brandId, materialIds: [matId],
        mode: badMode, materialsStore: store, agentaus: bprov,
      });
    } catch (e) { threw = e; }
    check('M1 invalid PROVIDED mode "' + badMode + '" rejects INVALID_MODE before provider',
      threw && threw.code === 'INVALID_MODE', (threw && threw.code) || 'did not throw');
    check('M1 invalid mode "' + badMode + '" => ZERO provider calls',
      bc.length === 0, 'calls=' + bc.length);
  }
  // Explicitly PROVIDED mode 'summary' (not omitted) is valid and not treated as invalid.
  {
    const sc = [];
    const sprov = stubProvider(sc, envReply('Summary: explicit', buildEnvelope({})));
    const sr = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'summary',
      materialsStore: store, agentaus: sprov,
    });
    check('M1 explicitly PROVIDED mode "summary" is valid',
      sr.ok === true && sr.digest.mode === 'summary', JSON.stringify(sr).slice(0, 120));
  }

  // ---- 2. ACTIONS mode: captured mode-specific prompt + item validation ---------
  // Hoisted so M6 can compare the SAME digest's saved/reopened input against the
  // ACTUAL captured provider opts (system+user) for that exact digest ID.
  let m2DigestId = null;
  let m2CapturedSystem = null;
  let m2CapturedUser = null;
  {
    const calls = [];
    const prov = stubProvider(calls, envReply('Act summary', buildEnvelope({
      candidates: [],
      actionItems: [
        { action: actionText, materialId: matId, sha256: sha, ref: 'L6', owner: 'Casey', dueDate: '2026-12-05' },
      ],
      questions: [],
    })));
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'actions',
      materialsStore: store, agentaus: prov,
    });
    check('M2 actions-mode createDigest ok', r.ok === true && r.digest.mode === 'actions', JSON.stringify(r).slice(0, 140));
    const sys = calls[0] && calls[0].messages && calls[0].messages[0] ? calls[0].messages[0].content : '';
    const usr = calls[0] && calls[0].messages && calls[0].messages[1] ? calls[0].messages[1].content : '';
    m2DigestId = r.ok && r.digest ? r.digest.id : null;
    m2CapturedSystem = sys;
    m2CapturedUser = usr;
    check('M2 captured ACTIONS-mode user message asks for actions',
      usr.includes('Create the actions for the supplied documents now.'), usr);
    check('M2 captured ACTIONS system prompt includes the actionItems envelope instruction',
      sys.includes('"actionItems"') && sys.includes('owner') && sys.includes('dueDate') &&
      sys.includes('NEVER be guessed') && sys.includes('To confirm'),
      'actions-specific prompt fragment missing');
    check('M2 actions-mode materialId/sha/ref/quote all EXACT',
      r.digest.actionItems.length === 1 &&
      r.digest.actionItems[0].materialId === matId &&
      r.digest.actionItems[0].sha256 === sha &&
      r.digest.actionItems[0].ref === 'L6' &&
      r.digest.actionItems[0].quote === 'Action: the owner Casey must confirm the opening-hours notice before publishing.',
      JSON.stringify(r.digest.actionItems).slice(0, 200));
    check('M2 stated owner/dueDate preserved exactly',
      r.digest.actionItems[0].owner === 'Casey' && r.digest.actionItems[0].dueDate === '2026-12-05',
      'owner=' + r.digest.actionItems[0].owner + ' due=' + r.digest.actionItems[0].dueDate);
    // Immutable input records the ACTIONS prompt and exact user message.
    check('M2 record.input.mode + materialIds persisted',
      r.digest.input && r.digest.input.mode === 'actions' &&
      Array.isArray(r.digest.input.materialIds) && r.digest.input.materialIds[0] === matId,
      'input metadata missing/wrong');
  }

  // 2b. Actions mode where the document does NOT state owner/due => null (UI 'To confirm').
  {
    const mat2 = Object.assign({}, material, {
      text: 'NEXORA-M03-ASCII-20261128\nBrand: NEXORA\nOpening hours are Tuesday to Saturday, 08:00-16:00',
      refs: [{ line: 1, text: 'NEXORA-M03-ASCII-20261128' }],
    });
    const sha2 = crypto.createHash('sha256').update(mat2.text, 'utf8').digest('hex');
    mat2.sha256 = sha2;
    const calls2 = [];
    const prov2 = stubProvider(calls2, envReply('Act', buildEnvelope({
      candidates: [],
      actionItems: [
        { action: 'Record opening hours', materialId: matId, sha256: sha2, ref: 'L1', owner: null, dueDate: null },
      ],
      questions: [],
    })));
    const r2 = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'actions',
      materialsStore: singleMaterialStore(mat2), agentaus: prov2,
    });
    check('M2b unstated owner/due stored as null (nullable, never guessed)',
      r2.ok === true && r2.digest.actionItems[0].owner === null && r2.digest.actionItems[0].dueDate === null,
      JSON.stringify(r2.digest.actionItems[0]).slice(0, 160));
  }

  // 2c. A nonempty malformed action item (valid citation, EMPTY action) is rejected
  //     with EMPTY_MODE_ITEM — never silently skipped — and saves nothing.
  {
    const calls = [];
    const prov = stubProvider(calls, envReply('Act', buildEnvelope({
      candidates: [],
      actionItems: [
        { action: '', materialId: matId, sha256: sha, ref: 'L3' },
      ],
      questions: [],
    })));
    // Capture the EXACT saved-ID set plus every record's raw data.json bytes BEFORE
    // the rejected createDigest, run the operation, then compare EXACTLY AFTER:
    // a rejected digest must add NO record and must not rewrite any existing bytes.
    const before = await digest.listDigests({ dataDir, ownerId, businessId: brandId });
    const idsBefore = before.map((d) => d.id).sort();
    const bytesBefore = {};
    for (const id of idsBefore) {
      const p = path.join(dataDir, 'digests', ownerId, brandId, id, 'data.json');
      bytesBefore[id] = fs.readFileSync(p, 'utf8');
    }
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'actions',
      materialsStore: store, agentaus: prov,
    });
    check('M2c empty-action nonempty item rejected EMPTY_MODE_ITEM (not skipped)',
      r.ok === false && r.code === 'EMPTY_MODE_ITEM', (r.code || '') + ' ' + (r.message || '').slice(0, 60));
    const after = await digest.listDigests({ dataDir, ownerId, businessId: brandId });
    const idsAfter = after.map((d) => d.id).sort();
    let bytesSame = idsAfter.length === idsBefore.length;
    for (const id of idsAfter) {
      const p = path.join(dataDir, 'digests', ownerId, brandId, id, 'data.json');
      bytesSame = bytesSame && bytesBefore[id] !== undefined &&
        fs.readFileSync(p, 'utf8') === bytesBefore[id];
    }
    check('M2c rejected actions digest NOT persisted (same saved-ID set)',
      JSON.stringify(idsAfter) === JSON.stringify(idsBefore),
      'before=' + JSON.stringify(idsBefore) + ' after=' + JSON.stringify(idsAfter));
    check('M2c rejected actions digest left every record byte-for-byte immutable',
      bytesSame, 'byte drift in some saved digest');
  }

  // 2d. FOREIGN/non-selected ref in an action item rejects UNSUPPORTED_REFERENCE.
  {
    const calls = [];
    const prov = stubProvider(calls, envReply('Act', buildEnvelope({
      candidates: [],
      actionItems: [
        { action: 'Foreign task', materialId: 'other.biz.99', sha256: 'bbbb', ref: 'L1' },
      ],
      questions: [],
    })));
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'actions',
      materialsStore: store, agentaus: prov,
    });
    check('M2d foreign/non-selected ref in action item -> UNSUPPORTED_REFERENCE',
      r.ok === false && r.code === 'UNSUPPORTED_REFERENCE', (r.code || '') + ' ' + (r.message || '').slice(0, 60));
  }

  // ---- 3. QUESTIONS mode: captured mode-specific prompt + citations -------------
  {
    const calls = [];
    const prov = stubProvider(calls, envReply('Q summary', buildEnvelope({
      candidates: [],
      actionItems: [],
      questions: [
        { question: questionText, materialId: matId, sha256: sha, ref: 'L7', note: null },
      ],
    })));
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'questions',
      materialsStore: store, agentaus: prov,
    });
    check('M3 questions-mode createDigest ok', r.ok === true && r.digest.mode === 'questions', JSON.stringify(r).slice(0, 140));
    const sys = calls[0] && calls[0].messages && calls[0].messages[0] ? calls[0].messages[0].content : '';
    check('M3 captured QUESTIONS system prompt includes questions instruction/note',
      sys.includes('"questions"') && sys.includes('genuinely unresolved') && sys.includes('"note"'),
      'questions-specific prompt fragment missing');
    check('M3 questions item resolved with real quote',
      r.digest.questions.length === 1 &&
      r.digest.questions[0].materialId === matId && r.digest.questions[0].sha256 === sha &&
      r.digest.questions[0].ref === 'L7' &&
      r.digest.questions[0].quote === 'Note: whether online consultations will be offered is still undecided.',
      JSON.stringify(r.digest.questions).slice(0, 200));
  }

  // 3b. Nonempty malformed question (empty question text, valid citation) rejected.
  {
    const calls = [];
    const prov = stubProvider(calls, envReply('Q', buildEnvelope({
      candidates: [],
      actionItems: [],
      questions: [{ question: '', materialId: matId, sha256: sha, ref: 'L3' }],
    })));
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'questions',
      materialsStore: store, agentaus: prov,
    });
    check('M3b empty-question nonempty item rejected EMPTY_MODE_ITEM',
      r.ok === false && r.code === 'EMPTY_MODE_ITEM', (r.code || '') + ' ' + (r.message || '').slice(0, 60));
  }

  // 3c. Malformed CANDIDATE with valid citation but empty fact rejected EMPTY_CANDIDATE_FACT.
  {
    const calls = [];
    const prov = stubProvider(calls, envReply('S', buildEnvelope({
      candidates: [{ fact: '', materialId: matId, sha256: sha, ref: 'L3' }],
      actionItems: [], questions: [],
    })));
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'summary',
      materialsStore: store, agentaus: prov,
    });
    check('M3c empty-fact malformed candidate rejected EMPTY_CANDIDATE_FACT (not skipped)',
      r.ok === false && r.code === 'EMPTY_CANDIDATE_FACT', (r.code || '') + ' ' + (r.message || '').slice(0, 60));
  }

  // ---- 4. RESULT envelope parser: missing/malformed vs genuine explicit [] ------
  // 4a. Missing envelope keys / malformed JSON -> MALFORMED_RESULT (fail, not empty).
  {
    const calls = [];
    const prov = stubProvider(calls, 'Summary: no envelope');
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'actions',
      materialsStore: store, agentaus: prov,
    });
    check('M4 missing RESULT envelope rejected MALFORMED_RESULT',
      r.ok === false && r.code === 'MALFORMED_RESULT', (r.code || '') + ' ' + (r.message || '').slice(0, 60));
  }
  {
    const calls = [];
    const prov = stubProvider(calls, envReply('S', { candidates: [], actionItems: [] })); // missing 'questions'
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'summary',
      materialsStore: store, agentaus: prov,
    });
    check('M4 envelope missing a required key rejected MALFORMED_RESULT',
      r.ok === false && r.code === 'MALFORMED_RESULT', (r.code || '') + ' ' + (r.message || '').slice(0, 60));
  }
  {
    const calls = [];
    const prov = stubProvider(calls, envReply('S', { candidates: 'notarray', actionItems: [], questions: [] }));
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'summary',
      materialsStore: store, agentaus: prov,
    });
    check('M4 envelope with a non-array key rejected MALFORMED_RESULT',
      r.ok === false && r.code === 'MALFORMED_RESULT', (r.code || '') + ' ' + (r.message || '').slice(0, 60));
  }
  // 4b. Genuine explicit [] IS preserved as empty (summary ok with zero items).
  {
    const calls = [];
    const prov = stubProvider(calls, envReply('Summary: none found', buildEnvelope({ candidates: [], actionItems: [], questions: [] })));
    const r = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'summary',
      materialsStore: store, agentaus: prov,
    });
    check('M4b genuine explicit [] accepted, not treated as error',
      r.ok === true && r.digest.candidates.length === 0 && r.digest.actionItems.length === 0 && r.digest.questions.length === 0,
      JSON.stringify(r).slice(0, 120));
  }

  // ---- 5. Bounds: real selected-mode system+user over TOTAL cap before provider ----
  {
    // Each individual sublimit is within cap; the ACCUMULATED per-ref serialization
    // overhead pushes the ACTUAL assembled system+user past MAX_TOTAL_INPUT_CHARS.
    const bigText = 'x'.repeat(118000); // < MAX_SOURCE_CHARS (120000)
    const bigRefs = [];
    for (let ln = 1; ln <= 250; ln++) bigRefs.push({ line: ln, text: 'y' });
    const bigMat = {
      id: 'op.biz.big', ownerId, businessId: brandId, status: 'parsed',
      text: bigText, sha256: 'acc9d8429f06a7ad244b5765316403bb0a3d51a94281cc4fb70b4ad4fa182273',
      refs: bigRefs,
    };
    const bigAllowed = digest.allowedRefsFor(bigMat);
    const bigRefChars = bigAllowed.reduce((s, r) => s + r.ref.length + r.materialId.length + r.sha256.length + r.text.length, 0);
    check('M5 sublimits each within cap (source<120000, refChars<20000, 250 refs)',
      bigText.length < 120000 && bigRefChars < 20000 && bigAllowed.length === 250,
      'preflight not satisfied: source=' + bigText.length + ' refChars=' + bigRefChars);
    const calls = [];
    const prov = stubProvider(calls, envReply('x', buildEnvelope({})));
    let threw = null;
    try {
      await digest.createDigest({
        dataDir, ownerId, businessId: brandId, materialIds: ['op.biz.big'], mode: 'questions',
        materialsStore: singleMaterialStore(bigMat), agentaus: prov,
      });
    } catch (e) { threw = e; }
    check('M5 oversized selected-mode input rejected SOURCE_TOO_LARGE (kind total)',
      threw && threw.code === 'SOURCE_TOO_LARGE' && threw.detail && threw.detail.kind === 'total',
      (threw && JSON.stringify(threw.detail)) || (threw && threw.code) || 'did not throw');
    check('M5 oversized total exceeds the TOTAL cap',
      threw && threw.detail && threw.detail.actual > threw.detail.limit,
      (threw && threw.detail) ? JSON.stringify(threw.detail) : 'no detail');
    check('M5 oversized selected-mode input => ZERO provider calls',
      calls.length === 0, 'calls=' + calls.length);
  }
  // Individual-REF oversize stays distinct: kind 'refs' not 'total'.
  {
    const hugeRefText = 'z'.repeat(25000); // exceeds MAX_REF_CHARS (20000)
    const hugeMat = {
      id: 'op.biz.huge', ownerId, businessId: brandId, status: 'parsed',
      text: 'small text', sha256: 'dddd',
      refs: [{ line: 1, text: hugeRefText }],
    };
    const calls = [];
    const prov = stubProvider(calls, envReply('x', buildEnvelope({})));
    let threw = null;
    try {
      await digest.createDigest({
        dataDir, ownerId, businessId: brandId, materialIds: ['op.biz.huge'], mode: 'actions',
        materialsStore: singleMaterialStore(hugeMat), agentaus: prov,
      });
    } catch (e) { threw = e; }
    check('M5b individual-ref oversize -> SOURCE_TOO_LARGE kind refs',
      threw && threw.code === 'SOURCE_TOO_LARGE' && threw.detail && threw.detail.kind === 'refs',
      (threw && threw.detail) ? JSON.stringify(threw.detail) : (threw && threw.code) || 'did not throw');
    check('M5b individual-ref oversize => ZERO provider calls',
      calls.length === 0, 'calls=' + calls.length);
  }

  // ---- 6. Immutable records: input/mode/output/list/reopen unchanged, old records ----
  // The ACTIONS digest was created in the M2 block above; the ACTUAL captured
  // provider opts (m2CapturedSystem/m2CapturedUser) for that SAME digest ID
  // (m2DigestId) are compared here so we prove the persisted and reopened input
  // matches EXACTLY what was sent to the provider.
  {
    const listAll = await digest.listDigests({ dataDir, ownerId, businessId: brandId });
    check('M6 listDigests exposes mode + counts',
      Boolean(m2DigestId) && listAll.some((d) => d.id === m2DigestId && d.mode === 'actions'),
      JSON.stringify(listAll.map((d) => d.id + ':' + d.mode)));
    // Target the EXACT M2 digest ID — NOT a guessed first actions-mode match, since
    // later actions-mode records (M2b) also have mode=actions.
    const fpath = path.join(dataDir, 'digests', ownerId, brandId, m2DigestId, 'data.json');
    const before = fs.readFileSync(fpath, 'utf8');
    const got = await digest.getDigest({ dataDir, ownerId, businessId: brandId, digestId: m2DigestId });
    const after = fs.readFileSync(fpath, 'utf8');
    const inputSame = Boolean(got && got.input) &&
      got.input.mode === 'actions' &&
      got.input.materialIds.length === 1 && got.input.materialIds[0] === matId &&
      got.input.system === m2CapturedSystem &&
      got.input.user === m2CapturedUser &&
      got.id === m2DigestId;
    check('M6 exact captured input (system+user) persists and reopens for SAME digest',
      inputSame,
      'input mismatch: gotID=' + (got && got.id) + ' expectedID=' + m2DigestId +
      ' systemEq=' + (got && got.input && got.input.system === m2CapturedSystem) +
      ' userEq=' + (got && got.input && got.input.user === m2CapturedUser));
    check('M6 getDigest reopens record without rewriting bytes',
      Boolean(got) && got.id === m2DigestId && got.mode === 'actions' && got.actionItems.length >= 1 && before === after,
      'bytes changed or record missing');
  }
  // Old-record compatibility: a legacy bare-CANDIDATES record with NO mode field
  // reads back with mode defaulting to 'summary' and its candidates intact, and
  // parseCandidates still parses old bare arrays independently of the new envelope.
  {
    // Direct legacy parser compatibility (separate from new workflow).
    const oldReply = 'Summary: old\nCANDIDATES:\n[{"fact":"old fact","materialId":"' + matId + '","sha256":"' + sha + '","ref":"L1"}]';
    const oldParsed = digest.parseCandidates(oldReply);
    check('M6 legacy parseCandidates still parses bare CANDIDATES array',
      oldParsed.ok === true && Array.isArray(oldParsed.candidates) && oldParsed.candidates[0].fact === 'old fact',
      JSON.stringify(oldParsed).slice(0, 120));
    // Simulate an OLD saved record (no mode field) written directly into the unique
    // tmp dataDir: must list with mode 'summary' and read back unchanged.
    const oldRec = {
      id: 'op.biz.99', kind: 'digest', ownerId, businessId: brandId,
      materialIds: [matId], status: 'draft',
      summary: 'legacy summary', candidates: [{ id: 'op.biz.99.c1', fact: 'legacy fact' }],
      actionItems: [], questions: [], createdAt: '2026-01-01T00:00:00.000Z',
    };
    const oldDir = path.join(dataDir, 'digests', ownerId, brandId, 'op.biz.99');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'data.json'), JSON.stringify(oldRec, null, 2), 'utf8');
    const oldBytes = fs.readFileSync(path.join(oldDir, 'data.json'), 'utf8');
    const oldList = await digest.listDigests({ dataDir, ownerId, businessId: brandId });
    const oldEntry = oldList.find((d) => d.id === 'op.biz.99');
    const oldGet = await digest.getDigest({ dataDir, ownerId, businessId: brandId, digestId: 'op.biz.99' });
    check('M6 old record lists with mode default summary',
      Boolean(oldEntry) && oldEntry.mode === 'summary' && oldEntry.candidateCount === 1,
      JSON.stringify(oldEntry));
    check('M6 old record reads intact without rewriting bytes',
      Boolean(oldGet) && oldGet.mode === undefined && oldGet.candidates[0].fact === 'legacy fact' &&
      fs.readFileSync(path.join(oldDir, 'data.json'), 'utf8') === oldBytes,
      'old record changed or mode force-written');
  }

  // ---- 7. Failed parse/citation cases save NO digest ----------------------------
  // ---- 7. Failed parse/citation cases save NO digest ----------------------------
  {
    // Capture the EXACT saved-ID set plus every record's raw data.json bytes BEFORE
    // the failed parse/citation cases run, then compare EXACTLY AFTER. This does
    // NOT guess a count and does NOT exclude any successful mode: it preserves the
    // successful M3 questions record and any other genuinely-saved digests.
    const listBefore = await digest.listDigests({ dataDir, ownerId, businessId: brandId });
    const idsBefore = listBefore.map((d) => d.id).sort();
    const bytesBefore = {};
    for (const id of idsBefore) {
      const p = path.join(dataDir, 'digests', ownerId, brandId, id, 'data.json');
      bytesBefore[id] = fs.readFileSync(p, 'utf8');
    }
    const callA = [];
    const provA = stubProvider(callA, 'Summary: bare no envelope');
    const rA = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'actions',
      materialsStore: store, agentaus: provA,
    });
    const callB = [];
    const provB = stubProvider(callB, envReply('S', buildEnvelope({ candidates: [{ fact: '', materialId: matId, sha256: sha, ref: 'L3' }], actionItems: [], questions: [] })));
    const rB = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'summary',
      materialsStore: store, agentaus: provB,
    });
    const callC = [];
    const provC = stubProvider(callC, envReply('A', buildEnvelope({ candidates: [], actionItems: [{ action: '', materialId: matId, sha256: sha, ref: 'L3' }], questions: [] })));
    const rC = await digest.createDigest({
      dataDir, ownerId, businessId: brandId, materialIds: [matId], mode: 'actions',
      materialsStore: store, agentaus: provC,
    });
    check('M7 parse-failure case failed with MALFORMED_RESULT',
      rA.ok === false && rA.code === 'MALFORMED_RESULT', (rA.code || '') + ' ' + (rA.message || '').slice(0, 60));
    check('M7 candidate-failure case failed EMPTY_CANDIDATE_FACT',
      rB.ok === false && rB.code === 'EMPTY_CANDIDATE_FACT', (rB.code || '') + ' ' + (rB.message || '').slice(0, 60));
    check('M7 action-failure case failed EMPTY_MODE_ITEM',
      rC.ok === false && rC.code === 'EMPTY_MODE_ITEM', (rC.code || '') + ' ' + (rC.message || '').slice(0, 60));
    // The three FAILED cases must add NOTHING: exact same saved-ID set, and every
    // record byte-for-byte unchanged (no partial write, no rewritten output). The
    // successful M3 questions record is part of idsBefore and is preserved.
    const listAfter = await digest.listDigests({ dataDir, ownerId, businessId: brandId });
    const idsAfter = listAfter.map((d) => d.id).sort();
    let bytesSame = idsAfter.length === idsBefore.length;
    for (const id of idsAfter) {
      const p = path.join(dataDir, 'digests', ownerId, brandId, id, 'data.json');
      bytesSame = bytesSame && bytesBefore[id] !== undefined &&
        fs.readFileSync(p, 'utf8') === bytesBefore[id];
    }
    check('M7 failed parse/citation cases persisted NO extra digest (same saved-ID set)',
      JSON.stringify(idsAfter) === JSON.stringify(idsBefore),
      'before=' + JSON.stringify(idsBefore) + ' after=' + JSON.stringify(idsAfter));
    check('M7 failed cases left every record byte-for-byte immutable',
      bytesSame, 'byte drift in some saved digest');
  }

  console.log('\nRESULTS: PASS=' + pass + ' FAIL=' + fail);
  return fail === 0;
}

main().then((ok) => {
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  process.exit(ok ? 0 : 1);
}).catch((e) => {
  console.error('TEST_CRASH', e);
  try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (x) {}
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (x) {}
  process.exit(1);
});

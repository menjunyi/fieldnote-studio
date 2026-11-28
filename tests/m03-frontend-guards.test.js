'use strict';
// M-03 frontend regression: brand/session stale-response isolation + detail
// reset + refs/hash rendering + upload-control reset. DOM-stubbed behavioural
// test of the material functions in public/app.js. No server, no data/AI.
//
// Scenarios:
//   1. loadMaterials A -> switch to B before A resolves: A's stale list never
//      paints into B's list/materials state.
//   2. openMaterial A, switch to B before resolve: stale detail never paints,
//      lastMaterial not stashed across brands.
//   3. uploadMaterial for A, switch to B mid-read (FileReader actually fires):
//      POST body uses captured brand A (never current B); stale A upload result
//      neither paints B status nor unshifts into B's list; B's upload button is
//      usable (enabled) after the stale callback is ignored.
//   4. clearBrandUI (logout/login boundary) resets list, detail, hash, refs,
//      metadata, upload status, file input and re-enables the upload button.
//   5. valid open renders real id/filename/status/type/size/createdAt/hash/full
//      text + stored refs with page/line locations.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

function makeEl() {
  return {
    innerHTML: '', textContent: '', children: [], value: '',
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    appendChild(c) { this.children.push(c); },
    setAttribute() {},
    addEventListener() {},
    checked: false,
  };
}

// All element IDs referenced in public/app.js so the module's `el = {...}` init
// resolves every lookup via document.getElementById.
const EL_IDS = [
  'auth-view', 'workspace-view', 'account-menu', 'actor-email', 'actor-role',
  'logout-btn', 'tab-login', 'tab-register', 'login-form', 'register-form',
  'login-email', 'login-password', 'forgot-link', 'resend-link', 'reg-name',
  'reg-email', 'reg-password', 'brand-list', 'new-brand-name', 'create-brand-btn',
  'brand-detail', 'detail-title', 'fact-list', 'fact-key', 'fact-value',
  'fact-confirmed', 'fact-note', 'save-fact-btn', 'lang-toggle', 'reply-question',
  'reply-generate-btn', 'reply-result', 'reply-text', 'reply-revise-btn',
  'reply-copy-btn', 'reply-history', 'reply-history-list', 'reply-guidance',
  'material-file', 'material-upload-btn', 'material-upload-status', 'material-list',
  'material-list-body', 'material-detail', 'material-detail-title',
  'material-detail-text', 'material-detail-meta', 'material-detail-hash',
  'material-detail-refs', 'toast',
];

function makeCtx() {
  const ctx = {};
  EL_IDS.forEach((id) => { ctx[id] = makeEl(); });
  // Upload button must support the element stub's methods (addEventListener) too;
  // only pin disabled=false so tests control it explicitly.
  ctx['material-upload-btn'] = Object.assign(makeEl(), { disabled: false });
  return ctx;
}

// public/app.js is an IIFE: `(function () { ... })();`. For the sandbox we strip
// the outer wrapper so its declarations land in OUR IIFE scope and can be returned.
let appSrc = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
appSrc = appSrc
  .replace(/^\s*\/\*[\s\S]*?\*\//, '')            // leading block comment
  .replace(/^\(function\s*\(\)\s*\{/, '')          // opening IIFE
  .replace(/\}\)\(\);\s*$/, '');                   // closing IIFE

function instantiate(apiImpl) {
  const ctx = makeCtx();
  const document = {
    getElementById(id) { return ctx[id] || (ctx[id] = makeEl()); },
    createElement() { return makeEl(); },
    querySelectorAll() { return []; },
  };
  const sandbox = `
    (function(){
      const api = apiImpl;
      const document = documentStub;
      let current = null;
      let materials = [];
      let lastMaterial = null;
      let lastReply = null;
      let actor = null;
      let brands = [];
      let lang = 'zh';
      let materialTmpDir = null;
      let viewGen = 0;
      function t(k){ return ({materialParsed:'Parsed',materialFailed:'Failed',materialUnsupported:'Unsupported',materialEmpty:'Empty',materialTooLarge:'Too large',noMaterials:'No materials',factCount:(n)=>n+' facts',noHistory:'No history',confirmed:'Confirmed',awaiting:'Awaiting'}[k]) || k; }
      ${appSrc}
      return {
        selectBrand, loadMaterials, openMaterial, uploadMaterial, clearBrandUI,
        renderMaterialList,
        g_current(){ return current; }, set_current(v){ current = v; },
        g_materials(){ return materials; }, set_materials(v){ materials = v; },
        g_lastMaterial(){ return lastMaterial; }, set_lastMaterial(v){ lastMaterial = v; },
        g_viewGen(){ return viewGen; },
      };
    })()
  `;
  const fn = new Function('apiImpl', 'documentStub', sandbox);
  const out = fn(apiImpl, document);
  out.ctx = ctx;
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const refLocs = (refsEl) => refsEl.children.map((c) =>
  ((c.children && c.children[0]) || {}).textContent + ((c.children && c.children[1]) || {}).textContent
);

(async () => {
  const failures = [];
  const EL = (app, id) => app.ctx[id];

  // --- Scenario 1: loadMaterials A -> switch to B before A resolves -----------
  {
    const pending = [];
    const api = (pathname) => {
      if (pathname === '/api/materials/list/brandA') {
        return new Promise((resolve) => pending.push(() => resolve({ materials: [{ id: 'A.m.1', filename: 'a.txt', status: 'parsed', type: 'txt', size: 3 }] })));
      }
      if (pathname === '/api/materials/list/brandB') {
        return new Promise((resolve) => pending.push(() => resolve({ materials: [{ id: 'B.m.1', filename: 'b.txt', status: 'parsed', type: 'txt', size: 3 }] })));
      }
      return Promise.resolve({ materials: [], material: null });
    };
    const app = instantiate(api);
    app.set_current('brandA');
    app.loadMaterials();                 // deferred A-list request (pending[0])
    app.selectBrand('brandB');           // clearBrandUI bumps gen; B list deferred (pending[1])
    const resolveA = pending.shift();
    await resolveA();
    await sleep(10);
    if (app.g_materials().some((m) => m.filename === 'a.txt')) {
      failures.push('Scenario1: stale brand A list painted into brand B (materials)');
    }
    if (EL(app, 'material-list-body').children.some((c) => (c.children && c.children[0] && c.children[0].children[0] || {}).textContent === 'a.txt')) {
      failures.push('Scenario1: stale A row rendered into B list DOM');
    }
    const resolveB = pending.shift();
    await resolveB();
    await sleep(10);
    if (app.g_materials().some((m) => m.filename === 'a.txt')) {
      failures.push('Scenario1: stale A row leaked in after B resolved');
    }
    assert(app.g_materials().some((m) => m.filename === 'b.txt'), 'Scenario1: B list should have painted after its resolve');
  }

  // --- Scenario 2: openMaterial A, switch to B before resolve -----------------
  {
    const pending = [];
    const api = (pathname) => {
      if (pathname.startsWith('/api/materials/brandA/')) {
        return new Promise((resolve) => pending.push(() => resolve({ material: { id: 'A.m.1', filename: 'a.txt', status: 'parsed', type: 'txt', size: 9, createdAt: '2026-01-01T00:00:00Z', sha256: 'ab'.repeat(32), text: 'alpha body', refs: [{ page: 1, line: 2, text: 'alpha body' }] } })));
      }
      return Promise.resolve({ materials: [], material: null });
    };
    const app = instantiate(api);
    app.set_current('brandA');
    app.set_materials([{ id: 'A.m.1', filename: 'a.txt', status: 'parsed', type: 'txt', size: 9 }]);
    app.openMaterial('A.m.1');           // deferred
    app.selectBrand('brandB');           // switch away (clearBrandUI bumps gen)
    await pending[0]();
    await sleep(10);
    assert.strictEqual(app.g_lastMaterial(), null, 'Scenario2: stale open stashed lastMaterial across brands');
    if (EL(app, 'material-detail-title').textContent.includes('A.m.1') ||
        EL(app, 'material-detail-text').textContent.includes('alpha')) {
      failures.push('Scenario2: stale brand A detail painted after switch to B');
    }
  }

  // --- Scenario 3: upload for A, switch to B mid-read; destination captured ----
  //     FileReader.onload actually fires; stale A result must not paint B or
  //     unshift into B, and B's upload button must stay usable.
  {
    const sent = [];
    let resolveUpload = null;
    const api = (pathname, opts) => {
      if (pathname === '/api/materials/upload') {
        sent.push({ body: opts.body });
        return new Promise((resolve) => { resolveUpload = resolve; });
      }
      return Promise.resolve({ materials: [], material: null });
    };
    const app = instantiate(api);
    app.set_current('brandA');
    const realFR = global.FileReader;
    global.FileReader = function () {
      const self = this;
      this.result = 'data:application/octet-stream;base64,YWJzaA==';
      this.readAsDataURL = () => { setTimeout(() => self.onload && self.onload(), 0); };
      this.onload = null; this.onerror = null;
    };
    EL(app, 'material-file').files = [{ name: 'a.txt', size: 4 }];
    app.uploadMaterial();                // captures brandA; button disabled; read deferred
    assert.strictEqual(EL(app, 'material-upload-btn').disabled, true, 'Scenario3: upload button should be disabled during read');
    app.selectBrand('brandB');           // switch while read in flight -> clearBrandUI re-enables button
    assert.strictEqual(EL(app, 'material-upload-btn').disabled, false, 'Scenario3: after switching to B, B button must be re-enabled by clearBrandUI');
    await sleep(10);                     // FileReader.onload fires -> POST with captured brand
    assert.strictEqual(sent.length, 1, 'Scenario3: upload POST never fired');
    assert.strictEqual(sent[0].body.brandId, 'brandA', 'Scenario3: upload must use captured brand A, not current B');
    resolveUpload({ material: { id: 'A.m.2', filename: 'a.txt', status: 'parsed', type: 'txt', size: 4 } });
    await sleep(10);                     // stale A result resolves -> must be discarded
    assert.strictEqual(app.g_materials().length, 0, 'Scenario3: stale A upload unshifted into B list');
    assert.strictEqual(EL(app, 'material-upload-status').textContent, '', 'Scenario3: stale A upload painted B status');
    assert.strictEqual(EL(app, 'material-upload-btn').disabled, false, 'Scenario3: after stale A finally skipped, B button must remain enabled');
    global.FileReader = realFR;
  }

  // --- Scenario 4: clearBrandUI (logout/login boundary) resets all state -------
  {
    const app = instantiate(() => Promise.resolve({ materials: [], material: null }));
    app.set_lastMaterial({ id: 'X', filename: 'x.md', status: 'parsed', text: 'body' });
    app.set_materials([{ id: 'X', filename: 'x.md' }]);
    EL(app, 'material-detail-title').textContent = 'x.md · X — Parsed';
    EL(app, 'material-detail-text').textContent = 'body';
    EL(app, 'material-detail-hash').textContent = 'SHA-256: ab';
    EL(app, 'material-detail-meta').textContent = 'MD · 3 bytes · 2026-01-01';
    EL(app, 'material-detail-refs').innerHTML = '<div>old</div>';
    EL(app, 'material-list-body').innerHTML = '<div>row</div>';
    EL(app, 'material-upload-btn').disabled = true;
    EL(app, 'material-upload-status').textContent = 'Uploading a.txt';
    EL(app, 'material-file').value = 'C:\\fakepath\\a.txt';
    app.clearBrandUI();
    assert.strictEqual(app.g_lastMaterial(), null, 'Scenario4: lastMaterial not cleared');
    assert.strictEqual(app.g_materials().length, 0, 'Scenario4: materials not cleared');
    assert.strictEqual(EL(app, 'material-detail-title').textContent, '', 'Scenario4: detail title not cleared');
    assert.strictEqual(EL(app, 'material-detail-text').textContent, '', 'Scenario4: detail text not cleared');
    assert.strictEqual(EL(app, 'material-detail-hash').textContent, '', 'Scenario4: detail hash not cleared');
    assert.strictEqual(EL(app, 'material-detail-meta').textContent, '', 'Scenario4: detail meta not cleared');
    assert.strictEqual(EL(app, 'material-detail-refs').innerHTML, '', 'Scenario4: refs not cleared');
    assert.strictEqual(EL(app, 'material-list-body').innerHTML, '', 'Scenario4: list not cleared');
    assert.strictEqual(EL(app, 'material-upload-btn').disabled, false, 'Scenario4: upload button not re-enabled');
    assert.strictEqual(EL(app, 'material-upload-status').textContent, '', 'Scenario4: upload status not cleared');
    assert.strictEqual(EL(app, 'material-file').value, '', 'Scenario4: file input not cleared');
    const genAfter = app.g_viewGen();
    app.clearBrandUI();
    assert(app.g_viewGen() > genAfter, 'Scenario4: clearBrandUI must bump viewGen each call');
  }

  // --- Scenario 5: valid open renders real identity/hash/full text + refs ------
  {
    const api = () => Promise.resolve({ material: { id: 'A.m.9', filename: 'b.md', status: 'parsed', type: 'md', size: 12, createdAt: '2026-01-02T03:04:05Z', sha256: 'c'.repeat(64), text: 'line1\nline2', refs: [{ page: 1, line: 1, text: 'line1' }, { page: 1, line: 2, text: 'line2' }] } });
    const app = instantiate(api);
    app.set_current('brandA');
    app.set_materials([{ id: 'A.m.9', filename: 'b.md', status: 'parsed', type: 'md', size: 12 }]);
    app.openMaterial('A.m.9');
    await sleep(10);
    const title = EL(app, 'material-detail-title').textContent;
    assert(title.includes('A.m.9'), 'Scenario5: detail must show real material id');
    assert(title.includes('b.md'), 'Scenario5: detail must show real filename');
    assert(title.includes('Parsed'), 'Scenario5: detail must show status');
    const meta = EL(app, 'material-detail-meta').textContent;
    assert(meta.includes('MD') && meta.includes('12 bytes'), 'Scenario5: meta must show type+size');
    assert(meta.includes('2026-01-02T03:04:05Z'), 'Scenario5: meta must show createdAt');
    assert(EL(app, 'material-detail-hash').textContent.startsWith('SHA-256: ') && EL(app, 'material-detail-hash').textContent.includes('ccc'), 'Scenario5: hash must render');
    assert.strictEqual(EL(app, 'material-detail-text').textContent, 'line1\nline2', 'Scenario5: full text must render');
    const refs = refLocs(EL(app, 'material-detail-refs'));
    assert.strictEqual(refs.length, 2, 'Scenario5: expected 2 stored refs');
    assert(refs[0].includes('[p1 L1]') && refs[0].includes('line1'), 'Scenario5: ref1 loc/text');
    assert(refs[1].includes('[p1 L2]') && refs[1].includes('line2'), 'Scenario5: ref2 loc/text');
    assert.strictEqual(app.g_lastMaterial().id, 'A.m.9', 'Scenario5: lastMaterial must hold the real record');
  }

  if (failures.length) {
    console.error('M03 frontend guards FAILED:\n - ' + failures.join('\n - '));
    process.exit(1);
  }
  console.log('M03 frontend guards: ALL CHECKS PASSED (delayed A->B, logout/login reset, upload-capture + control reset, refs/hash render)');
})().catch((e) => { console.error('M03 frontend guards FAILED:', e); process.exit(1); });

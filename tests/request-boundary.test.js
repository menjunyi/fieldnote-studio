'use strict';
// Request-boundary acceptance test (temporary Unix-domain socket + temp data).
// Runs the real HTTP server via createApp({noListen:true}), attaches it to a
// unique temporary Unix socket, and exercises every boundary rule over real
// HTTP. No AI, no production port/data. Exits nonzero on any failure.
const http = require('http');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ---- Isolation: create a UNIQUE temp root and point NEXORA_DATA_DIR at a
// data subdirectory INSIDE it BEFORE requiring the app, so the server never
// resolves to - or reads from - the authoritative/workspace data dirs. ----
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-rb-root-'));
const dataDir = path.join(tmpRoot, 'data');
fs.mkdirSync(dataDir, { recursive: true });
process.env.NEXORA_DATA_DIR = dataDir;

// Forbid any provider request from this standalone test process: clear the
// gateway/credentials the server-side AI lib would otherwise read. The test
// never invokes AI and never mocks a result; provider calls must not occur.
delete process.env.AGENTAUS_BASE_URL;
delete process.env.AGENTAUS_API_KEY;

const { createApp } = require('../app/server');

const authoritative = '/home/agentau/.local/share/nexora-agentau/data';
const workspaceData = path.join(__dirname, '..', 'data');
// resolvedData is asserted AFTER createApp() from the actual returned store;
// these strings are the protected dirs the store must NOT collide with.
console.log('TEST_ISOLATION: tmpRoot=' + tmpRoot + ' dataDir=' + dataDir);

const sockPath = path.join(os.tmpdir(), `nx-rb-${process.pid}-${Date.now()}.sock`);

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; console.log('FAIL: ' + name + (detail ? ' => ' + detail : '')); }
}

// Minimal HTTP client over the Unix socket using Node's http.request socketPath.
function doReq(method, reqPath, { host, origin, headers = {}, body = null, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const h = { ...headers };
    if (host !== undefined) h['Host'] = host;
    if (origin !== undefined) h['Origin'] = origin;
    if (body !== null) h['Content-Length'] = Buffer.byteLength(body);
    const req = http.request({
      method,
      path: reqPath,
      socketPath: sockPath,
      headers: h,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers });
      });
    });
    req.on('error', (e) => reject(e));
    if (timeoutMs) req.setTimeout ? req.setTimeout(timeoutMs) : null;
    const t = setTimeout(() => { req.destroy(); reject(new Error('timeout')); }, timeoutMs);
    req.on('close', () => clearTimeout(t));
    if (body !== null) req.write(body);
    req.end();
  });
}

async function main() {
  const { server, store } = createApp({ noListen: true });
  // Assert the ACTUAL returned store resolves inside the unique tmpRoot and
  // equals the newly configured dataDir (not just the env text).
  const sdir = store.dir || '';
  const sfile = store.file || '';
  if (!sdir.startsWith(tmpRoot + path.sep)) {
    throw new Error('store.dir not inside tmpRoot: ' + sdir);
  }
  if (sdir !== dataDir) {
    throw new Error('store.dir !== configured dataDir (' + dataDir + '): ' + sdir);
  }
  if (!sfile.startsWith(dataDir + path.sep) && sfile !== path.join(dataDir, 'db.json')) {
    throw new Error('store.file not inside dataDir: ' + sfile);
  }
  if (sdir === authoritative || sdir === workspaceData) {
    throw new Error('store.dir collides with protected data: ' + sdir);
  }
  console.log('TEST_ISOLATION: store.dir=' + sdir + ' store.file=' + sfile);
  await new Promise((resolve) => server.listen(sockPath, resolve));

  const HOST = '127.0.0.1:4327';
  const GO = `http://${HOST}`; // full browser Origin


  try {
    // ---- 0. health with valid Host (GET only checks Host) ----
    const h = await doReq('GET', '/health', { host: HOST });
    check('health with valid Host 200', h.status === 200, h.status);

    // ---- 1. invalid Host rejected (GET) ----
    const badHost = await doReq('GET', '/health', { host: 'evil.example.com:80' });
    check('GET invalid Host 403', badHost.status === 403, badHost.status);

    // ---- 2. register with valid Host + full Origin + JSON charset -> 201 ----
    const reg = await doReq('POST', '/api/auth/register', {
      host: HOST, origin: GO,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ email: 'rb-u@test.com', password: 'password123', name: 'RB User' }),
    });
    check('register valid Host+Origin+charset JSON 201', reg.status === 201, reg.status + ' ' + reg.body.slice(0, 120));
    // Set-Cookie is an ARRAY in Node's http module - normalise before matching the dedicated cookie.
    const setCookies = (() => {
      const sc = reg.headers['set-cookie'];
      return Array.isArray(sc) ? sc : (sc === undefined ? [] : [sc]);
    })();
    const cookieLine = setCookies.find((c) => c.includes('nexora_agentau_sid='));
    const cookieMatch = cookieLine ? cookieLine.match(/nexora_agentau_sid=([^;]+)/) : null;
    const sid = cookieMatch ? cookieMatch[1] : '';

    // ---- 3. missing Origin on POST -> 403 ----
    const noOrigin = await doReq('POST', '/api/auth/register', {
      host: HOST,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'x@y.com', password: 'password123' }),
    });
    check('POST missing Origin 403', noOrigin.status === 403, noOrigin.status);

    // ---- 4. cross-pair: Host=127.0.0.1 but Origin=http://localhost:4327 -> 403 ----
    const cross = await doReq('POST', '/api/auth/register', {
      host: HOST, origin: 'http://localhost:4327',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'x@y.com', password: 'password123' }),
    });
    check('cross-pair (Host127/Originlocalhost) 403', cross.status === 403, cross.status);

    // ---- 5. mismatched Origin (http://127.0.0.1:9999) -> 403 ----
    const mismatch = await doReq('POST', '/api/auth/register', {
      host: HOST, origin: 'http://127.0.0.1:9999',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'x@y.com', password: 'password123' }),
    });
    check('mismatched Origin port 403', mismatch.status === 403, mismatch.status);

    // ---- 6. non-JSON content type (valid host/origin) -> 415 ----
    const nonJson = await doReq('POST', '/api/auth/register', {
      host: HOST, origin: GO,
      headers: { 'Content-Type': 'text/plain' },
      body: 'hello',
    });
    check('non-JSON content-type 415', nonJson.status === 415, nonJson.status);

    // ---- 7. JSON but malformed -> 400 ----
    const badJson = await doReq('POST', '/api/auth/register', {
      host: HOST, origin: GO,
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: '{"email": "oops',
    });
    check('malformed JSON 400', badJson.status === 400, badJson.status);

    // ---- 8. login (valid boundary) to get a session cookie ----
    const login = await doReq('POST', '/api/auth/login', {
      host: HOST, origin: GO,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'rb-u@test.com', password: 'password123' }),
    });
    check('login valid 200', login.status === 200, login.status);
    // Set-Cookie is an ARRAY - normalise before reading the dedicated cookie.
    const loginCookies = (() => {
      const sc = login.headers['set-cookie'];
      return Array.isArray(sc) ? sc : (sc === undefined ? [] : [sc]);
    })();
    const loginLine = loginCookies.find((c) => c.includes('nexora_agentau_sid='));
    const authCookie = loginLine ? loginLine.match(/nexora_agentau_sid=([^;]+)/)[1] : sid;

    // ---- 9. create owned brand ----
    const biz = await doReq('POST', '/api/business', {
      host: HOST, origin: GO,
      headers: { 'Content-Type': 'application/json', Cookie: `nexora_agentau_sid=${authCookie}` },
      body: JSON.stringify({ name: 'RB Corp' }),
    });
    check('create owned brand 201', biz.status === 201, biz.status + ' ' + biz.body.slice(0, 150));
    let brandId = '';
    try { brandId = JSON.parse(biz.body).business.id; } catch (e) {}

    // ---- 10. maximal valid upload: true 20*1024*1024 byte ASCII TXT (base64) -> 201 + persisted readback ----
    const raw = Buffer.alloc(20 * 1024 * 1024).fill(0x61); // 'a' ASCII
    const b64 = raw.toString('base64');
    const up = JSON.stringify({ brandId, filename: 'max20.txt', content: b64 });
    check('20MiB source JSON body size sanity (< 32MiB total cap)', Buffer.byteLength(up) < 32 * 1024 * 1024, String(Buffer.byteLength(up)));
    const upload = await doReq('POST', '/api/materials/upload', {
      host: HOST, origin: GO,
      headers: { 'Content-Type': 'application/json', Cookie: `nexora_agentau_sid=${authCookie}` },
      body: up, timeoutMs: 60000,
    });
    check('20MiB upload 201 (limit not silently shrunk)', upload.status === 201, upload.status + ' ' + upload.body.slice(0, 200));
    let materialId = '';
    try { materialId = JSON.parse(upload.body).material.id; } catch (e) {}
    check('upload returns material with real id', typeof materialId === 'string' && materialId.length > 0, materialId);
    // persisted readback: material detail returns size == 20MiB
    const detail = await doReq('GET', `/api/materials/${brandId}/${materialId}`, {
      host: HOST,
      headers: { Cookie: `nexora_agentau_sid=${authCookie}` },
    });
    let det = {};
    try { det = JSON.parse(detail.body).material || {}; } catch (e) {}
    check('persisted material readback size == 20971520', detail.status === 200 && det.size === 20 * 1024 * 1024, detail.status + ' size=' + det.size);

    // ---- 11. streamed body above total JSON cap -> 413 (build > 32MiB) ----
    const bigRaw = Buffer.alloc(27 * 1024 * 1024).fill(0x63); // 27MiB -> base64 36MiB > 32MiB cap
    const bigJson = JSON.stringify({ brandId, filename: 'x.txt', content: bigRaw.toString('base64') });
    const tooBig = await doReq('POST', '/api/materials/upload', {
      host: HOST, origin: GO,
      headers: { 'Content-Type': 'application/json', Cookie: `nexora_agentau_sid=${authCookie}` },
      body: bigJson, timeoutMs: 60000,
    });
    check('streamed body above total cap 413', tooBig.status === 413, tooBig.status + ' ' + tooBig.body.slice(0, 100));

    // ---- 12. malformed percent-encoded cookie -> 401, no crash ----
    const mal = await doReq('GET', '/api/auth/me', {
      host: HOST,
      headers: { Cookie: 'nexora_agentau_sid=%ZZ-broken%' },
    });
    check('malformed cookie 401', mal.status === 401, mal.status + ' ' + mal.body.slice(0, 100));

    // ---- 13. subsequent healthy request still works ----
    const after = await doReq('GET', '/api/auth/me', {
      host: HOST,
      headers: { Cookie: `nexora_agentau_sid=${authCookie}` },
    });
    check('healthy request after all rejections 200', after.status === 200, after.status);

    console.log('\nRESULTS: PASS=' + pass + ' FAIL=' + fail);
  } finally {
    try { server.close(); } catch (e) {}
    try { fs.rmSync(sockPath, { force: true }); } catch (e) {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (e) {}
  }
  process.exit(fail === 0 ? 0 : 1);
}

main().catch((e) => { console.error('TEST_CRASH', e); try { fs.rmSync(sockPath, { force: true }); } catch (x) {} try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch (x) {} process.exit(1); });

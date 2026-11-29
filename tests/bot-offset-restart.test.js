'use strict';
// Offline tests for the persistent NEXT-offset cursor in lib/bot-transport.js.
// These tests use a REAL native Response fake for getUpdates (no network), a
// temporary runtime data dir, and exercise restart semantics: the in-memory
// seen set is fresh per pollOnce/startPolling, so cross-restart dedup relies
// entirely on the persisted nextOffset cursor.
//
// Security notes:
//   * No real Telegram API, no credentials, no service startup, no binding.
//   * loadToken() in the transport requires config.tokenFileConfigured() to
//     pass, so these tests call pollOnce/loadOffset/saveOffset directly with a
//     fake token value; they NEVER reach the network.
//   * The owner/group gates are preserved: pollOnce still routes through
//     gateUpdate / isOwnerGroupMention before accepting.
const t = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fsp = require('node:fs/promises');
const path = require('node:path');
const transport = require('../lib/bot-transport.js');

const OLD_OWNER_IDS = process.env.FIELDNOTE_TG_OWNER_IDS;
const ORIGINAL_FETCH = global.fetch;
const tmpDirs = [];

// Test-only owner allowlist so the private-owner gate accepts owner id 111.
process.env.FIELDNOTE_TG_OWNER_IDS = '111';

t.after(async () => {
  // Restore the ORIGINAL global.fetch (whenever a test forgot to) and owner env.
  global.fetch = ORIGINAL_FETCH;
  if (OLD_OWNER_IDS === undefined) delete process.env.FIELDNOTE_TG_OWNER_IDS;
  else process.env.FIELDNOTE_TG_OWNER_IDS = OLD_OWNER_IDS;
  // Remove every temp runtime dir collected during the run.
  await Promise.all(tmpDirs.splice(0).map((d) => fsp.rm(d, { recursive: true, force: true })));
});

async function tmpRuntime() {
  const p = await fsp.mkdtemp(path.join(os.tmpdir(), 'fs-offset-restart-'));
  tmpDirs.push(p);
  return p;
}

// A REAL native Response carrying a JSON body and ok/status.
function nativeResponse(body, status = 200, ok = true) {
  return new Response(JSON.stringify(body), { status: status, headers: { 'content-type': 'application/json' } });
}

// Build a valid private-owner update. The gate requires a canonical numeric
// owner id; the transport config exposes owner ids via gate.ownerIds(), so the
// test uses the same default allowlist mechanism the transport already uses.
function privateUpdate(id, { ownerId = 111, text = 'hello' } = {}) {
  return {
    update_id: id,
    message: {
      message_id: id + 1000,
      chat: { id: 222, type: 'private' },
      from: { id: ownerId },
      text,
    },
  };
}

// Monkey-patch global fetch ONLY for the duration of one getUpdates call so we
// can observe the exact query offset while returning a scripted native Response.
// The ORIGINAL global.fetch is restored (never deleted).
async function withFetch(fn) {
  const realFetch = global.fetch;
  try {
    global.fetch = fn;
    return await transport.pollOnce('fake-token', await tmpRuntime(), transport.createSeenSet());
  } finally {
    global.fetch = realFetch;
  }
}

// Extract the offset=N query param from a captured getUpdates URL.
function offsetOf(url) {
  const u = new URL(String(url));
  return Number(u.searchParams.get('offset'));
}

t.test('first accepted update 100 persists nextOffset 101 and queries with 101', async () => {
  const dir = await tmpRuntime();
  let calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    return nativeResponse({ ok: true, result: [privateUpdate(100)] });
  };
  try {
    const res = await transport.pollOnce('fake-token', dir, transport.createSeenSet());
    assert.equal(res.ok, true);
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].update.update_id, 100);
  } finally {
    delete global.fetch;
  }
  const after = await transport.loadOffset(dir);
  assert.equal(after.ok, true);
  assert.equal(after.offset, 101);
  const raw = JSON.parse(await fsp.readFile(path.join(dir, 'bot-transport', 'offset.json'), 'utf8'));
  assert.equal(raw.schemaVersion, 2);
  assert.equal(raw.nextOffset, 101);

  // Next poll with a FRESH seen set (simulates restart) must NOT reaccept 100
  // and must query offset=101.
  calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    return nativeResponse({ ok: true, result: [] }); // empty after 101
  };
  try {
    const res2 = await transport.pollOnce('fake-token', dir, transport.createSeenSet());
    assert.equal(res2.ok, true);
    assert.equal(res2.accepted.length, 0); // 100 below next 101, then empty page
  } finally {
    delete global.fetch;
  }
  // The fresh restart poll must have queried with offset=101.
  assert.equal(calls.length, 1);
  assert.equal(offsetOf(calls[0]), 101);
  // empty page must NOT advance the cursor beyond 101
  const after2 = await transport.loadOffset(dir);
  assert.equal(after2.offset, 101);
});

t.test('restart seen set does not reaccept 100 (skip ids below saved next)', async () => {
  const dir = await tmpRuntime();
  // Simulate a prior run that persisted nextOffset 101.
  const saved = await transport.saveOffset(dir, 101);
  assert.equal(saved.ok, true);
  let calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    // Upstream wrongly REPEATS stale id 100 after restart (below saved 101).
    return nativeResponse({ ok: true, result: [privateUpdate(100), privateUpdate(101)] });
  };
  try {
    const res = await transport.pollOnce('fake-token', dir, transport.createSeenSet());
    assert.equal(res.ok, true);
    // 100 is below saved next 101 -> skipped; 101 accepted once.
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].update.update_id, 101);
  } finally {
    delete global.fetch;
  }
  // Restart poll must query with offset=101 and then persist 102.
  assert.equal(calls.length, 1);
  assert.equal(offsetOf(calls[0]), 101);
  const after = await transport.loadOffset(dir);
  assert.equal(after.offset, 102);
});

t.test('next update 101 accepted once persists 102 and empty stays stable', async () => {
  const dir = await tmpRuntime();
  const saved = await transport.saveOffset(dir, 101);
  assert.equal(saved.ok, true);
  global.fetch = async () => nativeResponse({ ok: true, result: [privateUpdate(101)] });
  try {
    const res = await transport.pollOnce('fake-token', dir, transport.createSeenSet());
    assert.equal(res.ok, true);
    assert.equal(res.accepted.length, 1);
    assert.equal(res.accepted[0].update.update_id, 101);
  } finally {
    delete global.fetch;
  }
  const after = await transport.loadOffset(dir);
  assert.equal(after.offset, 102);

  // Restart with fresh seen; empty page must NOT advance beyond 102.
  global.fetch = async () => nativeResponse({ ok: true, result: [] });
  try {
    const res2 = await transport.pollOnce('fake-token', dir, transport.createSeenSet());
    assert.equal(res2.ok, true);
    assert.equal(res2.accepted.length, 0);
  } finally {
    delete global.fetch;
  }
  const after2 = await transport.loadOffset(dir);
  assert.equal(after2.offset, 102);
});

t.test('forbidden update still advances the cursor (offset = id + 1)', async () => {
  const dir = await tmpRuntime();
  // A non-owner private sender must be dropped by the gate but still advance.
  const stranger = privateUpdate(50, { ownerId: 999999 });
  global.fetch = async () => nativeResponse({ ok: true, result: [stranger] });
  try {
    const res = await transport.pollOnce('fake-token', dir, transport.createSeenSet());
    assert.equal(res.ok, true);
    assert.equal(res.accepted.length, 0);
  } finally {
    delete global.fetch;
  }
  const after = await transport.loadOffset(dir);
  assert.equal(after.ok, true);
  assert.equal(after.offset, 51);
});

t.test('failed persistence leaves seen set reusable (accept once on retry)', async () => {
  const dir = await tmpRuntime();
  const seen = transport.createSeenSet();
  // Deterministically inject a FIRST fsp.rename rejection using the SAME module
  // object the transport uses (lib/bot-transport requires fs/promises), then
  // restore rename in finally so later persistence succeeds.
  const realRename = fsp.rename;
  let renameCalls = 0;
  fsp.rename = async (...args) => {
    renameCalls += 1;
    if (renameCalls === 1) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' });
    return realRename(...args);
  };
  global.fetch = async () => nativeResponse({ ok: true, result: [privateUpdate(100)] });
  try {
    const res1 = await transport.pollOnce('fake-token', dir, seen);
    assert.equal(res1.ok, false);
    assert.equal(res1.kind, 'cursor_error');
  } finally {
    delete global.fetch;
    fsp.rename = realRename;
  }
  // Same seen set must STILL accept 100 once after persistence becomes possible.
  global.fetch = async () => nativeResponse({ ok: true, result: [privateUpdate(100)] });
  try {
    const res2 = await transport.pollOnce('fake-token', dir, seen);
    assert.equal(res2.ok, true);
    assert.equal(res2.accepted.length, 1);
    assert.equal(res2.accepted[0].update.update_id, 100);
  } finally {
    delete global.fetch;
  }
  const after = await transport.loadOffset(dir);
  assert.equal(after.ok, true);
  assert.equal(after.offset, 101);
});

t.test('corrupt and legacy cursor fail closed BEFORE any network call', async () => {
  // Legacy v1 cursor (no schemaVersion) must be a hard error, never reset/replay.
  const dir1 = await tmpRuntime();
  await fsp.mkdir(path.join(dir1, 'bot-transport'), { recursive: true });
  await fsp.writeFile(path.join(dir1, 'bot-transport', 'offset.json'), JSON.stringify({ offset: 7, updatedAt: 'x' }), { mode: 0o600 });
  let network1 = 0;
  global.fetch = async () => { network1 += 1; return nativeResponse({ ok: true, result: [] }); };
  try {
    const res = await transport.pollOnce('fake-token', dir1, transport.createSeenSet());
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'cursor_error');
  } finally {
    delete global.fetch;
  }
  assert.equal(network1, 0); // MUST fail before getUpdates

  // v2 cursor with malformed/non-integer nextOffset must also fail closed.
  const dir2 = await tmpRuntime();
  await fsp.mkdir(path.join(dir2, 'bot-transport'), { recursive: true });
  await fsp.writeFile(path.join(dir2, 'bot-transport', 'offset.json'), JSON.stringify({ schemaVersion: 2, nextOffset: 'nope' }), { mode: 0o600 });
  let network2 = 0;
  global.fetch = async () => { network2 += 1; return nativeResponse({ ok: true, result: [] }); };
  try {
    const res = await transport.pollOnce('fake-token', dir2, transport.createSeenSet());
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'cursor_error');
  } finally {
    delete global.fetch;
  }
  assert.equal(network2, 0);

  // Unsafe (non safe-integer) cursor must fail closed.
  const dir3 = await tmpRuntime();
  await fsp.mkdir(path.join(dir3, 'bot-transport'), { recursive: true });
  await fsp.writeFile(path.join(dir3, 'bot-transport', 'offset.json'), JSON.stringify({ schemaVersion: 2, nextOffset: Number.MAX_SAFE_INTEGER + 10 }), { mode: 0o600 });
  let network3 = 0;
  global.fetch = async () => { network3 += 1; return nativeResponse({ ok: true, result: [] }); };
  try {
    const res = await transport.pollOnce('fake-token', dir3, transport.createSeenSet());
    assert.equal(res.ok, false);
    assert.equal(res.kind, 'cursor_error');
  } finally {
    delete global.fetch;
  }
  assert.equal(network3, 0);
});

t.test('saveOffset rejects unsafe cursor and ENOENT initial is allowed null', async () => {
  const dir = await tmpRuntime();
  const bad = await transport.saveOffset(dir, Number.MAX_SAFE_INTEGER + 5);
  assert.equal(bad.ok, false);
  // Initial ENOENT is allowed -> offset null (first poll starts from beginning).
  const initial = await transport.loadOffset(dir);
  assert.equal(initial.ok, true);
  assert.equal(initial.offset, null);
});

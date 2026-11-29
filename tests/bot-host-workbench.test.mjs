// tests/bot-host-workbench.test.mjs
// Node built-in test runner (node --test) exercising the real createHostWorker
// factory with a fake workbench client and a temporary runtime dir. No real
// Telegram, tokens, network, service start, or provider. Import must be
// side-effect free (no exit, no transport). Offline tests only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHostWorker } from '../scripts/fieldnote-telegram-host-worker.mjs';

// ---- Fake client -----------------------------------------------------------
// Minimal dependency-injected workbench client implementing the exact contract
// surface createHostWorker uses: createSession/configureSession/submitAndWait.
// Records every call for exact-key assertions.
function makeFakeClient({ submitResult, submitError } = {}) {
  const calls = { create: [], configure: [], submit: [] };
  let nextId = 0;
  const client = {
    calls,
    async createSession() {
      const id = 'sid-' + (++nextId) + '-1111-4111-8111-111111111111';
      const view = { id, status: 'idle', events: [], computerEnabled: false, browserEnabled: false };
      calls.create.push(view);
      return view;
    },
    async configureSession(args) {
      calls.configure.push(args);
      // Echo back a matching view (valid id + capabilities) like the real server.
      return { id: args.sessionId, status: 'idle', events: [], computerEnabled: args.computerEnabled, browserEnabled: args.browserEnabled };
    },
    async submitAndWait(args) {
      calls.submit.push(args);
      if (submitError) throw submitError;
      return submitResult || { status: 'completed_increment', summary: 'did the work', checks: [], artifacts: [], remaining: [] };
    },
  };
  return client;
}

// ---- Helpers ---------------------------------------------------------------
async function makeRuntimeDir(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fieldnote-host-test-'));
  t.after(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function privateCtx(senderId, text) {
  return { senderId: String(senderId), text, chatType: 'private', update: { message: { chat: { id: 0 } } }, replies: [], reply: async (txt) => { ctxPusher(senderId, txt); } };
}
function ctxPusher(key, txt) { /* replaced per test */ }

function makeCtx(senderId, text, over = {}) {
  const replies = [];
  const ctx = {
    senderId: String(senderId),
    text,
    chatType: over.chatType || 'private',
    update: { ...(Number.isSafeInteger(over.updateId) ? { update_id: over.updateId } : {}), message: { chat: { id: over.chatId || 0 } } },
    replies,
    async reply(txt) { replies.push(txt); },
  };
  return ctx;
}

function readSessions(runtimeData) {
  const raw = fs.readFileSync(path.join(runtimeData, 'host-worker', 'sessions.json'), 'utf8');
  return JSON.parse(raw);
}
function readMemory(runtimeData, senderId) {
  const p = path.join(runtimeData, 'host-worker', 'memory', String(senderId) + '.json');
  if (!fs.existsSync(p)) return { ok: false, notes: [] };
  const obj = JSON.parse(fs.readFileSync(p, 'utf8'));
  return { ok: true, notes: obj.notes || [] };
}

// ---------------------------------------------------------------------------
// Happy path: create -> configure -> submit -> reply with exact keys.
// ---------------------------------------------------------------------------
test('new private chat: creates, configures with exact keys, submits, replies summary', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient({ submitResult: { status: 'completed_increment', summary: 'did the work', checks: [], artifacts: [], remaining: [] } });
  const { onUpdate } = createHostWorker({ runtimeData, client });

  const ctx = makeCtx('9001', 'explain the m03 modes');
  const res = await onUpdate(ctx);

  assert.equal(res.ok, true);
  assert.equal(res.replyText, 'did the work');
  assert.equal(ctx.replies.length, 1);
  assert.equal(ctx.replies[0], 'did the work');

  // create -> configure -> submit ordering and exact argument shapes.
  assert.equal(client.calls.create.length, 1);
  assert.equal(client.calls.configure.length, 1);
  assert.deepEqual(client.calls.configure[0], { sessionId: client.calls.create[0].id, computerEnabled: true, browserEnabled: true });
  assert.equal(client.calls.submit.length, 1);
  const submit = client.calls.submit[0];
  assert.equal(submit.sessionId, client.calls.create[0].id);
  const marker = '--- Owner message (verbatim) ---\n';
  assert.ok(submit.message.includes(marker), 'static bridge instruction must be present');
  assert.equal(submit.message.slice(submit.message.indexOf(marker) + marker.length), 'explain the m03 modes');
  assert.equal(submit.computerEnabled, true);
  assert.equal(submit.browserEnabled, true);

  // Session persisted keyed by the private senderId only.
  const sessions = readSessions(runtimeData);
  assert.equal(sessions['9001'].sessionId, client.calls.create[0].id);
});

test('saved session is reused and re-configured, not re-created', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });

  const first = makeCtx('9001', 'hello one');
  const res1 = await onUpdate(first);
  assert.equal(res1.ok, true);
  const createdId = client.calls.create[0].id;

  // Second message: same owner -> reuse saved session; configure again; submit only.
  const second = makeCtx('9001', 'hello two');
  const res2 = await onUpdate(second);
  assert.equal(res2.ok, true);
  assert.equal(client.calls.create.length, 1, 'must not create a second session for the same private owner');
  assert.equal(client.calls.configure.length, 2, 'saved session is re-configured idempotently');
  assert.deepEqual(client.calls.configure[1], { sessionId: createdId, computerEnabled: true, browserEnabled: true });
  assert.equal(client.calls.submit.length, 2);
  assert.equal(client.calls.submit[1].sessionId, createdId);
});

// ---------------------------------------------------------------------------
// /forget: fresh configured session, clears ONLY that owner, keeps others.
// ---------------------------------------------------------------------------
test('/forget clears only this owner notes and starts a fresh configured session, preserving other owners', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });

  // Owner 9001 stores a note. /remember deliberately never calls the Harness.
  await onUpdate(makeCtx('9001', '/remember remember me'));
  assert.equal(readMemory(runtimeData, '9001').notes[0], 'remember me');

  // Owner 9002 stores a note. /remember also never calls the Harness.
  await onUpdate(makeCtx('9002', '/remember other note'));
  assert.deepEqual(readMemory(runtimeData, '9002').notes, ['other note']);
  // After TWO /remember commands: no session created, no submit.
  assert.equal(client.calls.create.length, 0, 'memory commands create no sessions');
  assert.equal(client.calls.submit.length, 0, 'memory commands never submit');

  // Owner 9002 submits a normal chat: create[0], submit[1].
  await onUpdate(makeCtx('9002', 'chat from owner 2'));
  assert.equal(client.calls.create.length, 1);
  const otherOwnerSession = client.calls.create[0].id;
  assert.equal(client.calls.submit.length, 1);
  assert.equal(client.calls.submit[0].sessionId, otherOwnerSession);

  // Owner 9001 forgets: notes cleared, FRESH session created & configured,
  // forget adds NO submit.
  const forget = makeCtx('9001', '/forget');
  const res = await onUpdate(forget);
  assert.equal(res.ok, true);
  assert.ok(res.replyText.includes('clean Harness session'));
  assert.equal(client.calls.create.length, 2, '/forget creates the fresh session as create[1]');
  assert.equal(client.calls.submit.length, 1, 'forget adds NO submit');
  const freshId = client.calls.create[1].id;
  // Fresh session must differ from the OTHER owner session (not just its own).
  assert.notEqual(freshId, otherOwnerSession);
  assert.deepEqual(client.calls.configure[client.calls.configure.length - 1], { sessionId: freshId, computerEnabled: true, browserEnabled: true });
  // Both saved mappings and both memory outcomes hold.
  assert.equal(readSessions(runtimeData)['9001'].sessionId, freshId);
  assert.equal(readSessions(runtimeData)['9002'].sessionId, otherOwnerSession, 'other owner session untouched');
  assert.ok(readMemory(runtimeData, '9001').notes.length === 0, '9001 notes cleared');
  assert.deepEqual(readMemory(runtimeData, '9002').notes, ['other note'], '9002 notes preserved');
});

test('/new-session replaces this owner Harness context and preserves private notes', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });

  await onUpdate(makeCtx('9001', '/remember keep my Fieldnote preferences'));
  await onUpdate(makeCtx('9001', 'first task'));
  const oldSessionId = readSessions(runtimeData)['9001'].sessionId;
  const submissionsBeforeReset = client.calls.submit.length;

  const result = await onUpdate(makeCtx('9001', '/new-session'));
  const newSessionId = readSessions(runtimeData)['9001'].sessionId;
  assert.equal(result.ok, true);
  assert.match(result.replyText, /fresh Harness session/i);
  assert.match(result.replyText, /notes were kept/i);
  assert.notEqual(newSessionId, oldSessionId);
  assert.equal(client.calls.submit.length, submissionsBeforeReset, '/new-session never submits to the Harness');
  assert.deepEqual(readMemory(runtimeData, '9001').notes, ['keep my Fieldnote preferences']);
  assert.deepEqual(client.calls.configure.at(-1), { sessionId: newSessionId, computerEnabled: true, browserEnabled: true });

  const memory = await onUpdate(makeCtx('9001', '/memory'));
  assert.match(memory.replyText, /keep my Fieldnote preferences/);
  await onUpdate(makeCtx('9001', 'question after reset'));
  assert.match(client.calls.submit.at(-1).message, /keep my Fieldnote preferences/);
  assert.equal(client.calls.submit.at(-1).sessionId, newSessionId);
});

// ---------------------------------------------------------------------------
// Private memory vs group: /remember notes only in owner context; group has no
// memory and group /memory is never handled locally.
// ---------------------------------------------------------------------------
test('private /remember notes are appended to the owner message context', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });

  await onUpdate(makeCtx('9001', '/remember keep this fact'));
  assert.equal(client.calls.submit.length, 0);

  const ctx = makeCtx('9001', 'what did I tell you');
  await onUpdate(ctx);
  assert.equal(client.calls.submit.length, 1);
  const msg = client.calls.submit[0].message;
  assert.ok(msg.includes('what did I tell you'));
  assert.ok(msg.includes('keep this fact'), 'private notes appended to own message');
});

test('group requests never get private notes (no group memory)', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });

  // Owner stores a private note in a private chat.
  await onUpdate(makeCtx('9001', '/remember secret project note'));

  // Same owner in a GROUP: message must NOT include the private note.
  const grp = makeCtx('9001', 'group question', { chatType: 'group', chatId: 777 });
  await onUpdate(grp);
  assert.equal(client.calls.submit.length, 1);
  assert.ok(!client.calls.submit[0].message.includes('secret project note'), 'group must not receive private notes');
  const marker = '--- Owner message (verbatim) ---\n';
  assert.ok(client.calls.submit[0].message.includes(marker), 'static bridge instruction must be present');
  assert.ok(client.calls.submit[0].message.includes('finish_turn.summary'), 'static bridge instruction mentions finish_turn.summary');
  assert.ok(client.calls.submit[0].message.includes('ENGLISH ONLY'), 'static bridge instruction requires English-only replies');
  assert.equal(client.calls.submit[0].message.slice(client.calls.submit[0].message.indexOf(marker) + marker.length), 'group question');
});

test('group /memory is not handled locally and is submitted to the harness instead', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });

  const grp = makeCtx('9001', '/memory', { chatType: 'supergroup', chatId: 42 });
  const res = await onUpdate(grp);
  assert.equal(client.calls.submit.length, 1, 'group /memory must forward to harness, not be handled locally');
  const marker = '--- Owner message (verbatim) ---\n';
  assert.ok(client.calls.submit[0].message.includes(marker), 'static bridge instruction must be present');
  assert.ok(client.calls.submit[0].message.includes('finish_turn.summary'), 'static bridge instruction mentions finish_turn.summary');
  assert.equal(client.calls.submit[0].message.slice(client.calls.submit[0].message.indexOf(marker) + marker.length), '/memory');
  assert.equal(res.ok, true);
});

// ---------------------------------------------------------------------------
// Group isolation: same owner in different chats gets separate sessions.
// ---------------------------------------------------------------------------
test('same owner in different group chats uses separate sessions', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });

  await onUpdate(makeCtx('9001', 'q1', { chatType: 'group', chatId: 10 }));
  await onUpdate(makeCtx('9001', 'q2', { chatType: 'group', chatId: 20 }));

  assert.equal(client.calls.create.length, 2, 'each owner+chat pair gets its own session');
  assert.equal(client.calls.submit.length, 2);
  const keys = Object.keys(readSessions(runtimeData)).sort();
  assert.deepEqual(keys, ['9001:10', '9001:20']);
  assert.equal(client.calls.submit[0].sessionId, client.calls.create[0].id);
  assert.equal(client.calls.submit[1].sessionId, client.calls.create[1].id);
});

// ---------------------------------------------------------------------------
// Timeout / uncertain: truthful public reply, no auto-resubmission.
// ---------------------------------------------------------------------------
test('submitAndWait timeout produces truthful not-confirmed reply and no retry', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const err = new Error('timeout');
  err.code = 'timeout';
  const client = makeFakeClient({ submitError: err });
  const { onUpdate } = createHostWorker({ runtimeData, client });

  const ctx = makeCtx('9001', 'do the big task');
  const res = await onUpdate(ctx);
  assert.equal(res.ok, false);
  assert.equal(res.outcome, 'not_confirmed');
  assert.equal(res.code, 'timeout');
  assert.ok(res.replyText.includes('could not be confirmed'));
  assert.ok(!res.replyText.includes('was submitted'), 'must not claim the message was accepted');
  assert.ok(res.replyText.includes('may still be running'));
  assert.ok(res.replyText.includes('not be re-submitted automatically'));
  assert.equal(client.calls.submit.length, 1, 'no automatic resubmission');
});

test('submitAndWait uncertain produces truthful not-confirmed reply and no retry', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const err = new Error('uncertain');
  err.code = 'uncertain';
  const client = makeFakeClient({ submitError: err });
  const { onUpdate } = createHostWorker({ runtimeData, client });

  const ctx = makeCtx('9001', 'do the big task');
  const res = await onUpdate(ctx);
  assert.equal(res.ok, false);
  assert.equal(res.outcome, 'not_confirmed');
  assert.equal(res.code, 'uncertain');
  assert.ok(res.replyText.includes('could not be confirmed'));
  assert.ok(!res.replyText.includes('was submitted'), 'uncertain must not claim accepted submission');
  assert.ok(res.replyText.includes('may still be running'));
  assert.ok(res.replyText.includes('not be re-submitted automatically'));
  assert.equal(client.calls.submit.length, 1);
});

// ---------------------------------------------------------------------------
// Configure failure: no chat is submitted.
// ---------------------------------------------------------------------------
test('configure failure prevents submission', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  client.configureSession = async () => { throw new Error('configure boom'); };
  const { onUpdate } = createHostWorker({ runtimeData, client });

  const ctx = makeCtx('9001', 'do something');
  const res = await onUpdate(ctx);
  assert.equal(res.ok, false);
  assert.equal(res.replyText, 'session_configure_failed');
  assert.ok(ctx.replies[0].includes('Nothing was submitted'));
  assert.equal(client.calls.submit.length, 0, 'no chat when configure fails');
  assert.equal(client.calls.create.length, 1);
});

// ---------------------------------------------------------------------------
// Blocked / needs_input summary preserved.
// ---------------------------------------------------------------------------
test('blocked completion summary is relayed truthfully', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient({ submitResult: { status: 'blocked', summary: 'I need more details before proceeding.', checks: [], artifacts: [], remaining: [] } });
  const { onUpdate } = createHostWorker({ runtimeData, client });

  const ctx = makeCtx('9001', 'do the deploy');
  const res = await onUpdate(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'blocked');
  assert.equal(res.replyText, 'I need more details before proceeding.');
  assert.equal(ctx.replies[0], 'I need more details before proceeding.');
});

test('needs_input completion summary is preserved', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient({ submitResult: { status: 'needs_input', summary: 'Which environment should I deploy to?', checks: [], artifacts: [], remaining: [] } });
  const { onUpdate } = createHostWorker({ runtimeData, client });

  const ctx = makeCtx('9001', 'deploy it');
  const res = await onUpdate(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'needs_input');
  assert.equal(res.replyText, 'Which environment should I deploy to?');
});

// ---------------------------------------------------------------------------
// Factory validation: rejects bad inputs (side-effect free).
// ---------------------------------------------------------------------------
test('createHostWorker rejects missing runtimeData', () => {
  assert.throws(() => createHostWorker({ runtimeData: '', client: makeFakeClient() }), /runtimeData is required/);
});

test('createHostWorker rejects a client missing the contract surface', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldnote-host-val-'));
  fs.rmSync(d, { recursive: true, force: true });
  assert.throws(() => createHostWorker({ runtimeData: d, client: {} }), /client with createSession\/configureSession\/submitAndWait/);
});

test('shared project memory is owner-managed in private chat and included in private Harness context', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });

  const add = await onUpdate(makeCtx('9001', '/project-memory add Confirmed facts drive support answers.'));
  assert.equal(add.ok, true);
  assert.match(add.replyText, /stored/i);
  assert.equal(client.calls.submit.length, 0, 'memory management never creates or submits a Harness task');

  const list = await onUpdate(makeCtx('9001', '/project-memory list'));
  assert.match(list.replyText, /Confirmed facts drive support answers\./);
  assert.match(list.replyText, /ID:/);

  const answer = await onUpdate(makeCtx('9001', 'How are support answers grounded?'));
  assert.equal(answer.ok, true);
  assert.match(client.calls.submit[0].message, /Shared Fieldnote project memory/);
  assert.match(client.calls.submit[0].message, /Confirmed facts drive support answers\./);

  const id = list.replyText.match(/ID: ([A-Za-z0-9_-]+)/)?.[1];
  assert.ok(id);
  const edit = await onUpdate(makeCtx('9001', '/project-memory edit ' + id + ' Support answers use confirmed business facts.'));
  assert.match(edit.replyText, /updated/i);
  const remove = await onUpdate(makeCtx('9001', '/project-memory remove ' + id));
  assert.match(remove.replyText, /removed/i);
  assert.equal(client.calls.submit.length, 1);
});

test('group requests get shared project memory but never private owner notes', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });
  await onUpdate(makeCtx('9001', '/remember PRIVATE owner note'));
  await onUpdate(makeCtx('9001', '/project-memory add Shared project fact about the help page.', { updateId: 501 }));

  const group = makeCtx('9001', 'What does the help page explain?', { chatType: 'group', chatId: 42, updateId: 502 });
  await onUpdate(group);
  const forwarded = client.calls.submit.at(-1).message;
  assert.match(forwarded, /Shared Fieldnote project memory/);
  assert.match(forwarded, /Shared project fact about the help page\./);
  assert.doesNotMatch(forwarded, /PRIVATE owner note/);
  assert.match(client.calls.submit.at(-1).sessionId, /sid-/);
});

test('group users cannot add, edit, or remove shared project memory', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });
  const ctx = makeCtx('9001', '/project-memory add must-not-be-saved', { chatType: 'supergroup', chatId: 42, updateId: 601 });
  const result = await onUpdate(ctx);
  assert.equal(result.ok, false);
  assert.match(result.replyText, /private chat/i);
  assert.equal(client.calls.submit.length, 0);
  const memory = await import('../lib/bot-shared-memory.js');
  assert.equal((await memory.readProjectFacts(runtimeData)).entries.length, 0);
});

test('private /invite returns a scannable startgroup QR when the public bot username is configured', async (t) => {
  const runtimeData = await makeRuntimeDir(t);
  const oldUsername = process.env.FIELDNOTE_TG_BOT_USERNAME;
  process.env.FIELDNOTE_TG_BOT_USERNAME = '@FieldnoteExampleBot';
  t.after(() => {
    if (oldUsername === undefined) delete process.env.FIELDNOTE_TG_BOT_USERNAME;
    else process.env.FIELDNOTE_TG_BOT_USERNAME = oldUsername;
  });
  const client = makeFakeClient();
  const { onUpdate } = createHostWorker({ runtimeData, client });
  const ctx = makeCtx('9001', '/invite');
  ctx.photos = [];
  ctx.replyPhoto = async (photo, options) => ctx.photos.push({ photo, options });
  const result = await onUpdate(ctx);
  assert.equal(result.ok, true);
  assert.equal(ctx.photos.length, 1);
  assert.deepEqual([...ctx.photos[0].photo.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
  assert.match(ctx.photos[0].options.caption, /https:\/\/t\.me\/fieldnoteexamplebot\?startgroup=true/);
  assert.equal(client.calls.submit.length, 0);
});

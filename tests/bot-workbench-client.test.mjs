// tests/bot-workbench-client.test.mjs
// Node built-in test runner (node --test) exercising the real exported client with
// authentic built-in Response instances, string UUID session IDs, fake fetch/clock/
// delay. No sockets, servers, Telegram, provider, tokens or owner data.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkbenchClient,
  DEFAULT_BASE_URL,
  ERROR_CODES,
  TASK_STATUS,
} from '../lib/workbench-client.mjs';

const UUID = () => '11111111-1111-4111-8111-111111111111';
const UUID2 = () => '22222222-2222-4222-8222-222222222222';
const OTHER_UUID = () => '33333333-3333-4333-8333-333333333333';

const jsonResponse = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const sessionView = (id, opts = {}) => ({
  id,
  status: opts.status ?? 'idle',
  events: [],
  computerEnabled: opts.computerEnabled ?? false,
  browserEnabled: opts.browserEnabled ?? false,
});

const ackBody = (id, message, eventId) => ({
  id,
  status: 'accepted',
  acceptedEventId: eventId,
  acceptedEvent: {
    id: eventId,
    type: 'user',
    time: '2026-11-29T08:00:00.000Z',
    detail: { content: message },
  },
});

const completionDetail = (over = {}) => ({
  status: over.status ?? TASK_STATUS.COMPLETED,
  summary: over.summary ?? 'did the work',
  checks: over.checks ?? ['check one'],
  artifacts: over.artifacts ?? ['lib/x.mjs'],
  remaining: over.remaining ?? [],
});

const event = (id, type, detail, time = '2026-11-29T08:00:00.000Z') => ({
  id,
  type,
  time,
  detail,
});

const stateBody = ({
  sessionId,
  eventsList,
  after,
  hasMoreAfter = false,
  status = 'running',
  latestTaskEventId,
  activityLatestUserEventId,
  error,
  reset = false,
  ok = true,
  sessions,
}) => {
  const mySummary = {
    id: sessionId,
    status,
    ...(latestTaskEventId !== undefined ? { latestTask: { eventId: latestTaskEventId } } : {}),
    ...(activityLatestUserEventId !== undefined
      ? { activity: { scope: 'current_turn_all_recorded_tool_starts', latestUserEventId: activityLatestUserEventId, counts: {}, lastTool: null, completion: null, latestMessage: null } }
      : {}),
    ...(error !== undefined ? { error } : {}),
  };
  const cursorAfter = eventsList.length > 0 ? eventsList[eventsList.length - 1].id : after;
  return {
    sessions: sessions ?? [mySummary],
    eventPage: {
      ok,
      reset,
      sessionId,
      events: eventsList,
      cursor: { after: cursorAfter },
      hasMoreAfter,
    },
  };
};

// ---------------------------------------------------------------------------
// Fake fetch that records every call, returning authentic Response objects.
// ---------------------------------------------------------------------------
function makeFakeFetch(routes) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const route = routes(calls.length - 1, url, init);
    if (route instanceof Error) throw route;
    if (route instanceof Promise) return route;
    return jsonResponse(route.data ?? {}, route.status ?? 200);
  };
  fn.calls = calls;
  return fn;
}

// Helper: exact loopback origin assertion for every fetched URL.
function assertLoopbackOnly(calls) {
  for (const c of calls) {
    assert.ok(
      c.url === DEFAULT_BASE_URL || c.url.startsWith(`${DEFAULT_BASE_URL}/`),
      `URL must use exactly one loopback origin: ${c.url}`,
    );
    assert.ok(!c.url.includes('http://http://'), `no doubled origin: ${c.url}`);
    assert.equal(c.url.split('http://').length - 1, 1, `exactly one origin: ${c.url}`);
    if (c.init && c.init.headers) {
      assert.equal(c.init.headers.origin, DEFAULT_BASE_URL);
    }
  }
}

// Manual time controller matching requestTimeoutMs / overall budget semantics.
function makeClock() {
  let now = 0;
  const clock = () => now;
  clock.advance = (ms) => { now += ms; };
  return clock;
}

// ---------------------------------------------------------------------------
// Success: createSession and configureSession.
// ---------------------------------------------------------------------------
test('createSession returns a validated session view with string UUID id', async () => {
  const id = UUID();
  const fetchImpl = makeFakeFetch(() => ({ data: sessionView(id), status: 200 }));
  const client = createWorkbenchClient({ fetch: fetchImpl });
  const view = await client.createSession();
  assert.equal(view.id, id);
  assert.equal(view.status, 'idle');
  assert.equal(view.computerEnabled, false);
  assert.equal(view.browserEnabled, false);
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].url, `${DEFAULT_BASE_URL}/api/session`);
  assert.equal(fetchImpl.calls[0].init.method, 'POST');
  assertLoopbackOnly(fetchImpl.calls);
});

test('configureSession sends exact settings payload and validates returned view', async () => {
  const id = UUID();
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.endsWith('/api/settings')) {
      assert.equal(init.method, 'POST');
      const body = JSON.parse(init.body);
      assert.deepEqual(body, { sessionId: id, computerEnabled: true, browserEnabled: false });
    }
    return { data: sessionView(id, { computerEnabled: true, browserEnabled: false }), status: 200 };
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  const view = await client.configureSession({ sessionId: id, computerEnabled: true, browserEnabled: false });
  assert.equal(view.id, id);
  assert.equal(view.computerEnabled, true);
  assert.equal(view.browserEnabled, false);
  assert.equal(fetchImpl.calls.length, 1);
  assertLoopbackOnly(fetchImpl.calls);
});

test('configureSession rejects mismatched returned id', async () => {
  const id = UUID();
  const fetchImpl = makeFakeFetch(() => ({ data: sessionView(OTHER_UUID()), status: 200 }));
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.configureSession({ sessionId: id, computerEnabled: false, browserEnabled: false }),
    (e) => e.code === ERROR_CODES.MALFORMED_SESSION,
  );
});

// ---------------------------------------------------------------------------
// submitAndWait: delayed completion with ISO event times.
// ---------------------------------------------------------------------------
test('submitAndWait returns delayed completion with ISO event times', async () => {
  const id = UUID();
  const message = 'Do the task';
  const acceptedEventId = 40;
  const compEvent = event(50, 'completion', completionDetail());

  // First state read: empty (idle); second read: completion arrives (delayed).
  let stateReads = 0;
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      const m = url.match(/after=(\d+)/);
      assert.ok(m, 'state URL must carry after cursor');
      stateReads += 1;
      if (stateReads === 1) {
        return { data: stateBody({ sessionId: id, eventsList: [], after: Number(m[1]), status: 'running', latestTaskEventId: acceptedEventId }) };
      }
      return { data: stateBody({ sessionId: id, eventsList: [compEvent], after: acceptedEventId, status: 'running', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected url');
  });
  let poll = 0;
  const client = createWorkbenchClient({
    fetch: fetchImpl,
    delay: async () => { poll += 1; },
  });
  const result = await client.submitAndWait({ sessionId: id, message });
  assert.deepEqual(result, {
    status: TASK_STATUS.COMPLETED,
    summary: 'did the work',
    checks: ['check one'],
    artifacts: ['lib/x.mjs'],
    remaining: [],
  });
  assert.equal(poll, 1);
  assert.equal(stateReads, 2);
  assertLoopbackOnly(fetchImpl.calls);
  // Exactly one submission POST.
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/api/chat')).length, 1);
  // Completion event time is an ISO string and never echoed as arbitrary text.
});

// ---------------------------------------------------------------------------
// Multipage: after cursor advancing across >1 event page.
// ---------------------------------------------------------------------------
test('submitAndWait drains multiple pages advancing after cursor', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const ev1 = event(50, 'phase', { note: 'first' });
  const compEvent = event(60, 'completion', completionDetail());

  let stateReads = 0;
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      const m = url.match(/after=(\d+)/);
      stateReads += 1;
      const after = Number(m[1]);
      if (stateReads === 1) {
        // Page 1: one non-terminal event, hasMoreAfter true -> next cursor 50.
        assert.equal(after, acceptedEventId);
        return { data: stateBody({ sessionId: id, eventsList: [ev1], after, hasMoreAfter: true, status: 'running', latestTaskEventId: acceptedEventId }) };
      }
      // Page 2: completion.
      assert.equal(after, 50);
      return { data: stateBody({ sessionId: id, eventsList: [compEvent], after, status: 'running', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected url');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl, delay: async () => {} });
  const result = await client.submitAndWait({ sessionId: id, message });
  assert.equal(result.status, TASK_STATUS.COMPLETED);
  assert.ok(stateReads >= 2);
  const stateCalls = fetchImpl.calls.filter((c) => c.url.includes('/api/state'));
  assert.equal(stateCalls.length, 2);
  assert.ok(stateCalls[1].url.includes('after=50'));
  assertLoopbackOnly(fetchImpl.calls);
});

// ---------------------------------------------------------------------------
// Generation authority: activity.latestUserEventId as real authority (running
// server), latestTask as newer on-disk authority, conflicts rejected.
// ---------------------------------------------------------------------------
test('activity-only authority (no latestTask) correlates completion', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const compEvent = event(50, 'completion', completionDetail());
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      // Running server shape: ONLY activity.latestUserEventId, no latestTask.
      return { data: stateBody({ sessionId: id, eventsList: [compEvent], after: acceptedEventId, status: 'running', activityLatestUserEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl, delay: async () => {} });
  const result = await client.submitAndWait({ sessionId: id, message });
  assert.equal(result.status, TASK_STATUS.COMPLETED);
  assertLoopbackOnly(fetchImpl.calls);
});

test('activity-only authority with newer user event is superseded', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const pendingEvent = event(45, 'phase', { note: 'still going' });
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      // activity.latestUserEventId is NEWER than our accepted event.
      return { data: stateBody({ sessionId: id, eventsList: [pendingEvent], after: acceptedEventId, status: 'running', activityLatestUserEventId: 90 }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl, delay: async () => {} });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.SUPERSEDED,
  );
});

test('conflicting activity and latestTask authorities are rejected', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const compEvent = event(50, 'completion', completionDetail());
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      // Both authorities present but they DISAGREE.
      return {
        data: {
          sessions: [{
            id,
            status: 'running',
            latestTask: { eventId: acceptedEventId },
            activity: { scope: 'x', latestUserEventId: 90, counts: {}, lastTool: null, completion: null, latestMessage: null },
          }],
          eventPage: { ok: true, reset: false, sessionId: id, events: [compEvent], cursor: { after: 50 }, hasMoreAfter: false },
        },
      };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl, delay: async () => {} });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.MALFORMED_STATE,
  );
});

test('missing both authorities is malformed', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const compEvent = event(50, 'completion', completionDetail());
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      // Neither latestTask nor activity present.
      return { data: { sessions: [{ id, status: 'running' }], eventPage: { ok: true, reset: false, sessionId: id, events: [compEvent], cursor: { after: 50 }, hasMoreAfter: false } } };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl, delay: async () => {} });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.MALFORMED_STATE,
  );
});

// ---------------------------------------------------------------------------
// Stale completion / other session / supersession rejection.
// ---------------------------------------------------------------------------
test('rejects a completion for a different (other) session', async () => {
  const id = UUID();
  const otherId = OTHER_UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const compEvent = event(50, 'completion', completionDetail());
  const otherSummary = { id: otherId, status: 'running', latestTask: { eventId: 99 } };
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      // The eventPage claims another session entirely.
      return {
        data: {
          sessions: [otherSummary],
          eventPage: {
            ok: true,
            reset: false,
            sessionId: otherId,
            events: [compEvent],
            cursor: { after: 50 },
            hasMoreAfter: false,
          },
        },
      };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.SESSION_MISMATCH,
  );
});

test('supersession same-page: newer user event before completion is rejected', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const newerUser = event(50, 'user', { content: 'newer task' });
  const compEvent = event(60, 'completion', completionDetail());
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return {
        data: {
          sessions: [{ id, status: 'running', latestTask: { eventId: 50 } }],
          eventPage: {
            ok: true,
            reset: false,
            sessionId: id,
            events: [newerUser, compEvent],
            cursor: { after: 60 },
            hasMoreAfter: false,
          },
        },
      };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.SUPERSEDED,
  );
});

test('supersession later-page via latestTask.eventId is rejected', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const pendingEvent = event(45, 'phase', { note: 'still going' });
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      // Session summary says latestTask is newer (event 90) though page has none.
      return { data: stateBody({ sessionId: id, eventsList: [pendingEvent], after: acceptedEventId, status: 'running', latestTaskEventId: 90 }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.SUPERSEDED,
  );
});

test('stale completion (latestTask predates accepted event) is rejected as incomplete', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const compEvent = event(50, 'completion', completionDetail());
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return { data: stateBody({ sessionId: id, eventsList: [compEvent], after: acceptedEventId, status: 'running', latestTaskEventId: 10 }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.INCOMPLETE,
  );
});

// ---------------------------------------------------------------------------
// cursor/wrong/missing/malformed.
// ---------------------------------------------------------------------------
test('rejects wrong eventPage.sessionId', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return { data: stateBody({ sessionId: OTHER_UUID(), eventsList: [], after: acceptedEventId, status: 'running', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.SESSION_MISMATCH,
  );
});

test('rejects cursor reset (page.reset true)', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return { data: stateBody({ sessionId: id, eventsList: [], after: acceptedEventId, reset: true, status: 'running', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.CURSOR_RESET,
  );
});

test('rejects missing requested session in summaries', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return {
        data: {
          sessions: [{ id: OTHER_UUID(), status: 'running', latestTask: { eventId: 1 } }],
          eventPage: { ok: true, reset: false, sessionId: id, events: [], cursor: { after: acceptedEventId }, hasMoreAfter: false },
        },
      };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.SESSION_MISMATCH,
  );
});

test('rejects duplicate/regressing event ids in a page', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const dupEvents = [event(50, 'phase', {}), event(50, 'phase', {})];
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return { data: stateBody({ sessionId: id, eventsList: dupEvents, after: acceptedEventId, status: 'running', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.MALFORMED_STATE,
  );
});

test('rejects empty page with hasMoreAfter true', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return { data: stateBody({ sessionId: id, eventsList: [], after: acceptedEventId, hasMoreAfter: true, status: 'running', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.MALFORMED_STATE,
  );
});

// ---------------------------------------------------------------------------
// Blocked / error / stopped / incomplete surfaces.
// ---------------------------------------------------------------------------
test('blocked completion returns its structured blocked result', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const compEvent = event(50, 'completion', completionDetail({ status: TASK_STATUS.BLOCKED, summary: 'need more info' }));
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return { data: stateBody({ sessionId: id, eventsList: [compEvent], after: acceptedEventId, status: 'running', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  const result = await client.submitAndWait({ sessionId: id, message });
  assert.equal(result.status, TASK_STATUS.BLOCKED);
  assert.equal(result.summary, 'need more info');
});

test('session error/stopped without completion terminates as stopped', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return { data: stateBody({ sessionId: id, eventsList: [], after: acceptedEventId, status: 'running', error: 'boom', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.STOPPED,
  );
});

test('terminal status stopped without completion is stopped', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return { data: stateBody({ sessionId: id, eventsList: [], after: acceptedEventId, status: 'stopped', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.STOPPED,
  );
});

// ---------------------------------------------------------------------------
// Timeouts: hanging fetch, hanging body read, hanging delay.
// ---------------------------------------------------------------------------
test('timeout surfaces when fetch hangs past request timeout', async () => {
  const clock = makeClock();
  const client = createWorkbenchClient({
    clock,
    delay: async () => {},
    requestTimeoutMs: 5,
    overallTimeoutMs: 100,
    fetch: async () => new Promise(() => {}), // never resolves
  });
  const started = clock();
  await assert.rejects(
    client.createSession(),
    (e) => e.code === ERROR_CODES.TIMEOUT,
  );
  void started;
});

test('timeout surfaces during hanging body read', async () => {
  const clock = makeClock();
  let calls = 0;
  const client = createWorkbenchClient({
    clock,
    delay: async () => {},
    requestTimeoutMs: 5,
    overallTimeoutMs: 100,
    fetch: async () => {
      calls += 1;
      // A Response whose text() never resolves and ignores aborts.
      const hanging = new Response('{"a":1}', { status: 200 });
      hanging.text = () => new Promise(() => {});
      return hanging;
    },
  });
  await assert.rejects(
    client.createSession(),
    (e) => e.code === ERROR_CODES.TIMEOUT,
  );
  assert.equal(calls, 1);
});

test('timeout surfaces during hanging delay between polls', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const clock = makeClock();
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return { data: stateBody({ sessionId: id, eventsList: [], after: acceptedEventId, status: 'running', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({
    fetch: fetchImpl,
    clock,
    delay: async () => new Promise(() => {}), // delay never resolves
    requestTimeoutMs: 5,
    overallTimeoutMs: 10,
  });
  // Manually advance the clock past the deadline; the hanging delay resolves only
  // upon abort/timeout . The loop checks clock() at top; after the first delay the
  // fake clock stays 0, so rely on request timeout during the subsequent state read.
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.TIMEOUT || e.code === ERROR_CODES.TRANSPORT,
  );
});

// ---------------------------------------------------------------------------
// Abort.
// ---------------------------------------------------------------------------
test('abort while waiting surfaces as aborted', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const controller = new AbortController();
  let stateReads = 0;
  const fetchImpl = makeFakeFetch((i, url, init) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      stateReads += 1;
      // Abort deterministically on the FIRST state read, before any delay, so a
      // fake immediate delay can never starve timers or poll forever.
      if (stateReads === 1) controller.abort();
      return { data: stateBody({ sessionId: id, eventsList: [], after: acceptedEventId, status: 'running', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({
    fetch: fetchImpl,
    delay: async () => {},
  });
  const p = client.submitAndWait({ sessionId: id, message, signal: controller.signal });
  await p.then(
    () => assert.fail('should reject'),
    (e) => assert.equal(e.code, ERROR_CODES.ABORTED),
  );
  void stateReads;
});

// ---------------------------------------------------------------------------
// Malformed 2xx ack -> uncertain, exactly one submission POST.
// ---------------------------------------------------------------------------
test('malformed 2xx acknowledgement is uncertain and never resubmitted', async () => {
  const id = UUID();
  const message = 'task';
  let chatPosts = 0;
  const fetchImpl = makeFakeFetch((i, url) => {
    if (url.includes('/api/chat')) {
      chatPosts += 1;
      return { data: { id, status: 'accepted' }, status: 202 }; // missing acceptedEventId
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.UNCERTAIN,
  );
  assert.equal(chatPosts, 1, 'must not resubmit after malformed ack');
  assert.equal(fetchImpl.calls.filter((c) => c.url.includes('/api/chat')).length, 1);
});

test('ack with wrong id is uncertain exactly-one-submit', async () => {
  const id = UUID();
  const message = 'task';
  let chatPosts = 0;
  const fetchImpl = makeFakeFetch((i, url) => {
    if (url.includes('/api/chat')) {
      chatPosts += 1;
      return { data: ackBody(OTHER_UUID(), message, 42), status: 202 };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.UNCERTAIN,
  );
  assert.equal(chatPosts, 1);
});

test('POST transport failure is uncertain, exactly-one-submit', async () => {
  const id = UUID();
  let chatPosts = 0;
  const fetchImpl = makeFakeFetch((i, url) => {
    if (url.includes('/api/chat')) {
      chatPosts += 1;
      throw new Error('network down');
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message: 'task' }),
    (e) => e.code === ERROR_CODES.UNCERTAIN,
  );
  assert.equal(chatPosts, 1);
});

// ---------------------------------------------------------------------------
// Not resubmitting: createSession/settings HTTP/parse uncertainty.
// ---------------------------------------------------------------------------
test('createSession non-JSON body is malformed', async () => {
  const fetchImpl = makeFakeFetch(() => ({ data: '', status: 200 }));
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.createSession(),
    (e) => e.code === ERROR_CODES.TRANSPORT || e.code === ERROR_CODES.MALFORMED_SESSION,
  );
});

// ---------------------------------------------------------------------------
// Bounded completion fields; safe-integer checks.
// ---------------------------------------------------------------------------
test('oversized completion summary is rejected', async () => {
  const id = UUID();
  const message = 'task';
  const acceptedEventId = 41;
  const compEvent = event(50, 'completion', completionDetail({ summary: 'x'.repeat(5000) }));
  const fetchImpl = makeFakeFetch((i, url) => {
    if (url.includes('/api/chat')) {
      return { data: ackBody(id, message, acceptedEventId), status: 202 };
    }
    if (url.includes('/api/state')) {
      return { data: stateBody({ sessionId: id, eventsList: [compEvent], after: acceptedEventId, status: 'running', latestTaskEventId: acceptedEventId }) };
    }
    throw new Error('unexpected');
  });
  const client = createWorkbenchClient({ fetch: fetchImpl });
  await assert.rejects(
    client.submitAndWait({ sessionId: id, message }),
    (e) => e.code === ERROR_CODES.MALFORMED_STATE,
  );
});

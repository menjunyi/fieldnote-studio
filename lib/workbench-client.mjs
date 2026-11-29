// lib/workbench-client.mjs
// Dependency-injected OFFLINE Workbench client for the Fieldnote Telegram HOST worker.
// Node built-ins only; no network on import and no credentials. Operates strictly
// against the verified Workbench contract served at the fixed loopback default.
//
// Contract (verified, owner-authorized):
//   POST /api/session {}                                        -> 200 {id:UUID_STRING,status:'idle',events:[],computerEnabled:boolean,browserEnabled:boolean,...}
//   POST /api/settings {sessionId,computerEnabled,browserEnabled} -> 200 {id:UUID_STRING,status:'idle',events:[],computerEnabled:boolean,browserEnabled:boolean,...}
//   POST /api/chat    {sessionId,message}                       -> 202 {id:UUID_STRING,status,acceptedEventId:SAFE_INT,acceptedEvent:{id,type:'user',detail:{content},...}}
//   GET  /api/state?events=paged&sessionId=ID&after=EVENT_ID&limit=100
//        -> {sessions:[{id,status,error,latestTask:{eventId,...},...}],
//            eventPage:{ok:true,reset:false,sessionId:ID,events:[{id,type,time,detail}],cursor:{after},hasMoreAfter:boolean,error,...}}
//
// Session IDs are non-empty STRING UUIDs; only EVENT IDs / cursors are positive
// SAFE integers. The client never inspects or returns another session's data.
// Only bounded structured completion data from the matching completion event is
// returned. No credentials, personal data or tool logs are emitted in public errors.

const DEFAULT_BASE_URL = 'http://127.0.0.1:9422';
const DEFAULT_ORIGIN = 'http://127.0.0.1:9422';

// Typed outcome/status enumerations (structured, no keyword matching of prose).
const TASK_STATUS = Object.freeze({
  COMPLETED: 'completed_increment',
  NEEDS_INPUT: 'needs_input',
  BLOCKED: 'blocked',
});
const ERROR_CODES = Object.freeze({
  INVALID_ARGS: 'invalid_args',
  TRANSPORT: 'transport',
  HTTP: 'http',
  UNCERTAIN: 'uncertain',          // POST transport/parse/ack failure: outcome unknown, never resubmit
  ABORTED: 'aborted',              // caller AbortSignal fired
  TIMEOUT: 'timeout',              // request or overall budget exhausted
  MALFORMED_SESSION: 'malformed_session',
  MALFORMED_STATE: 'malformed_state',
  SESSION_MISMATCH: 'session_mismatch',
  CURSOR_RESET: 'cursor_reset',
  SUPERSEDED: 'superseded',
  STOPPED: 'stopped',              // session reported error/stopped before completion
  INCOMPLETE: 'incomplete',        // terminal session with no matching completion
  ERROR: 'error',                  // session reported a typed error status
});

const publicError = (code, message) => {
  const err = new Error(message);
  err.code = code;
  return err;
};

const isSafePosInt = (n) => Number.isSafeInteger(n) && n > 0;
const isUUIDString = (s) => typeof s === 'string' && s.length > 0;
const isTruthyString = (s) => typeof s === 'string' && s.length > 0;
const isBool = (b) => typeof b === 'boolean';
const isPlainObject = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);

const asAbortError = publicError(ERROR_CODES.ABORTED, 'request aborted');

// ---------------------------------------------------------------------------
// boundedAwait: race an operation (a function returning a Promise) against a
// REAL timer and an optional caller AbortSignal. Resolves with the operation's
// value; rejects with a public TIMEOUT even when the underlying operation
// ignores abort, or ABORTED on caller abort. Timer/listener cleanup always runs
// in the same turn and the timer callback never throws outside the promise.
// ---------------------------------------------------------------------------
function boundedAwait(operation, { ms, signal, onTimeout, onAbort: onCallerAbort }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      if (cleanupAbort) cleanupAbort();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      if (onTimeout) {
        try { onTimeout(); } catch (e) { /* timer callback must never throw */ }
      }
      reject(publicError(ERROR_CODES.TIMEOUT, 'request: timed out'));
    }, ms);

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      if (onCallerAbort) {
        try { onCallerAbort(); } catch (e) { /* abort callback must never throw */ }
      }
      reject(publicError(ERROR_CODES.ABORTED, 'request: caller aborted'));
    };
    let cleanupAbort = null;
    if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbort, { once: true });
      cleanupAbort = () => signal.removeEventListener('abort', onAbort);
    }
    // Pre-aborted caller: reject immediately without starting the operation.
    if (signal && signal.aborted) {
      onAbort();
      return;
    }

    Promise.resolve()
      .then(operation)
      .then(
        (value) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
  });
}

// ---------------------------------------------------------------------------
// requestJson: ONE bounded request that parses the body ONCE and returns
// {status, data}. Races fetch+body against an explicit timeout
// (min(requestTimeoutMs, remaining overall budget)) and the caller AbortSignal.
// Never returns a consumed Response; public coarse errors only. boundedAwait's
// REAL timer guarantees settlement even if the underlying fetch/body read
// ignores abort; on timeout the fetch controller is aborted as well.
// ---------------------------------------------------------------------------
function makeRequestJson({ fetchImpl, baseURL, clock, requestTimeoutMs, overallTimeoutMs, wait }) {
  return async function requestJson(relativePath, init = {}, { signal, deadline } = {}) {
    const now = clock();
    if (deadline !== undefined && now > deadline) {
      throw publicError(ERROR_CODES.TIMEOUT, 'request: overall budget expired before request');
    }
    if (signal && signal.aborted) {
      throw publicError(ERROR_CODES.ABORTED, 'request: caller aborted before request');
    }

    const remaining = deadline !== undefined ? deadline - clock() : requestTimeoutMs;
    const budget = Math.max(1, Math.min(requestTimeoutMs, Number.isFinite(remaining) ? remaining : requestTimeoutMs));

    const controller = new AbortController();
    const headers = Object.assign(
      { 'content-type': 'application/json', origin: DEFAULT_ORIGIN },
      init.headers || {},
    );
    const requestInit = Object.assign({}, init, { headers, signal: controller.signal });
    const url = `${baseURL}${relativePath}`;

    const operation = async () => {
      const res = await fetchImpl(url, requestInit);
      const text = await res.text();
      return { status: res.status, data: JSON.parse(text) };
    };

    try {
      return await boundedAwait(operation, {
        ms: budget,
        signal,
        onTimeout: () => controller.abort(),
        onAbort: () => controller.abort(),
      });
    } catch (e) {
      if (e && e.code) throw e;
      if (signal && signal.aborted) throw publicError(ERROR_CODES.ABORTED, 'request: caller aborted');
      throw publicError(ERROR_CODES.TRANSPORT, 'request: transport failure');
    }
  };
}

// ---------------------------------------------------------------------------
// Response validators
// ---------------------------------------------------------------------------

// Validate a session-view object (POST /api/session or POST /api/settings).
function validateSessionView(body, label) {
  if (!isPlainObject(body)) {
    throw publicError(ERROR_CODES.MALFORMED_SESSION, `${label}: response body must be an object`);
  }
  if (!isUUIDString(body.id)) {
    throw publicError(ERROR_CODES.MALFORMED_SESSION, `${label}: id must be a non-empty string UUID`);
  }
  if (typeof body.status !== 'string') {
    throw publicError(ERROR_CODES.MALFORMED_SESSION, `${label}: missing session status`);
  }
  if (!isBool(body.computerEnabled) || !isBool(body.browserEnabled)) {
    throw publicError(ERROR_CODES.MALFORMED_SESSION, `${label}: capabilities must be booleans`);
  }
  return body;
}

// Validate settings response: session view whose id matches and capabilities agree.
function validateSettings(body, label, expected) {
  validateSessionView(body, label);
  if (body.id !== expected.sessionId) {
    throw publicError(ERROR_CODES.MALFORMED_SESSION, `${label}: settings returned id does not match requested session`);
  }
  if (body.computerEnabled !== expected.computerEnabled || body.browserEnabled !== expected.browserEnabled) {
    throw publicError(ERROR_CODES.MALFORMED_SESSION, `${label}: settings returned capabilities do not match requested configuration`);
  }
  return body;
}

// Validate the POST /api/chat acknowledgement before polling begins.
// On any structural failure the POST outcome is UNCERTAIN (never resubmit).
function validateAck(body, { sessionId, message }, label) {
  if (!isPlainObject(body)) {
    throw publicError(ERROR_CODES.UNCERTAIN, `${label}: malformed acknowledgement (outcome unknown; not resubmitted)`);
  }
  if (!isUUIDString(body.id) || body.id !== sessionId) {
    throw publicError(ERROR_CODES.UNCERTAIN, `${label}: acknowledgement id does not match requested session (outcome unknown)`);
  }
  if (!isSafePosInt(body.acceptedEventId)) {
    throw publicError(ERROR_CODES.UNCERTAIN, `${label}: acceptedEventId must be a positive safe integer (outcome unknown)`);
  }
  const ev = body.acceptedEvent;
  if (!isPlainObject(ev) || ev.id !== body.acceptedEventId || ev.type !== 'user') {
    throw publicError(ERROR_CODES.UNCERTAIN, `${label}: acceptedEvent must reference the accepted user event (outcome unknown)`);
  }
  if (!isPlainObject(ev.detail) || ev.detail.content !== message) {
    throw publicError(ERROR_CODES.UNCERTAIN, `${label}: acceptedEvent.detail.content must match the submitted message (outcome unknown)`);
  }
  return { acceptedEventId: body.acceptedEventId, acceptedEvent: ev };
}

const MAX_COMPLETION_STRING = 4096;
const MAX_COMPLETION_ARRAY_ITEMS = 64;
const MAX_COMPLETION_ITEM_LEN = 512;

function sanitizeCompletionDetail(detail) {
  if (!isPlainObject(detail)) {
    throw publicError(ERROR_CODES.MALFORMED_STATE, 'completion: detail must be an object');
  }
  if (typeof detail.status !== 'string') {
    throw publicError(ERROR_CODES.MALFORMED_STATE, 'completion: status must be a string');
  }
  const status = detail.status;
  if (!Object.values(TASK_STATUS).includes(status)) {
    throw publicError(ERROR_CODES.MALFORMED_STATE, 'completion: unrecognised structured status');
  }
  const summary = typeof detail.summary === 'string' ? detail.summary : '';
  if (summary.length > MAX_COMPLETION_STRING) {
    throw publicError(ERROR_CODES.MALFORMED_STATE, 'completion: summary exceeds bounded size');
  }
  const boundedList = (name, fallback) => {
    const v = detail[name];
    if (v === undefined) return fallback;
    if (!Array.isArray(v)) throw publicError(ERROR_CODES.MALFORMED_STATE, `completion: ${name} must be an array`);
    if (v.length > MAX_COMPLETION_ARRAY_ITEMS) throw publicError(ERROR_CODES.MALFORMED_STATE, `completion: ${name} exceeds bounded item count`);
    const out = [];
    for (const item of v) {
      if (typeof item !== 'string') throw publicError(ERROR_CODES.MALFORMED_STATE, `completion: ${name} items must be strings`);
      if (item.length > MAX_COMPLETION_ITEM_LEN) throw publicError(ERROR_CODES.MALFORMED_STATE, `completion: ${name} item exceeds bounded length`);
      out.push(item);
    }
    return out;
  };
  return {
    status,
    summary,
    checks: boundedList('checks', []),
    artifacts: boundedList('artifacts', []),
    remaining: boundedList('remaining', []),
  };
}

// Validate and normalise a whole state page against THIS session.
// Returns {page, mySummary}. Never exposes another session's data.
// Per policy: cursor.after must equal last event id, or requestedAfter on empty
// page; empty page with hasMoreAfter true is malformed.
function validateEventPage(body, sessionId, requestedAfter, label) {
  if (!isPlainObject(body)) {
    throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: state body must be an object`);
  }
  if (!Array.isArray(body.sessions)) {
    throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: sessions must be an array`);
  }
  let mySummary = null;
  let foundSession = false;
  for (const s of body.sessions) {
    if (!isPlainObject(s) || !isUUIDString(s.id) || typeof s.status !== 'string') {
      throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: malformed session summary`);
    }
    if (s.id === sessionId) {
      foundSession = true;
      mySummary = s;
    }
    // Other-session summaries are ignored (never returned).
  }
  if (!foundSession) {
    throw publicError(ERROR_CODES.SESSION_MISMATCH, `${label}: requested session missing from summaries`);
  }

  const page = body.eventPage;
  if (!isPlainObject(page)) {
    throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: missing eventPage`);
  }
  if (page.ok !== true) {
    throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: eventPage.ok must be true`);
  }
  if (page.reset === true) {
    throw publicError(ERROR_CODES.CURSOR_RESET, `${label}: eventPage reset; abandon correlation`);
  }
  if (page.sessionId !== sessionId) {
    throw publicError(ERROR_CODES.SESSION_MISMATCH, `${label}: eventPage.sessionId must equal the requested session`);
  }
  if (!Array.isArray(page.events)) {
    throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: eventPage.events must be an array`);
  }
  if (typeof page.hasMoreAfter !== 'boolean') {
    throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: eventPage.hasMoreAfter must be a boolean`);
  }
  if (page.events.length === 0 && page.hasMoreAfter === true) {
    throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: empty eventPage must not claim more events`);
  }
  if (!isPlainObject(page.cursor) || !isSafePosInt(page.cursor.after)) {
    throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: eventPage.cursor.after must be a positive safe integer`);
  }
  // Validate event IDs strictly increasing and all strictly above the requested after.
  let prev = requestedAfter;
  for (const ev of page.events) {
    if (!isPlainObject(ev) || !isSafePosInt(ev.id)) {
      throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: malformed event entry`);
    }
    if (ev.id <= prev) {
      throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: event ids must be strictly increasing and above requested after`);
    }
    prev = ev.id;
    if (typeof ev.type !== 'string' || !isPlainObject(ev.detail)) {
      throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: malformed event entry`);
    }
    if (ev.time !== undefined && typeof ev.time !== 'string') {
      throw publicError(ERROR_CODES.MALFORMED_STATE, `${label}: event time must be an ISO string when present`);
    }
  }
  // Cursor.after must equal last event id, or requested after on empty page.
  const expectedCursor = page.events.length > 0 ? page.events[page.events.length - 1].id : requestedAfter;
  if (page.cursor.after !== expectedCursor) {
    throw publicError(ERROR_CODES.CURSOR_RESET, `${label}: eventPage.cursor.after does not match events; abandon correlation`);
  }
  return { page, mySummary };
}

// ---------------------------------------------------------------------------
// Methods
// ---------------------------------------------------------------------------

// createSession: POST /api/session {} -> 200 session view.
function makeCreateSession(deps) {
  const { requestJson, clock, overallTimeoutMs } = deps;
  return async function createSession({ signal } = {}) {
    const deadline = clock() + overallTimeoutMs;
    let r;
    try {
      r = await requestJson('/api/session', { method: 'POST', body: JSON.stringify({}) }, { signal, deadline });
    } catch (e) {
      if (e.code) throw e;
      throw publicError(ERROR_CODES.TRANSPORT, 'createSession: transport failure');
    }
    if (!r.status || r.status !== 200) {
      throw publicError(ERROR_CODES.HTTP, `createSession: unexpected HTTP status ${r.status}`);
    }
    return validateSessionView(r.data, 'createSession');
  };
}

// configureSession: POST /api/settings -> 200 session view with matching id/capabilities.
function makeConfigureSession(deps) {
  const { requestJson, clock, overallTimeoutMs } = deps;
  return async function configureSession({ sessionId, computerEnabled, browserEnabled }, { signal } = {}) {
    if (!isUUIDString(sessionId)) {
      throw publicError(ERROR_CODES.INVALID_ARGS, 'configureSession: sessionId must be a non-empty string UUID');
    }
    if (!isBool(computerEnabled) || !isBool(browserEnabled)) {
      throw publicError(ERROR_CODES.INVALID_ARGS, 'configureSession: capabilities must be explicit booleans');
    }
    const deadline = clock() + overallTimeoutMs;
    let r;
    try {
      r = await requestJson(
        '/api/settings',
        {
          method: 'POST',
          body: JSON.stringify({ sessionId, computerEnabled, browserEnabled }),
        },
        { signal, deadline },
      );
    } catch (e) {
      if (e.code) throw e;
      throw publicError(ERROR_CODES.TRANSPORT, 'configureSession: transport failure');
    }
    if (!r.status || r.status !== 200) {
      throw publicError(ERROR_CODES.HTTP, `configureSession: unexpected HTTP status ${r.status}`);
    }
    return validateSettings(r.data, 'configureSession', { sessionId, computerEnabled, browserEnabled });
  };
}

// submitAndWait: POST /api/chat 202 ack, then bounded paged polling until the
// matching completion for THIS accepted event, or a terminal condition.
function makeSubmitAndWait(deps) {
  const { baseURL, clock, delay, overallTimeoutMs, pollIntervalMs, maxReadAttempts, requestTimeoutMs, requestJson } = deps;

  return async function submitAndWait({ sessionId, message, computerEnabled = false, browserEnabled = false, signal } = {}) {
    if (!isUUIDString(sessionId)) {
      throw publicError(ERROR_CODES.INVALID_ARGS, 'submitAndWait: sessionId must be a non-empty string UUID');
    }
    if (!isTruthyString(message)) {
      throw publicError(ERROR_CODES.INVALID_ARGS, 'submitAndWait: message must be a non-empty string');
    }
    if (!isBool(computerEnabled) || !isBool(browserEnabled)) {
      throw publicError(ERROR_CODES.INVALID_ARGS, 'submitAndWait: capabilities must be explicit booleans');
    }

    const startedAt = clock();
    const deadline = startedAt + overallTimeoutMs;

    // ---- submission: exactly one POST /api/chat; never auto-resubmit ----
    let r;
    try {
      r = await requestJson(
        '/api/chat',
        { method: 'POST', body: JSON.stringify({ sessionId, message }) },
        { signal, deadline },
      );
    } catch (e) {
      const causeCode = e && e.code ? e.code : ERROR_CODES.TRANSPORT;
      const err = publicError(ERROR_CODES.UNCERTAIN, 'submitAndWait: submission failed; outcome unknown (not resubmitted)');
      err.causeCode = causeCode;
      throw err;
    }
    if (!r.status || r.status !== 202) {
      throw publicError(ERROR_CODES.UNCERTAIN, `submitAndWait: submission returned HTTP ${r.status}; outcome unknown`);
    }
    let ack;
    try {
      ack = validateAck(r.data, { sessionId, message }, 'submitAndWait');
    } catch (e) {
      if (e.code === ERROR_CODES.UNCERTAIN) throw e;
      throw publicError(ERROR_CODES.UNCERTAIN, 'submitAndWait: malformed acknowledgement; outcome unknown (not resubmitted)');
    }
    const acceptedEventId = ack.acceptedEventId;

    // ---- bounded paged polling using advancing after cursor ----
    let after = acceptedEventId;
    let attempts = 0;
    const cappedPoll = Math.max(1, pollIntervalMs);

    while (true) {
      if (clock() > deadline) {
        throw publicError(ERROR_CODES.TIMEOUT, 'submitAndWait: overall timeout exceeded waiting for completion');
      }
      if (signal && signal.aborted) {
        throw publicError(ERROR_CODES.ABORTED, 'submitAndWait: caller aborted while waiting');
      }
      attempts += 1;
      if (attempts > maxReadAttempts) {
        throw publicError(ERROR_CODES.TIMEOUT, 'submitAndWait: maximum read attempts exceeded');
      }

      const url = `/api/state?events=paged&sessionId=${encodeURIComponent(sessionId)}&after=${after}&limit=100`;
      let pageRes;
      try {
        pageRes = await requestJson(url, { method: 'GET' }, { signal, deadline });
      } catch (e) {
        if (e.code) throw e;
        throw publicError(ERROR_CODES.TIMEOUT, 'submitAndWait: state read transport failure; stopping');
      }
      if (!pageRes.status || pageRes.status !== 200) {
        throw publicError(ERROR_CODES.HTTP, `submitAndWait: state read returned HTTP ${pageRes.status}`);
      }

      // Validate the page against THIS session with the current requested after.
      const { page, mySummary } = validateEventPage(pageRes.data, sessionId, after, 'submitAndWait');

      // Keep latestTask/supersession correlation checks BEFORE completion so a
      // completion for a superseded/mismatched task is never returned. The running
      // server exposes the authority as activity.latestUserEventId; newer on-disk
      // versions expose latestTask.eventId. Accept either as real authority, but if
      // BOTH are present they must agree; reject when both are missing invalid.
      if (mySummary) {
        const lt = mySummary.latestTask;
        const act = mySummary.activity;
        const ltValid = isPlainObject(lt) && isSafePosInt(lt.eventId);
        const ltUserId = ltValid ? lt.eventId : null;
        const actUserValid = isPlainObject(act) && isSafePosInt(act.latestUserEventId);
        const actUserId = actUserValid ? act.latestUserEventId : null;
        if (ltUserId !== null && actUserId !== null && ltUserId !== actUserId) {
          throw publicError(ERROR_CODES.MALFORMED_STATE, 'submitAndWait: session latestTask and activity authorities disagree');
        }
        const authorityId = ltUserId !== null ? ltUserId : actUserId;
        if (authorityId === null) {
          throw publicError(ERROR_CODES.MALFORMED_STATE, 'submitAndWait: session latestTask/activity missing a valid event id');
        }
        if (authorityId !== acceptedEventId) {
          if (authorityId > acceptedEventId) {
            throw publicError(ERROR_CODES.SUPERSEDED, 'submitAndWait: a newer task superseded this accepted event');
          }
          throw publicError(ERROR_CODES.INCOMPLETE, 'submitAndWait: session latest task predates this accepted event');
        }
      }

      // Prevalidate the whole page for a newer user event BEFORE returning any
      // completion within it (same-page supersession wins per policy #5).
      for (const ev of page.events) {
        if (ev.type === 'user') {
          throw publicError(ERROR_CODES.SUPERSEDED, 'submitAndWait: a newer user event superseded this task');
        }
      }

      // Advance cursor only from verified events; look for our completion.
      for (const ev of page.events) {
        after = ev.id; // strictly increasing, > prior after (already validated)
        if (ev.type !== 'completion') continue;
        // This completion corresponds to the accepted event: latestTask.eventId ===
        // acceptedEventId (validated above), no newer user in page. Return bounded.
        return sanitizeCompletionDetail(ev.detail);
      }

      if (page.hasMoreAfter === true) {
        // Another page to drain; iterate again with the advanced cursor.
        continue;
      }
      // Page drained with no matching completion. Terminal status fallback runs
      // only AFTER the matching completion scan and AFTER hasMoreAfter pages drain.
      if (mySummary) {
        if (mySummary.error !== undefined && mySummary.error !== null) {
          throw publicError(ERROR_CODES.STOPPED, 'submitAndWait: session reported an error and stopped');
        }
        // latestTask.eventId === acceptedEventId here: this is our task.
        // If session status is terminal without a matching completion, stop.
        if (mySummary.status === 'stopped') {
          throw publicError(ERROR_CODES.STOPPED, 'submitAndWait: session reached a stopped status without a matching completion for this event');
        }
        if (mySummary.status === 'error') {
          throw publicError(ERROR_CODES.ERROR, 'submitAndWait: session reached an error status without a matching completion for this event');
        }
        if (mySummary.status === 'failed' || mySummary.status === 'complete' || mySummary.status === 'incomplete') {
          throw publicError(ERROR_CODES.INCOMPLETE, 'submitAndWait: session reached a terminal status without a matching completion for this event');
        }
      }
      // No terminal event yet and page drained -> bounded wait then poll again.
      await boundedAwait(
        () => delay(cappedPoll),
        {
          ms: deadline - clock(),
          signal,
          onTimeout: () => {},
          onAbort: () => {},
        },
      );
    }
  };
}

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------
export function createWorkbenchClient(options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  const clock = options.clock || (() => Date.now());
  const delay = options.delay || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const baseURL = options.baseURL || DEFAULT_BASE_URL;

  // Fixed loopback default; overrides are not supported (fake fetch needs no network).
  if (options.baseURL !== undefined && options.baseURL !== DEFAULT_BASE_URL) {
    throw new Error("createWorkbenchClient: baseURL override is not supported; fixed loopback default is required");
  }
  if (typeof fetchImpl !== 'function') throw new Error('createWorkbenchClient: fetch must be a function');
  if (typeof clock !== 'function' || typeof delay !== 'function') {
    throw new Error('createWorkbenchClient: clock and delay must be functions');
  }
  const posInt = (n, name) => {
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`createWorkbenchClient: ${name} must be a positive safe integer`);
  };
  const requestTimeoutMs = options.requestTimeoutMs !== undefined ? options.requestTimeoutMs : 15000;
  const overallTimeoutMs = options.overallTimeoutMs !== undefined ? options.overallTimeoutMs : 300000;
  const pollIntervalMs = options.pollIntervalMs !== undefined ? options.pollIntervalMs : 1000;
  const maxReadAttempts = options.maxReadAttempts !== undefined ? options.maxReadAttempts : 180;
  posInt(requestTimeoutMs, 'requestTimeoutMs');
  posInt(overallTimeoutMs, 'overallTimeoutMs');
  posInt(pollIntervalMs, 'pollIntervalMs');
  posInt(maxReadAttempts, 'maxReadAttempts');

  const deps = { fetchImpl, baseURL, clock, delay, requestTimeoutMs, overallTimeoutMs, pollIntervalMs, maxReadAttempts };
  deps.requestJson = makeRequestJson(deps);

  return {
    createSession: (opts) => makeCreateSession(deps)(opts),
    configureSession: (args, opts) => makeConfigureSession(deps)(args, opts),
    submitAndWait: (args) => makeSubmitAndWait(deps)(args),
  };
}

export {
  DEFAULT_BASE_URL,
  TASK_STATUS,
  ERROR_CODES,
  isSafePosInt,
  isUUIDString,
};

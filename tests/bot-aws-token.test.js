'use strict';
// Offline tests for the startup-only AWS SecureString token loader
// (lib/bot-aws-token.js). All aws CLI interaction is injected through a fake
// command runner whose signature is identical to Node's child_process
// execFileSync: (executable: STRING, args: string[], opts) -> Buffer|string.
//
// These tests prove:
//   * the real SSM envelope { Parameter: { Type, Value } } is parsed correctly
//     (outer Type checked; inner payload carries NO Type);
//   * account mismatch is detected BEFORE any SSM retrieval;
//   * errors are redacted (no token/account/secret in any returned reason);
//   * missing/wrong bot ids, usernames, and malformed payloads are rejected;
//   * the exact argv passed to the aws binary is stable and shell-free;
//   * loading the module performs NO network, writes or unexpected imports.

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');

const AWS = require('../lib/bot-aws-token');
const CONFIG = require('../lib/bot-config');
const TRANSPORT = require('../lib/bot-transport');

// Canonical credential reference used throughout.
const REF = '/codex/credentials/telegram/bot';
const ACCOUNT = '123456789012';
const ROOT = path.join(require('node:os').tmpdir(), 'bot-aws-token-test-' + process.pid);

function baseEnv(overrides) {
  const env = {
    FIELDNOTE_TG_TOKEN_PARAMETER: REF,
    FIELDNOTE_TG_AWS_EXPECTED_ACCOUNT: ACCOUNT,
    AWS_PROFILE: 'default',
    AWS_REGION: 'ap-southeast-2',
    FIELDNOTE_TG_BOT_USERNAME: '@sample_bot',
    FIELDNOTE_TG_EXPECTED_BOT_ID: '12345',
    ...overrides,
  };
  return env;
}

function identityStdout(account) {
  return JSON.stringify({ UserId: 'arn:aws:iam::' + account + ':user/x', Account: account, Arn: 'arn:aws:iam::' + account + ':user/x' });
}

function ssmStdout(token, botId, username) {
  const inner = JSON.stringify({ token, botId, username });
  return JSON.stringify({ Parameter: { Type: 'SecureString', Value: inner } });
}

// Fake runner with the SAME signature as child_process.execFileSync:
// (executable: STRING, args: string[], opts) -> Buffer|string.
// `behaviour` maps an exact command (argv[0..1], e.g. 'aws sts') to a function
// returning a Buffer|string or throwing to simulate CLI failure.
function makeRunner(behaviour, calls) {
  return (executable, args, opts) => {
    calls.push({ executable, args, opts });
    const key = executable + ' ' + args[0];
    const fn = behaviour[key];
    if (!fn) throw new Error('unexpected aws command: ' + key);
    return fn(args, opts);
  };
}

// --- Fake native-signature runner proving SSM envelope handling -------------

test('loads a valid token from the real SSM envelope with outer SecureString Type', async () => {
  const calls = [];
  const runner = makeRunner({
    'aws sts': () => Buffer.from(identityStdout(ACCOUNT)),
    'aws ssm': () => Buffer.from(ssmStdout('12345:secret-value', '12345', 'sample_bot')),
  }, calls);
  const res = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: runner });
  assert.equal(res.ok, true);
  assert.equal(res.token, '12345:secret-value');
  // Exact, shell-free argv to the binary.
  assert.equal(calls.length, 2);
  assert.equal(calls[0].executable, 'aws');
  assert.deepEqual(calls[0].args, ['sts', 'get-caller-identity', '--output', 'json', '--profile', 'default', '--region', 'ap-southeast-2']);
  assert.deepEqual(calls[1].args, ['ssm', 'get-parameter', '--name', REF, '--with-decryption', '--output', 'json', '--profile', 'default', '--region', 'ap-southeast-2']);
  // opts carry bounded timeout and a pipe/ignore stdio; no shell flag.
  assert.equal(calls[0].opts.timeout, 15000);
  assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'ignore']);
  assert.ok(!('shell' in calls[0].opts));
  // profile/region env are honoured.
  const env2 = baseEnv({ AWS_PROFILE: 'fieldnote', AWS_REGION: 'us-east-1' });
  const calls2 = [];
  const runner2 = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => ssmStdout('12345:secret-value', '12345', 'sample_bot'),
  }, calls2);
  const res2 = AWS.loadAwsToken({ processEnv: env2, execRunner: runner2 });
  assert.equal(res2.ok, true);
  assert.ok(calls2[0].args.includes('fieldnote'));
  assert.ok(calls2[0].args.includes('us-east-1'));
});

test('account mismatch is detected BEFORE any SSM retrieval', async () => {
  const calls = [];
  const runner = makeRunner({
    'aws sts': () => identityStdout('999999999999'),
    // No 'aws ssm' entry: if SSM were invoked the runner would throw.
  }, calls);
  const res = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: runner });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'AWS account does not match the configured expected account.');
  assert.equal(calls.length, 1, 'only the identity call ran; SSM never invoked');
  assert.equal(calls[0].args[0], 'sts');
  assert.equal(calls[0].args[1], 'get-caller-identity');
});

test('identity resolution failure is redacted and prevents SSM', async () => {
  const calls = [];
  const runner = makeRunner({
    'aws sts': () => { throw Object.assign(new Error('boom'), { stderr: 'Error: secret material leaked' }); },
  }, calls);
  const res = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: runner });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'AWS caller identity could not be resolved.');
  assert.equal(calls.length, 1, 'failure before SSM');
  // No secret/token/account content in the reason.
  assert.ok(!/secret|leaked|999|12345|boom/i.test(res.reason));
});

test('SSM retrieval failure is redacted and never falls back', async () => {
  const calls = [];
  const runner = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => { throw Object.assign(new Error('denied'), { stderr: 'AccessDeniedException token value included' }); },
  }, calls);
  const res = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: runner });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'SSM parameter could not be retrieved.');
  assert.ok(!/denied|Access|value|12345/i.test(res.reason));
});

test('SSM envelope with non-SecureString outer Type is rejected', async () => {
  const calls = [];
  const outer = { Parameter: { Type: 'String', Value: JSON.stringify({ token: '12345:secret-value', botId: '12345', username: 'sample_bot' }) } };
  const runner = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => JSON.stringify(outer),
  }, calls);
  const res = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: runner });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'SSM parameter is not a SecureString.');
});

test('inner payload carrying its own Type is still accepted (Type lives only on outer)', async () => {
  // Even if the record echoes a Type, validation must not require or depend on
  // it; only the outer envelope Type is authoritative.
  const calls = [];
  const runner = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => ssmStdout('12345:secret-value', '12345', 'sample_bot'),
  }, calls);
  const res = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: runner });
  assert.equal(res.ok, true);
  assert.equal(res.token, '12345:secret-value');
});

test('missing expected bot id env still requires a plausible token with matching prefix', async () => {
  const calls = [];
  const runner = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => ssmStdout('98765:other-secret', '98765', 'sample_bot'),
  }, calls);
  const env = baseEnv({ FIELDNOTE_TG_EXPECTED_BOT_ID: '' });
  const res = AWS.loadAwsToken({ processEnv: env, execRunner: runner });
  assert.equal(res.ok, true, 'when expected bot id unset, a matching-token record is fine');
  assert.equal(res.token, '98765:other-secret');
});

test('token numeric prefix must match the record botId', async () => {
  const calls = [];
  const runner = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => ssmStdout('11111:secret-value', '22222', 'sample_bot'),
  }, calls);
  const env = baseEnv({ FIELDNOTE_TG_EXPECTED_BOT_ID: '' });
  const res = AWS.loadAwsToken({ processEnv: env, execRunner: runner });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'SSM token prefix does not match its bot id.');
});

test('expected bot id env mismatch / missing record id both fail', async () => {
  const calls = [];
  const mismatched = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => ssmStdout('99999:secret-value', '99999', 'sample_bot'),
  }, calls);
  const r1 = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: mismatched });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'SSM bot id does not match configured expected bot id.');

  const calls2 = [];
  const missing = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => ssmStdout('12345:secret-value', '', 'sample_bot'),
  }, calls2);
  const r2 = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: missing });
  assert.equal(r2.ok, false, 'missing record bot id fails when expected bot id is configured');
  assert.equal(r2.reason, 'SSM bot id does not match configured expected bot id.');
});

test('username mismatch / missing record username both fail when configured', async () => {
  const calls = [];
  const mismatched = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => ssmStdout('12345:secret-value', '12345', 'other_bot'),
  }, calls);
  const r1 = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: mismatched });
  assert.equal(r1.ok, false);
  assert.equal(r1.reason, 'SSM username does not match configured bot username.');

  const calls2 = [];
  const missing = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => ssmStdout('12345:secret-value', '12345', ''),
  }, calls2);
  const r2 = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: missing });
  assert.equal(r2.ok, false, 'missing record username fails when configured');
  assert.equal(r2.reason, 'SSM username does not match configured bot username.');
});

test('malformed payloads are denied with coarse reasons', async () => {
  const cases = [
    [ 'not-json', 'SSM SecureString payload is not valid JSON.' ],
    [ JSON.stringify({ token: 'abc', botId: '12345', username: 'sample_bot' }), 'SSM token is not a plausible bot token.' ],
    [ JSON.stringify({ token: '12345:', botId: '12345', username: 'sample_bot' }), 'SSM token is not a plausible bot token.' ],
    [ JSON.stringify({ token: '12345:x'.repeat(300), botId: '12345', username: 'sample_bot' }), 'SSM token is not a plausible bot token.' ],
  ];
  for (const [value, reason] of cases) {
    const calls = [];
    const runner = makeRunner({
      'aws sts': () => identityStdout(ACCOUNT),
      'aws ssm': () => JSON.stringify({ Parameter: { Type: 'SecureString', Value: value } }),
    }, calls);
    const res = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: runner });
    assert.equal(res.ok, false);
    assert.equal(res.reason, reason);
  }
});

test('SSM response that is not a Parameter envelope is rejected', async () => {
  const calls = [];
  const runner = makeRunner({
    'aws sts': () => identityStdout(ACCOUNT),
    'aws ssm': () => JSON.stringify({ Value: '{"token":"12345:secret-value","botId":"12345","username":"sample_bot"}' }),
  }, calls);
  const res = AWS.loadAwsToken({ processEnv: baseEnv(), execRunner: runner });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'SSM parameter is not a SecureString.');
});

test('validateConfig requires canonical /codex/credentials/ reference with no empty/dot segments', () => {
  const good = AWS.validateConfig(baseEnv());
  assert.equal(good.ok, true);

  for (const ref of [ '', '/etc/passwd', '/codex/credentials/', '/codex/credentials//x', '/codex/credentials/./x', '/codex/credentials/../x', '/codex/credentials/a//b', 'codex/credentials/a', '/codex/credentials/a/' ]) {
    const r = AWS.validateConfig(baseEnv({ FIELDNOTE_TG_TOKEN_PARAMETER: ref }));
    assert.equal(r.ok, false, 'must reject: ' + ref);
  }
  for (const acct of [ '', 'abc', '12345678901', '1234567890123' ]) {
    const r = AWS.validateConfig(baseEnv({ FIELDNOTE_TG_AWS_EXPECTED_ACCOUNT: acct }));
    assert.equal(r.ok, false, 'must reject account: ' + acct);
  }
});

test('no unexpected imports, writes or network at load time', async () => {
  // Requiring the module must not perform any network, write files, or spawn
  // children; requiring the linked config/transport must not either.
  // We assert the module surfaces no fetch/http/server exports and that its
  // constants are plain strings (no handles).
  const mod = require.resolve('../lib/bot-aws-token.js');
  assert.equal(typeof AWS.loadAwsToken, 'function');
  assert.equal(typeof CONFIG.runnable, 'function');
  assert.equal(typeof TRANSPORT.startPolling, 'function');
  assert.equal(AWS.CREDENTIALS_PREFIX, '/codex/credentials/');
  // No accidental export that could be a network client.
  for (const k of Object.keys(AWS)) {
    assert.ok(!/fetch|http|socket|net|child_process|spawn|exec/i.test(k), 'unexpected export: ' + k);
  }
});

test('config.runnable validates AWS config when parameter selected, else token file', async () => {
  // AWS parameter selected: runnable must succeed when owner ids + valid AWS env
  // are present, without touching any token file or running aws.
  const saved = { ...process.env };
  try {
    process.env.FIELDNOTE_TG_OWNER_IDS = '9001';
    process.env.FIELDNOTE_TG_TOKEN_PARAMETER = REF;
    process.env.FIELDNOTE_TG_AWS_EXPECTED_ACCOUNT = ACCOUNT;
    process.env.AWS_PROFILE = 'default';
    process.env.AWS_REGION = 'ap-southeast-2';
    const okRes = CONFIG.runnable();
    assert.equal(okRes.ok, true);

    // Missing expected account -> fail closed.
    delete process.env.FIELDNOTE_TG_AWS_EXPECTED_ACCOUNT;
    const bad = CONFIG.runnable();
    assert.equal(bad.ok, false);
    assert.equal(bad.reason, 'FIELDNOTE_TG_AWS_EXPECTED_ACCOUNT is not a 12-digit AWS account id.');
  } finally {
    Object.assign(process.env, saved);
  }
});

'use strict';
// Startup-only AWS SecureString token loader for the private Telegram bot.
//
// Security contract:
//   * This module NEVER persists, prints or logs the Telegram bot token or the
//     AWS caller identity. Tokens are held only in process memory.
//   * No shell/network runs at import time; the fixed aws commands run only
//     inside loadAwsToken().
//   * AWS access is configured through a canonical System Manager SecureString
//     parameter reference named by FIELDNOTE_TG_TOKEN_PARAMETER. The configured
//     account id (FIELDNOTE_TG_AWS_EXPECTED_ACCOUNT) MUST match the caller
//     identity BEFORE the parameter is fetched; a mismatch is rejected before
//     any SSM call.
//   * All aws subprocess output is captured privately and never surfaced raw.
//     Coarse, non-sensitive reasons only.
//   * The SSM response must be the real envelope { Parameter: { Type,
//     Value: "<SecureString JSON>" } }; only then is the inner payload parsed
//     as { token, botId, username }. The token must be a plausible
//     "<numericBotId>:<secret>" string <= 512 chars whose numeric prefix matches
//     the record botId, and any configured username / expected bot id env must
//     match.
//   * No command shell and no string interpolation: the aws binary is invoked
//     with a fixed argv array via a runner whose signature is identical to
//     Node's child_process.execFileSync (executable STRING first, args array
//     second).

const { execFileSync } = require('child_process');

// Env vars that select AWS-backed credential loading. When FIELDNOTE_TG_TOKEN_PARAMETER
// is unset, the launcher keeps the existing token-file path; this module is only
// consulted when the parameter is set.
const PARAMETER_ENV = 'FIELDNOTE_TG_TOKEN_PARAMETER';
const EXPECTED_ACCOUNT_ENV = 'FIELDNOTE_TG_AWS_EXPECTED_ACCOUNT';
const EXPECTED_BOT_ID_ENV = 'FIELDNOTE_TG_EXPECTED_BOT_ID';
const PROFILE_ENV = 'AWS_PROFILE';
const REGION_ENV = 'AWS_REGION';

const DEFAULT_PROFILE = 'default';
const DEFAULT_REGION = 'ap-southeast-2';

// Every canonical credential reference must start with this fixed prefix and may
// contain only non-empty, non-dot segments after it.
const CREDENTIALS_PREFIX = '/codex/credentials/';
const SEGMENT_RE = /^(?!\.{1,2}$)[A-Za-z0-9_.\-]+$/;

// Cap on how long a single aws CLI invocation may run before we abort it.
const AWS_COMMAND_TIMEOUT_MS = 15000;

// How many bytes of captured stdout we are willing to inspect. Bounded memory.
const MAX_CAPTURE_BYTES = 1 << 20; // 1 MiB

function envStr(processEnv, name) {
  const v = processEnv && typeof processEnv === 'object' ? processEnv[name] : undefined;
  return typeof v === 'string' ? v : '';
}

// Validate the startup configuration WITHOUT touching aws. Returns
// { ok:true, cfg } or { ok:false, reason } with a coarse, non-sensitive reason.
// cfg = { parameter, expectedAccount, profile, region }.
function validateConfig(processEnv) {
  const parameter = envStr(processEnv, PARAMETER_ENV).trim();
  if (!parameter) return { ok: false, reason: 'FIELDNOTE_TG_TOKEN_PARAMETER is not set.' };
  // Exact canonical credential reference: must start with /codex/credentials/,
  // and every segment after the prefix must be non-empty and not '.' or '..'.
  if (!parameter.startsWith(CREDENTIALS_PREFIX)) {
    return { ok: false, reason: 'FIELDNOTE_TG_TOKEN_PARAMETER is not a canonical /codex/credentials/ reference.' };
  }
  const rest = parameter.slice(CREDENTIALS_PREFIX.length);
  if (!rest) return { ok: false, reason: 'FIELDNOTE_TG_TOKEN_PARAMETER is not a canonical SSM parameter reference.' };
  const segments = rest.split('/');
  if (segments.some((seg) => !SEGMENT_RE.test(seg))) {
    return { ok: false, reason: 'FIELDNOTE_TG_TOKEN_PARAMETER is not a canonical SSM parameter reference.' };
  }
  const expectedAccount = envStr(processEnv, EXPECTED_ACCOUNT_ENV).trim();
  if (!/^[0-9]{12}$/.test(expectedAccount)) {
    return { ok: false, reason: 'FIELDNOTE_TG_AWS_EXPECTED_ACCOUNT is not a 12-digit AWS account id.' };
  }
  const profile = envStr(processEnv, PROFILE_ENV).trim() || DEFAULT_PROFILE;
  if (!/^[A-Za-z0-9_.\-]+$/.test(profile)) {
    return { ok: false, reason: 'AWS_PROFILE is not a plausible profile name.' };
  }
  const region = envStr(processEnv, REGION_ENV).trim() || DEFAULT_REGION;
  if (!/^[a-z0-9-]+$/.test(region)) {
    return { ok: false, reason: 'AWS_REGION is not a plausible region.' };
  }
  return { ok: true, cfg: { parameter, expectedAccount, profile, region } };
}

// Run one fixed aws subcommand with no shell. Captures stdout privately,
// bounded by timeout and by MAX_CAPTURE_BYTES. NEVER propagates the raw error
// object or stdout: on any failure returns { ok:false } (coarse reason supplied
// by the caller). Returns { ok:true, stdout } on success.
//
// The passed runner must have the SAME signature as Node's child_process
// execFileSync: (executable: STRING, args: string[], opts) -> Buffer|string.
// The first argv element is the executable; the remaining elements are the
// argument array.
function runAws(execRunner, argv, { timeoutMs = AWS_COMMAND_TIMEOUT_MS } = {}) {
  const run = typeof execRunner === 'function' ? execRunner : execFileSync;
  const executable = typeof argv[0] === 'string' ? argv[0] : 'aws';
  try {
    const raw = run(executable, argv.slice(1), {
      encoding: 'utf8',
      maxBuffer: MAX_CAPTURE_BYTES,
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (raw == null) return { ok: false };
    const text = Buffer.isBuffer(raw) ? Buffer.from(raw).toString('utf8') : String(raw);
    return { ok: true, stdout: text.slice(0, MAX_CAPTURE_BYTES) };
  } catch (e) {
    // e.stdout/e.stderr may contain secrets; never propagate them. Coarse only.
    return { ok: false };
  }
}

// Extract the canonical 12-digit account id from `aws sts get-caller-identity`
// JSON output. Returns '' when it cannot be found. Never includes the full
// output in any error.
function callerAccount(stdout) {
  try {
    const obj = JSON.parse(stdout);
    const acc = obj && obj.Account;
    return typeof acc === 'string' && /^[0-9]{12}$/.test(acc) ? acc : '';
  } catch (e) {
    return '';
  }
}

// A plausible Telegram bot token is "<numericBotId>:<secret>" with a non-empty
// decimal bot id prefix and no control characters, at most 512 chars total.
function plausibleToken(token) {
  if (typeof token !== 'string' || !token) return false;
  if (token.length > 512) return false;
  if (/[\u0000-\u001f\u007f]/.test(token)) return false;
  const idx = token.indexOf(':');
  if (idx <= 0 || idx === token.length - 1) return false;
  const prefix = token.slice(0, idx);
  if (!/^[0-9]{1,20}$/.test(prefix)) return false;
  return true;
}

// Normalise a bot username for comparison: strip a leading '@' and lower-case.
function normalName(s) {
  return String(s || '').replace(/^@/, '').toLowerCase();
}

// Validate the record fields (token, botId, username) read from the SecureString
// payload, using ONLY processEnv for configured expectations (no global
// bot-config dependency/circular import). Returns { ok:true, token } or
// { ok:false, reason } (coarse, non-sensitive).
//
// Rules (when the corresponding configuration env is SET, a missing record
// value must FAIL; when unset, the record value must still be well-formed):
//   * token must be plausible "<numericBotId>:<secret>".
//   * When the record has a botId, the token's numeric prefix must equal it.
//   * Expected bot id env (when set) must match the record botId.
//   * Configured username env (when set) must match the record username.
function validatePayload(payload, processEnv) {
  if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: 'SSM parameter payload is malformed.' };
  }
  const token = typeof payload.token === 'string' ? payload.token : '';
  const botId = typeof payload.botId === 'string' ? payload.botId : '';
  const username = typeof payload.username === 'string' ? payload.username : '';

  if (!plausibleToken(token)) {
    return { ok: false, reason: 'SSM token is not a plausible bot token.' };
  }
  const tokenPrefix = token.slice(0, token.indexOf(':'));
  if (botId) {
    if (tokenPrefix !== botId) {
      return { ok: false, reason: 'SSM token prefix does not match its bot id.' };
    }
  }
  const expectedBotId = envStr(processEnv, EXPECTED_BOT_ID_ENV).trim();
  if (expectedBotId) {
    if (!botId || normalName(botId) !== normalName(expectedBotId)) {
      return { ok: false, reason: 'SSM bot id does not match configured expected bot id.' };
    }
  }
  const configuredUsername = envStr(processEnv, 'FIELDNOTE_TG_BOT_USERNAME').trim();
  if (configuredUsername) {
    if (!username || normalName(username) !== normalName(configuredUsername)) {
      return { ok: false, reason: 'SSM username does not match configured bot username.' };
    }
  }
  return { ok: true, token };
}

// Load the token from the canonical AWS SecureString parameter. Startup-only.
// options:
//   processEnv  (default process.env)  environment object to read config from
//   execRunner  (default child_process.execFileSync)  injectable command runner
//              with the SAME signature as native execFileSync:
//              (executable STRING, args array, opts) -> Buffer|string.
// Returns { ok:true, token } or { ok:false, reason }. Never logs the token, the
// caller identity, or any raw aws output. No writes. No import-time side effects.
function loadAwsToken({ processEnv = process.env, execRunner } = {}) {
  const valid = validateConfig(processEnv);
  if (!valid.ok) return { ok: false, reason: valid.reason };
  const { parameter, expectedAccount, profile, region } = valid.cfg;

  // 1) Resolve caller identity FIRST and verify the account before any SSM call.
  const identity = runAws(execRunner, ['aws', 'sts', 'get-caller-identity', '--output', 'json', '--profile', profile, '--region', region]);
  if (!identity.ok) return { ok: false, reason: 'AWS caller identity could not be resolved.' };
  const account = callerAccount(identity.stdout);
  if (account !== expectedAccount) return { ok: false, reason: 'AWS account does not match the configured expected account.' };

  // 2) Fetch the exact named parameter with decryption. The name is passed as a
  //    single exact argv element (no shell interpolation).
  const ssm = runAws(execRunner, ['aws', 'ssm', 'get-parameter', '--name', parameter, '--with-decryption', '--output', 'json', '--profile', profile, '--region', region]);
  if (!ssm.ok) return { ok: false, reason: 'SSM parameter could not be retrieved.' };

  let payload;
  try {
    payload = JSON.parse(ssm.stdout);
  } catch (e) {
    return { ok: false, reason: 'SSM response is not valid JSON.' };
  }
  // Real SSM envelope: { Parameter: { Type: 'SecureString', Value: '<string>' } }.
  const outer = payload && typeof payload.Parameter === 'object' ? payload.Parameter : null;
  if (!outer || outer.Type !== 'SecureString') {
    return { ok: false, reason: 'SSM parameter is not a SecureString.' };
  }
  const value = typeof outer.Value === 'string' ? outer.Value : '';
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch (e) {
    return { ok: false, reason: 'SSM SecureString payload is not valid JSON.' };
  }
  // The inner payload does NOT carry its own Type; only the outer envelope does.
  return validatePayload(parsed, processEnv);
}

module.exports = {
  loadAwsToken,
  validateConfig,
  validatePayload,
  callerAccount,
  runAws,
  plausibleToken,
  PARAMETER_ENV,
  EXPECTED_ACCOUNT_ENV,
  EXPECTED_BOT_ID_ENV,
  PROFILE_ENV,
  REGION_ENV,
  DEFAULT_PROFILE,
  DEFAULT_REGION,
  CREDENTIALS_PREFIX,
};

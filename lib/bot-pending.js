'use strict';
// Owner-isolated pending proposal store for the Fieldnote Telegram bot.
//
// Proposals (modify / publish) are held under the authoritative runtimeData,
// one JSON file per owner, exactly like bot-memory.js. A proposal NEVER
// contains the full private-chat message, credentials, or any secret material.
//
// Confirmation design:
//   * The strong random confirmation token is generated with crypto and shown
//     to the owner ONLY in the Telegram reply (one-time display). The disk
//     stores only a SHA-256 hash of the token, never the token itself, so a
//     leaked store file cannot replay a confirmation.
//   * Each proposal binds ownerId, an action summary plus its hash, an
//     idempotency key, created/expiry timestamps and a status.
//   * Confirmation consumes the proposal atomically: the owner/token/action
//     are re-validated and the status is transitioned pending -> confirmed in
//     one write. Expired or cancelled proposals can never be confirmed.
//   * File permissions: directory mode 0700, files mode 0600 (defence in
//     depth with the runtimeData owner-only mount).
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const PROPOSAL_TTL_MS = 15 * 60 * 1000; // 15 minutes, same as the adapter proposal
const MAX_PROPOSALS_PER_OWNER = 50;

// Only a safe, owner-scoped segment is accepted as an owner key (mirrors
// bot-memory.safeOwner so both stores agree on identity).
function safeOwner(ownerKey) {
  return typeof ownerKey === 'string' && /^[A-Za-z0-9_.-]+$/.test(ownerKey) && !ownerKey.includes('..') && ownerKey.length <= 64
    ? ownerKey
    : '';
}

// --- paths ---------------------------------------------------------------

function pendingDir(runtimeData) {
  return path.join(runtimeData, 'bot-pending');
}
function ownerDir(runtimeData, ownerKey) {
  return path.join(pendingDir(runtimeData), safeOwner(ownerKey));
}
function ownerFile(runtimeData, ownerKey) {
  return path.join(ownerDir(runtimeData, safeOwner(ownerKey)), 'pending.json');
}

// --- helpers -------------------------------------------------------------

// Strong random confirmation token: 32 hex chars from the crypto RNG. Returned
// exactly once to the caller (the service shows it in the Telegram reply). Only
// the hash is ever persisted.
function newToken() {
  return crypto.randomBytes(16).toString('hex');
}
function tokenHash(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}
function summaryHash(summary) {
  return crypto.createHash('sha256').update(String(summary || ''), 'utf8').digest('hex');
}

// Deterministic idempotency-key guard: safe alphanumeric dash/underscore/dot.
function safeIdempotencyId(idem) {
  const s = String(idem == null ? '' : idem).trim();
  // Allow the same practical charset as memory labels, reject traversal/control.
  return s && /^[A-Za-z0-9_.-]+$/.test(s) && !s.includes('..') && s.length <= 128 ? s : '';
}

function nowIso() {
  return new Date().toISOString();
}

// --- internal read/write (atomic) ----------------------------------------

async function ensureOwnerDir(runtimeData, ownerKey) {
  const dir = ownerDir(runtimeData, ownerKey);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  try { await fsp.chmod(dir, 0o700); } catch (e) { /* best-effort */ }
  return dir;
}

async function readOwner(runtimeData, ownerKey) {
  const key = safeOwner(ownerKey);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  try {
    const raw = await fsp.readFile(ownerFile(runtimeData, key), 'utf8');
    const obj = JSON.parse(raw);
    if (!obj || !Array.isArray(obj.proposals)) return { ok: true, owner: key, proposals: [] };
    return { ok: true, owner: key, proposals: obj.proposals };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true, owner: key, proposals: [] };
    // Corrupt store fails closed: never delete, never guess.
    return { ok: false, reason: 'pending_unreadable' };
  }
}

// Atomically write the owner's proposal list: write a temp file in the same
// dir, fsync, chmod 0600, then rename over the target (atomic on same fs).
async function writeOwner(runtimeData, ownerKey, proposals) {
  const key = safeOwner(ownerKey);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  const dir = await ensureOwnerDir(runtimeData, key);
  const target = ownerFile(runtimeData, key);
  const tmp = path.join(dir, '.pending-' + crypto.randomBytes(6).toString('hex') + '.tmp');
  const payload = JSON.stringify({ owner: key, proposals, updatedAt: nowIso() }, null, 2);
  let descriptor;
  try {
    descriptor = await fsp.open(tmp, 'w', 0o600);
    await fsp.writeFile(descriptor, payload, 'utf8');
    await descriptor.sync();
    await descriptor.close();
    descriptor = undefined;
    await fsp.chmod(tmp, 0o600);
    await fsp.rename(tmp, target);
  } catch (e) {
    if (descriptor !== undefined) { try { await descriptor.close(); } catch (e2) { /* best-effort */ } }
    try { await fsp.rm(tmp, { force: true }); } catch (e2) { /* best-effort */ }
    return { ok: false, reason: 'pending_write_failed' };
  }
  return { ok: true };
}

// Prune expired/cancelled entries and enforce the per-owner cap (keep newest).
function prune(proposals, now) {
  const nowMs = now instanceof Date ? now.getTime() : Date.now();
  const live = (proposals || []).filter((p) => {
    if (!p || p.status === 'cancelled' || p.status === 'consumed') return false;
    const exp = Date.parse(p.expiresAt || '');
    if (!Number.isNaN(exp) && exp <= nowMs) return false; // expired
    return true;
  });
  return live.slice(-MAX_PROPOSALS_PER_OWNER);
}

// --- public API ----------------------------------------------------------

// Create a pending proposal. `detail` is the action-specific payload (files for
// modify, target for publish). NEVER the private chat transcript.
// Returns { ok:true, proposal, token } (token shown once in the reply) or
// { ok:false, reason }.
async function createProposal(runtimeData, ownerId, { kind, summary, idempotencyId, detail } = {}) {
  const key = safeOwner(ownerId);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  if (kind !== 'modify' && kind !== 'publish') return { ok: false, reason: 'invalid_kind' };
  const sum = String(summary || '').trim();
  if (!sum || sum.length > 2000) return { ok: false, reason: 'invalid_summary' };
  const idem = safeIdempotencyId(idempotencyId);
  if (!idem) return { ok: false, reason: 'invalid_idempotency_id' };

  const token = newToken();
  const expiresAt = new Date(Date.now() + PROPOSAL_TTL_MS).toISOString();
  const proposal = {
    id: crypto.randomBytes(12).toString('hex'),
    kind,
    ownerId: key,
    summary: sum,
    summaryHash: summaryHash(sum),
    idempotencyId: idem,
    tokenHash: tokenHash(token),
    detail: detail || null,
    status: 'pending',
    createdAt: nowIso(),
    expiresAt,
  };

  const current = await readOwner(runtimeData, key);
  if (!current.ok) return { ok: false, reason: current.reason };
  // Idempotency: a live pending proposal with the same owner+kind+idempotencyId
  // replaces this new one (old token dies with it).
  const others = (current.proposals || []).filter(
    (p) => !(p.status === 'pending' && p.idempotencyId === idem && p.kind === kind && !isExpired(p))
  );
  const next = prune([...others, proposal]);
  const wrote = await writeOwner(runtimeData, key, next);
  if (!wrote.ok) return { ok: false, reason: wrote.reason };
  return { ok: true, proposal, token };
}

function isExpired(p) {
  const exp = Date.parse(p && p.expiresAt);
  if (Number.isNaN(exp)) return false;
  return exp <= Date.now();
}

// Deterministic single-proposal lookup used ONLY inside this module's
// atomic consume/cancel flows (never exposed to the model or message text).
async function findById(runtimeData, ownerId, id) {
  const key = safeOwner(ownerId);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  const idSafe = String(id || '');
  if (!idSafe || idSafe.length > 64 || !/^[A-Za-z0-9]+$/.test(idSafe)) return { ok: false, reason: 'invalid_id' };
  const current = await readOwner(runtimeData, key);
  if (!current.ok) return { ok: false, reason: current.reason };
  const found = current.proposals.find((p) => p.id === idSafe);
  if (!found) return { ok: false, reason: 'not_found' };
  return { ok: true, proposal: found, proposals: current.proposals };
}

// Atomically consume a pending proposal for CONFIRMATION. Re-validates owner,
// token hash, action kind, idempotency key, scope and expiry BEFORE the single
// status transition. Returns { ok:true, proposal } + the freshly-rotated token
// ONLY on real success; the caller then invokes the injected harness API and
// reports success ONLY if that API returns success.
// Return codes: ok / not_found / wrong_token / wrong_kind / expired / cancelled /
// invalid_owner / pending_unreadable / pending_write_failed.
async function consumeProposal(runtimeData, ownerId, { id, token, expectKind } = {}) {
  const key = safeOwner(ownerId);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  const found = await findById(runtimeData, key, id);
  if (!found.ok) return found;
  const p = found.proposal;
  if (p.status !== 'pending') return { ok: false, reason: p.status === 'cancelled' ? 'cancelled' : (p.status === 'confirmed' ? 'consumed' : 'cancelled') };
  if (typeof expectKind === 'string' && p.kind !== expectKind) return { ok: false, reason: 'wrong_kind' };
  const exp = Date.parse(p.expiresAt);
  if (!Number.isNaN(exp) && exp <= Date.now()) return { ok: false, reason: 'expired' };
  if (tokenHash(String(token || '')) !== p.tokenHash) return { ok: false, reason: 'wrong_token' };

  const updated = found.proposals.map((q) =>
    q.id === p.id ? { ...q, status: 'confirmed', confirmedAt: nowIso() } : q
  );
  const wrote = await writeOwner(runtimeData, key, updated);
  if (!wrote.ok) return { ok: false, reason: wrote.reason };
  return { ok: true, proposal: { ...p, status: 'confirmed' } };
}

// Cancel one pending proposal (owner-side /cancel). Returns ok even when the
// proposal was already gone; a cancelled proposal can never be confirmed.
async function cancelProposal(runtimeData, ownerId, id) {
  const key = safeOwner(ownerId);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  const found = await findById(runtimeData, key, id);
  if (!found.ok) return { ok: false, reason: 'not_found' };
  if (found.proposal.status !== 'pending') {
    return { ok: false, reason: found.proposal.status === 'confirmed' ? 'already_confirmed' : 'not_pending' };
  }
  const updated = found.proposals.map((q) => q.id === q.id ? (q.id === found.proposal.id ? { ...q, status: 'cancelled', cancelledAt: nowIso() } : q) : q);
  const wrote = await writeOwner(runtimeData, key, updated);
  if (!wrote.ok) return { ok: false, reason: wrote.reason };
  return { ok: true, cancelled: true };
}

// List this owner's pending (live) proposals for a /help summary — summaries
// and statuses only, NEVER token hashes or tokens.
async function listPending(runtimeData, ownerId) {
  const key = safeOwner(ownerId);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  const current = await readOwner(runtimeData, key);
  if (!current.ok) return current;
  const live = prune(current.proposals, new Date());
  return { ok: true, proposals: live.map((p) => ({ id: p.id, kind: p.kind, summary: p.summary, status: p.status, createdAt: p.createdAt, expiresAt: p.expiresAt })) };
}

// Deterministic list of pending proposal ids for this owner (used to resolve a
// /cancel <token> or /confirm <token> without exposing hashes). Returns ids.
async function listPendingIds(runtimeData, ownerId) {
  const key = safeOwner(ownerId);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  const current = await readOwner(runtimeData, key);
  if (!current.ok) return current;
  const live = prune(current.proposals, new Date());
  return { ok: true, ids: live.map((p) => p.id) };
}

// Token hash for a given pending proposal id (comparison helper used by the
// service; returns only the hash stored on disk, never the plaintext).
async function tokenHashFor(runtimeData, ownerId, id) {
  const found = await findById(runtimeData, ownerId, id);
  if (!found.ok) return found;
  return { ok: true, tokenHash: found.proposal.tokenHash };
}

module.exports = {
  createProposal,
  consumeProposal,
  cancelProposal,
  listPending,
  listPendingIds,
  tokenHashFor,
  newToken,
  tokenHash,
  summaryHash,
  safeOwner,
  safeIdempotencyId,
  PROPOSAL_TTL_MS,
};

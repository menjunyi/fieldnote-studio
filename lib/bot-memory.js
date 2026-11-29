'use strict';
// Independent, owner-isolated bot memory stored under the authoritative runtime
// data directory. NEVER under the repository, never in Git, never in the site.
//
// Layout (guest-only authoritative path, e.g. /home/agentau/.local/share/...):
//   <runtimeData>/bot-memory/<ownerId>/memory.json
// Each owner has ONE file; each entry is tiny and keyed by a short label.
// No credentials (Telegram token, Agentaus key) are ever stored here.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

// Only a safe, owner-scoped segment is accepted as an owner key.
function safeOwner(ownerKey) {
  return typeof ownerKey === 'string' && /^[A-Za-z0-9_.-]+$/.test(ownerKey) && !ownerKey.includes('..') && ownerKey.length <= 64
    ? ownerKey
    : '';
}

function memoryDir(runtimeData) {
  return path.join(runtimeData, 'bot-memory');
}
function memoryFile(runtimeData, ownerKey) {
  return path.join(memoryDir(runtimeData), safeOwner(ownerKey), 'memory.json');
}

async function readOwner(runtimeData, ownerKey) {
  const key = safeOwner(ownerKey);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  try {
    const raw = await fsp.readFile(memoryFile(runtimeData, key), 'utf8');
    const obj = JSON.parse(raw);
    return { ok: true, owner: key, entries: Array.isArray(obj.entries) ? obj.entries : [] };
  } catch (e) {
    // Absent file == empty memory; corrupt file fails closed (never clears).
    if (e && e.code === 'ENOENT') return { ok: true, owner: key, entries: [] };
    return { ok: false, reason: 'memory_unreadable' };
  }
}

// Append or replace a labelled memory entry for the owner. Small, capped.
// label: short string (<=80 chars); value: string (<=2000 chars).
async function writeOwner(runtimeData, ownerKey, label, value) {
  const key = safeOwner(ownerKey);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  const lab = String(label || '').trim();
  if (!lab || lab.length > 80) return { ok: false, reason: 'invalid_label' };
  const val = String(value == null ? '' : value);
  if (val.length > 2000) return { ok: false, reason: 'value_too_large' };
  const dir = path.join(memoryDir(runtimeData), key);
  await fsp.mkdir(dir, { recursive: true });
  const file = memoryFile(runtimeData, key);
  const current = await readOwner(runtimeData, key);
  const entries = (current.ok && current.entries ? current.entries : []).filter((e) => e.label !== lab);
  entries.push({ label: lab, value: val, updatedAt: new Date().toISOString() });
  // Keep the file small: at most 200 entries per owner.
  const capped = entries.slice(-200);
  await fsp.writeFile(file, JSON.stringify({ owner: key, entries: capped }, null, 2), 'utf8');
  return { ok: true };
}

// Delete one label (or, when label is '*', the whole owner memory file).
async function clearOwner(runtimeData, ownerKey, label) {
  const key = safeOwner(ownerKey);
  if (!key) return { ok: false, reason: 'invalid_owner' };
  const file = memoryFile(runtimeData, key);
  if (label === '*') {
    try { await fsp.rm(path.join(memoryDir(runtimeData), key), { recursive: true, force: true }); } catch (e) { /* best-effort */ }
    return { ok: true, cleared: true };
  }
  const current = await readOwner(runtimeData, key);
  if (!current.ok) return { ok: false, reason: 'memory_unreadable' };
  const remaining = current.entries.filter((e) => e.label !== label);
  await fsp.writeFile(file, JSON.stringify({ owner: key, entries: remaining }, null, 2), 'utf8');
  return { ok: true, cleared: true };
}

module.exports = { readOwner, writeOwner, clearOwner, memoryDir, memoryFile, safeOwner };

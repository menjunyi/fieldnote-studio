'use strict';
// JSON file persistence layer (isolated local store, Node built-ins only).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class Store {
  // dir: absolute path to the JSON persistence directory (inside the project).
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, 'db.json');
    this.lock = Promise.resolve();
    this.data = this._load();
  }

  _defaultData() {
    return { users: {}, sessions: {}, businesses: {}, replies: {}, nextIds: { user: 1, business: 1, reply: 1 } };
  }

  _load() {
    let raw;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      // File missing entirely -> first run, start with defaults (synthetic store).
      return this._defaultData();
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      // Corrupt JSON: NEVER silently discard and rebuild an empty store, because
      // that would destroy the user's data. Preserve the original file under a
      // dated .corrupt-<timestamp> name and raise a recoverable error so the
      // server refuses to start (operator can restore). The original is kept.
      const ts = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
      const backup = this.file + '.corrupt-' + ts;
      try { fs.copyFileSync(this.file, backup); } catch (e2) { /* best-effort */ }
      const err = new Error('DATA_CORRUPT');
      err.code = 'DATA_CORRUPT';
      err.message = 'Store file is corrupt JSON; original preserved at ' + backup;
      err.backupPath = backup;
      throw err;
    }
    if (parsed && typeof parsed === 'object') return parsed;
    // Valid JSON but not an object (e.g. a bare string/number/array): preserve
    // and fail loudly rather than silently starting an empty library.
    const ts = new Date().toISOString().replace(/[^0-9]/g, '').slice(0, 14);
    const backup = this.file + '.corrupt-' + ts;
    try { fs.copyFileSync(this.file, backup); } catch (e2) { /* best-effort */ }
    const err = new Error('DATA_CORRUPT');
    err.code = 'DATA_CORRUPT';
    err.message = 'Store file is not a valid object; original preserved at ' + backup;
    err.backupPath = backup;
    throw err;
  }

  // Atomic-ish write: write temp then rename.
  _persist() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmp, this.file);
  }

  // Synchronous write helper. All mutations run on the calling thread; the Node
  // event loop guarantees single-threaded execution, so no interleaving occurs.
  // NOTE: this mutates this.data BEFORE persisting. If the persist itself throws,
  // the in-memory state is left ahead of the file. Callers that need guaranteed
  // all-or-nothing behaviour (facts + audit in one commit) must use _txAtomic.
  _tx(fn) {
    try {
      const result = fn(this.data);
      this._persist();
      return result;
    } catch (e) {
      throw e;
    }
  }

  // Atomic write helper with MEMORY ROLLBACK. Applies fn to a deep clone; only on
  // success is this.data swapped AND persisted. If fn throws OR the persist
  // (tmp write / rename) fails, this.data is left byte-identical to the last
  // successfully persisted snapshot, so in-memory and reopened-on-disk state
  // always agree. The store remains fully usable afterwards.
  _txAtomic(fn) {
    const prior = JSON.parse(JSON.stringify(this.data));
    const staged = JSON.parse(JSON.stringify(prior));
    let result;
    try {
      result = fn(staged);
    } catch (e) {
      this.data = prior; // fn threw mid-stage: keep prior committed state
      throw e;
    }
    const saved = this.data;
    this.data = staged;
    try {
      this._persist();
    } catch (e) {
      this.data = prior; // persist failed: roll back memory to last good state
      throw e;
    }
    return result;
  }
  fetchFact(businessId, key) {
    const b = this.data.businesses[businessId];
    if (!b || !b.facts) return null;
    const f = b.facts[key];
    return f ? { value: f.value, confirmed: f.confirmed === true } : null;
  }
  // Single canonical commit: applies accepted facts AND the review audit events in
  // ONE atomic stage (memory + disk) for an owner+brand+digest. If anything in
  // this commit fails (validation throw, tmp write, or rename), NOTHING is applied
  // — in-memory this.data is rolled back and the reopened-on-disk file is
  // unchanged, so there can never be a confirmed fact without its audit.
  //   facts:      [{ key, value, note }]   (already-validated accepted facts)
  //   auditKey:   '<ownerId>::<businessId>::<digestId>'
  //   events:     review audit events to APPEND for that digest (idempotency is
  //               handled by the caller BEFORE calling — this method only commits)
  // Returns { facts: [...applied], events: [...audit events for auditKey] }.
  commitReviews(businessId, { facts, auditKey, events }) {
    return this._txAtomic((d) => {
      const b = d.businesses[businessId];
      if (!b) throw new Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      // apply accepted facts
      if (!b.facts) b.facts = {};
      const applied = [];
      for (const op of Array.isArray(facts) ? facts : []) {
        if (!op || typeof op.key !== 'string' || !op.key) continue;
        b.facts[op.key] = {
          value: String(op.value),
          confirmed: true,
          note: op.note ? String(op.note) : '',
          updatedAt: new Date().toISOString(),
        };
        applied.push({ key: op.key, ...b.facts[op.key] });
      }
      // append review audit events (owner/brand/digest-scoped)
      if (!d.reviewAudit) d.reviewAudit = {};
      if (!d.reviewAudit[auditKey]) d.reviewAudit[auditKey] = [];
      for (const ev of Array.isArray(events) ? events : []) {
        d.reviewAudit[auditKey].push(ev);
      }
      return {
        id: businessId,
        facts: applied,
        events: d.reviewAudit[auditKey],
      };
    });
  }
  // Read committed review audit events for an owner+brand+digest (never mutates).
  getAuditEvents(auditKey) {
    const list = (this.data.reviewAudit || {})[auditKey];
    return Array.isArray(list) ? list.map((e) => ({ ...e })) : [];
  }

  // ----- users -----
  createUser({ email, passwordHash, role, name }) {
    return this._tx((d) => {
      const emailKey = email.toLowerCase();
      if (d.users[emailKey]) {
        const err = new Error('EMAIL_TAKEN');
        err.code = 'EMAIL_TAKEN';
        throw err;
      }
      const id = 'u' + d.nextIds.user++;
      const user = {
        id,
        email: emailKey,
        name: name || emailKey,
        role: role || 'owner', // owner | editor | admin
        passwordHash,
        createdAt: new Date().toISOString(),
      };
      d.users[emailKey] = user;
      return { id: user.id, email: user.email, role: user.role, name: user.name };
    });
  }

  getUserByEmail(email) {
    return this.data.users[(email || '').toLowerCase()] || null;
  }
  getUserById(id) {
    return Object.values(this.data.users).find((u) => u.id === id) || null;
  }

  // ----- sessions -----
  // Session tokens are random; stored only in the isolated JSON store (in-memory mapping in app).
  createSession(userId) {
    const token = crypto.randomBytes(32).toString('hex');
    this._tx((d) => {
      d.sessions[token] = { userId, createdAt: new Date().toISOString() };
      return token;
    });
    return token;
  }
  getSession(token) {
    const s = (this.data.sessions || {})[token];
    if (!s) return null;
    const user = this.getUserById(s.userId);
    return user ? { token, user } : null;
  }
  deleteSession(token) {
    this._tx((d) => {
      delete d.sessions[token];
      return true;
    });
  }

  // ----- businesses (brands) -----
  createBusiness({ ownerId, name }) {
    return this._tx((d) => {
      const id = 'b' + d.nextIds.business++;
      const biz = {
        id,
        ownerId,
        name,
        facts: {}, // factKey -> { value, confirmed: boolean, note }
        switchOrder: 0,
        createdAt: new Date().toISOString(),
      };
      if (!d.businesses[id]) d.businesses[id] = biz;
      else throw new Object.assign(new Error('ID_CONFLICT'), { code: 'ID_CONFLICT' });
      return { id: biz.id, name: biz.name };
    });
  }
  getBusiness(id) {
    return (this.data.businesses || {})[id] || null;
  }
  listBusinesses(ownerId) {
    return Object.values(this.data.businesses || {})
      .filter((b) => b.ownerId === ownerId)
      .sort((a, b) => a.switchOrder - b.switchOrder)
      .map((b) => ({ id: b.id, name: b.name, facts: b.facts }));
  }
  setFact(businessId, key, { value, confirmed, note }) {
    return this._tx((d) => {
      const b = d.businesses[businessId];
      if (!b) throw new Object.assign(new Error('NOT_FOUND'), { code: 'NOT_FOUND' });
      b.facts[key] = {
        value: String(value),
        confirmed: confirmed === true,
        note: note ? String(note) : '',
        updatedAt: new Date().toISOString(),
      };
      return { id: businessId, key, ...b.facts[key] };
    });
  }

  // ----- replies (per-user, per-brand, versioned history) -----
  // Replies are keyed by `${ownerId}::${businessId}` so users and brands are
  // isolated from each other. Each record holds an ordered array of reply items
  // (newest first). A single logical thread shares one threadId; revisions add
  // a NEW item (prior versions are retained, never overwritten).
  //
  // Versioning contract (Round 10):
  //   * Each NEW customer question via generate() creates a NEW thread with a
  //     brand-new threadId and becomes version 1 of that thread.
  //   * A revise() call targets an existing reply/thread and adds a NEW
  //     immutable version (2, 3, ...) of that SAME thread; prior versions are
  //     never overwritten.
  //   * legacy records written before the version field existed have
  //     `version: null`, which the UI must label honestly as "un-numbered" —
  //     we never fabricate a number for pre-existing data. When a legacy thread
  //     receives its first revision, the new item is assigned the next number
  //     AFTER the highest real number found on that thread (so it never collides
  //     with or pretends to replace prior un-numbered versions).
  repliesKey(ownerId, businessId) {
    return `${ownerId}::${businessId}`;
  }
  // Highest real (numeric) version on a thread, or 0 if none is numbered.
  _threadMaxVersion(list, threadId) {
    let max = 0;
    for (const r of list) {
      if (r.threadId === threadId && Number.isInteger(r.version) && r.version > max) max = r.version;
    }
    return max;
  }
  addReply({ ownerId, businessId, question, previousQuestion, reply, usage, status, threadId, version, guidance }) {
    return this._tx((d) => {
      if (!d.replies) d.replies = {};
      const key = this.repliesKey(ownerId, businessId);
      if (!d.replies[key]) d.replies[key] = [];
      if (!d.nextIds.reply) d.nextIds.reply = 1;
      // generate() passes an explicit new threadId; revise() passes the prior
      // thread's id so the new version lands on the SAME thread.
      let itemThread = threadId;
      if (!itemThread) itemThread = 't' + d.nextIds.reply++;
      let itemVersion = version;
      if (!Number.isInteger(itemVersion)) itemVersion = this._threadMaxVersion(d.replies[key], itemThread) + 1;
      const item = {
        id: 'r' + d.nextIds.reply++,
        threadId: itemThread,
        question,
        ...(previousQuestion ? { previousQuestion } : {}),
        reply,
        usage: usage || null,
        status: status || 'completed',
        version: itemVersion,
        // The natural-language modification requirement that produced this
        // version (Round 10 "continue modify"). Null for legacy/generations.
        guidance: guidance ? String(guidance) : null,
        createdAt: new Date().toISOString(),
      };
      d.replies[key].unshift(item);
      return { key, threadId: itemThread, ...item };
    });
  }
  listReplies(ownerId, businessId) {
    const rec = (this.data.replies || {})[this.repliesKey(ownerId, businessId)];
    return (rec || []).map((r) => ({ ...r }));
  }
  // Locate a single reply by id across ALL owner/business reply lists and return
  // it together with its ownerId/businessId so the revise route can verify the
  // caller owns it and resolve the business for prompt building.
  findReply(replyId) {
    const reps = this.data.replies || {};
    for (const key of Object.keys(reps)) {
      const rec = reps[key];
      if (!Array.isArray(rec)) continue;
      for (const r of rec) {
        if (r.id === replyId) {
          const sep = key.indexOf('::');
          return {
            ownerId: key.slice(0, sep),
            businessId: key.slice(sep + 2),
            reply: { ...r },
          };
        }
      }
    }
    return null;
  }
}

module.exports = { Store };

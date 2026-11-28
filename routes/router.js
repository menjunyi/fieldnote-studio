'use strict';
// Route dispatcher for Fieldnote Studio.
// Mounts auth (register/login/logout/me, forgot, resend), business profile SOT
// routes, and the Reply-to-customer AI feature (gateway-backed generation,
// revision and per-user/per-brand history). M-03 materials upload/parse/detail
// routes are pure local parsing (no AI provider) and live under /api/materials.
const { sendJson } = require('../lib/http');
const fs = require('fs');
const os = require('os');

function createRouter({ store, hashPassword, verifyPassword, emailProvider, agentaus, materials, materialsStore, digest, dataDir }) {
  // ---- helpers ----
  function readBody(req) {
    return req.parsed || {};
  }
  function requireAuth(req, res) {
    const s = req.sessionUser;
    if (!s) { sendJson(res, 401, { error: 'unauthorized', message: 'Please log in first.' }); return null; }
    return s;
  }
  function validEmail(e) {
    return typeof e === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e.trim()) && e.trim().length <= 254;
  }
  function validPassword(p) {
    return typeof p === 'string' && p.length >= 8 && p.length <= 128;
  }
  function forbid(res, message) { sendJson(res, 403, { error: 'forbidden', message }); return true; }

  async function handle(req, res, ctx) {
    const { pathname, searchParams } = req.urlObj;
    const method = req.method;

    // ---------- AUTH ----------
    if (method === 'POST' && pathname === '/api/auth/register') {
      const b = readBody(req);
      const email = (b.email || '').trim().toLowerCase();
      if (!validEmail(email)) return sendJson(res, 400, { error: 'invalid_email', message: 'Please enter a valid email address.' });
      if (!validPassword(b.password || '')) return sendJson(res, 400, { error: 'weak_password', message: 'Password must be 8-128 characters.' });
      try {
        const user = store.createUser({ email, passwordHash: hashPassword(b.password), role: 'owner', name: (b.name || '').trim() || null });
        const token = store.createSession(user.id);
        ctx.setSession(res, token);
        return sendJson(res, 201, { user: { id: user.id, email: user.email, role: user.role, name: user.name } });
      } catch (e) {
        if (e.code === 'EMAIL_TAKEN') return sendJson(res, 409, { error: 'email_taken', message: 'This email is already registered. Please log in instead.' });
        throw e;
      }
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      const b = readBody(req);
      const email = (b.email || '').trim().toLowerCase();
      const password = b.password || '';
      const user = store.getUserByEmail(email);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        return sendJson(res, 401, { error: 'bad_credentials', message: 'Incorrect email or password. Please try again.' });
      }
      const token = store.createSession(user.id);
      ctx.setSession(res, token);
      return sendJson(res, 200, { user: { id: user.id, email: user.email, role: user.role, name: user.name } });
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const s = req.sessionUser;
      if (s) store.deleteSession(s.token);
      ctx.clearSession(res);
      return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && pathname === '/api/auth/me') {
      const s = requireAuth(req, res);
      if (!s) return true;
      return sendJson(res, 200, { user: { id: s.user.id, email: s.user.email, role: s.user.role, name: s.user.name } });
    }

    // Email-verification endpoints. Email sending is a provider capability that is
    // NOT available in this isolated build: never claim a link/code was sent. When
    // no provider is configured, return an explicit, honest `unavailable` so the UI
    // and tests can surface the real state instead of faking success.
    function emailUnavailable() {
      const reason = (emailProvider && emailProvider.reason) || 'Email provider not configured.';
      return sendJson(res, 503, { error: 'unavailable', code: 'email_unavailable', message: reason });
    }
    if (method === 'POST' && pathname === '/api/auth/forgot') {
      const b = readBody(req);
      const email = (b.email || '').trim().toLowerCase();
      if (!validEmail(email)) return sendJson(res, 400, { error: 'invalid_email', message: 'Please enter a valid email address.' });
      if (!emailProvider || emailProvider.available !== true) return emailUnavailable();
      // (provider path not implemented in Batch A; guarded above)
      return sendJson(res, 501, { error: 'not_implemented', message: 'Email reset not yet configured.' });
    }
    if (method === 'POST' && pathname === '/api/auth/resend') {
      const b = readBody(req);
      const email = (b.email || '').trim().toLowerCase();
      if (!validEmail(email)) return sendJson(res, 400, { error: 'invalid_email', message: 'Please enter a valid email address.' });
      if (!emailProvider || emailProvider.available !== true) return emailUnavailable();
      return sendJson(res, 501, { error: 'not_implemented', message: 'Email verification not yet configured.' });
    }

    // ---------- BUSINESS PROFILE (single source of truth) ----------
    // NOTE: /api/business/list MUST be matched BEFORE the generic
    // /api/business/([^/]+) handler, otherwise "list" is treated as a business id.
    if (method === 'POST' && pathname === '/api/business') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const b = readBody(req);
      const name = (b.name || '').trim();
      if (!name || name.length < 2 || name.length > 60) {
        return sendJson(res, 400, { error: 'invalid_name', message: 'Business name must be 2-60 characters.' });
      }
      const biz = store.createBusiness({ ownerId: s.user.id, name });
      return sendJson(res, 201, { business: biz });
    }

    if (method === 'GET' && pathname === '/api/business/list') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const list = store.listBusinesses(s.user.id);
      return sendJson(res, 200, { businesses: list });
    }

    const bizMatch = pathname.match(/^\/api\/business\/([^/]+)$/);

    if (bizMatch && method === 'GET') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = store.getBusiness(bizMatch[1]);
      if (!biz) return sendJson(res, 404, { error: 'not_found', message: 'Business not found.' });
      if (biz.ownerId !== s.user.id) return forbid(res, 'You do not have access to this business.');
      return sendJson(res, 200, { business: { id: biz.id, name: biz.name, facts: biz.facts } });
    }

    if (bizMatch && method === 'PATCH') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = store.getBusiness(bizMatch[1]);
      if (!biz) return sendJson(res, 404, { error: 'not_found', message: 'Business not found.' });
      if (biz.ownerId !== s.user.id) return forbid(res, 'You do not have access to this business.');
      const b = readBody(req);
      const key = (b.key || '').trim();
      if (!key || key.length > 40) return sendJson(res, 400, { error: 'invalid_key', message: 'Fact key must be 1-40 characters.' });
      const updated = store.setFact(biz.id, key, { value: b.value, confirmed: b.confirmed === true, note: b.note });
      return sendJson(res, 200, { fact: updated });
    }

    // ---------- REPLY TO CUSTOMER (AI feature) ----------
    // Generated replies are grounded ONLY in confirmed brand facts. Unconfirmed
    // facts are never treated as truth; missing/empty answers are reported
    // truthfully and are always retryable. History is isolated per user AND per
    // brand. All generation happens server-side via the Agentaus gateway only.

    // Returns the business object on success, or NULL after writing an error
    // response (404/403). Routes MUST check `if (!biz) return true;` and stop.
    // Returning null (never the sendJson result) prevents a second sendJson on
    // an already-answered request, which would throw ERR_HTTP_HEADERS_SENT.
    function replyTarget(res, s, brandParam) {
      const biz = store.getBusiness(brandParam);
      if (!biz) { sendJson(res, 404, { error: 'not_found', message: 'Business not found.' }); return null; }
      if (biz.ownerId !== s.user.id) { forbid(res, 'You do not have access to this business.'); return null; }
      return biz;
    }
    function validQuestion(q) {
      return typeof q === 'string' && q.trim().length >= 2 && q.trim().length <= 2000;
    }

    const genMatch = pathname.match(/^\/api\/replies\/generate\/([^/]+)$/);
    if (genMatch && method === 'POST') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = replyTarget(res, s, genMatch[1]);
      if (!biz) return true;
      const b = readBody(req);
      if (!validQuestion(b.question)) {
        return sendJson(res, 400, { error: 'invalid_question', message: 'Customer question must be 2-2000 characters.' });
      }
      if (!agentaus || !agentaus.configured()) {
        return sendJson(res, 503, { error: 'unavailable', code: 'ai_gateway_unavailable', message: 'AI gateway is not configured. No reply can be generated.' });
      }
      const built = agentaus.buildReplyPrompt(biz, b.question.trim());
      if (!built.ok) {
        // Missing/ungrounded data: do NOT invent facts. Surface a clear prompt so
        // the user can add/confirm facts, and record nothing as completed.
        return sendJson(res, 422, { error: 'missing_facts', message: built.missing, missing: built.missing });
      }
      const result = await agentaus.chatCompletions({
        messages: [
          { role: 'system', content: built.system },
          { role: 'user', content: 'Customer question:\n' + b.question.trim() },
        ],
        timeoutMs: 60000,
      });
      if (!result.ok) {
        const status = result.retryable ? 503 : 502;
        return sendJson(res, status, {
          error: 'ai_failed',
          code: result.code,
          message: result.message,
          retryable: !!result.retryable,
          usage: result.usage || null,
        });
      }
      // Each NEW customer question starts a brand-new thread (Round 10): a fresh
      // threadId and version 1. store.addReply creates a new threadId when none
      // is supplied, so no threadId is passed here.
      const saved = store.addReply({
        ownerId: s.user.id,
        businessId: biz.id,
        question: b.question.trim(),
        reply: result.reply,
        usage: result.usage,
        status: 'completed',
        guidance: b.guidance ? String(b.guidance).trim() : null,
      });
      return sendJson(res, 201, { reply: saved });
    }

    const revMatch = pathname.match(/^\/api\/replies\/revise\/([^/]+)$/);
    if (revMatch && method === 'POST') {
      const s = requireAuth(req, res);
      if (!s) return true;
      // Revise targets an existing REPLY id. Resolve it to its owner/business so
      // the caller must own the business and the prior question is reused.
      const found = store.findReply(revMatch[1]);
      if (!found) { sendJson(res, 404, { error: 'not_found', message: 'Reply not found.' }); return true; }
      if (found.ownerId !== s.user.id) { forbid(res, 'You do not have access to this reply.'); return true; }
      const biz = store.getBusiness(found.businessId);
      if (!biz) { sendJson(res, 404, { error: 'not_found', message: 'Business not found.' }); return true; }
      const priors = store.listReplies(s.user.id, biz.id);
      const prior = priors.find((r) => r.id === revMatch[1]);
      // Use the most recent question on the thread for the revision.
      const baseQuestion = (prior && prior.question) || '';
      const b = readBody(req);
      // The revision reuses the original thread question unless a new one is given.
      const question = validQuestion(b.question) ? b.question.trim() : baseQuestion;
      if (!validQuestion(question)) {
        return sendJson(res, 400, { error: 'invalid_question', message: 'Customer question must be 2-2000 characters.' });
      }
      if (!agentaus || !agentaus.configured()) {
        return sendJson(res, 503, { error: 'unavailable', code: 'ai_gateway_unavailable', message: 'AI gateway is not configured. No reply can be generated.' });
      }
      // The operator's modification request is a system-level authoritative
      // directive (decides this revision's language/structure/style), while the
      // real customer question AND the prior reply stay in the user message so
      // the model genuinely rewrites the actual prior reply.
      const built = agentaus.buildRevisePrompt(biz, b.guidance ? String(b.guidance).trim() : '');
      if (!built.ok) {
        return sendJson(res, 422, { error: 'missing_facts', message: built.missing, missing: built.missing });
      }
      const priorReply = (prior && prior.reply) ? String(prior.reply) : '';
      const result = await agentaus.chatCompletions({
        messages: [
          { role: 'system', content: built.system },
          { role: 'user', content: 'Rewrite the previous reply using the confirmed facts and the operator request.\n\nCustomer question (context only):\n' + question + '\n\nPrevious reply (content to rewrite):\n' + priorReply + '\n\nOperator revision request:\n' + String(b.guidance || '').trim() },
        ],
        timeoutMs: 60000,
      });
      if (!result.ok) {
        const status = result.retryable ? 503 : 502;
        return sendJson(res, status, {
          error: 'ai_failed',
          code: result.code,
          message: result.message,
          retryable: !!result.retryable,
          usage: result.usage || null,
        });
      }
      // Revision adds a NEW immutable version of the SAME thread (prior versions
      // retained, never overwritten). The prior threadId is passed so addReply
      // computes the next version number (after any real numbered version found,
      // including across legacy un-numbered items).
      const saved = store.addReply({
        ownerId: s.user.id,
        businessId: biz.id,
        question,
        reply: result.reply,
        usage: result.usage,
        status: 'revised',
        threadId: prior ? prior.threadId : undefined,
        guidance: b.guidance ? String(b.guidance).trim() : null,
      });
      return sendJson(res, 201, { reply: saved });
    }

    const listMatch = pathname.match(/^\/api\/replies\/list\/([^/]+)$/);
    if (listMatch && method === 'GET') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = replyTarget(res, s, listMatch[1]);
      if (!biz) return true;
      const replies = store.listReplies(s.user.id, biz.id);
      return sendJson(res, 200, { replies });
    }

    // ---------- MATERIALS (M-03 first batch: TXT/MD/PDF/DOCX) ----------
    // Local parsing only — no AI provider. Files and parse state persist under
    // NEXORA_DATA_DIR/materials/<owner>/<brand>/<id>/. Every route validates the
    // session, brand ownership, and id bounds. Parsed material is a MATERIAL,
    // never auto-promoted to a confirmed business fact.
    const matList = pathname.match(/^\/api\/materials\/list\/([^/]+)$/);
    if (matList && method === 'GET') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = replyTarget(res, s, matList[1]);
      if (!biz) return true;
      const list = await materialsStore.listMaterials({ dataDir, ownerId: s.user.id, businessId: biz.id });
      return sendJson(res, 200, { materials: list });
    }

    const matDetail = pathname.match(/^\/api\/materials\/([^/]+)\/([^/]+)$/);
    if (matDetail && method === 'GET') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = replyTarget(res, s, matDetail[1]);
      if (!biz) return true;
      const rec = await materialsStore.getMaterial({ dataDir, ownerId: s.user.id, businessId: biz.id, materialId: matDetail[2] });
      if (!rec) return sendJson(res, 404, { error: 'not_found', message: 'Material not found.' });
      return sendJson(res, 200, { material: rec });
    }

    if (method === 'POST' && pathname === '/api/materials/paste') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const b = readBody(req);
      if (typeof b.brandId !== 'string' || typeof b.name !== 'string' || typeof b.text !== 'string') {
        return sendJson(res, 400, { error: 'invalid_body', message: 'brandId, name and text must be strings.' });
      }
      const biz = replyTarget(res, s, b.brandId);
      if (!biz) return true;
      const filename = materials.safeOriginalName(b.name.trim());
      if (!filename || filename.length > 200) {
        return sendJson(res, 400, { error: 'invalid_name', message: 'Source name must be 1-200 characters.' });
      }
      const parsed = materials.processPastText({ name: filename, text: b.text });
      if (!parsed.ok) {
        return sendJson(res, parsed.status === 'too_large' ? 413 : 400, {
          error: parsed.status === 'too_large' ? 'too_large' : 'empty_text', message: parsed.error,
        });
      }
      const saved = await materialsStore.saveMaterial({
        dataDir, ownerId: s.user.id, businessId: biz.id, filename,
        bytes: Buffer.from(parsed.text, 'utf8'), status: parsed.status,
        kind: parsed.kind, label: parsed.label, text: parsed.text, refs: parsed.refs,
        sha256: parsed.sha256, size: parsed.size,
      });
      return sendJson(res, 201, { material: saved });
    }

    if (method === 'POST' && pathname === '/api/materials/upload') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const b = readBody(req);
      const brandId = String(b.brandId || '');
      const filename = String(b.filename || '');
      const base64 = String(b.content || '');
      const biz = replyTarget(res, s, brandId);
      if (!biz) return true;
      const ext = materials.extOf(filename);
      if (!materials.ALLOWED[ext]) {
        return sendJson(res, 415, { error: 'unsupported_type', message: `Unsupported file type "${ext || '(none)'}". Supported: .txt, .md, .pdf, .docx.` });
      }
      let bytes;
      try {
        bytes = Buffer.from(base64, 'base64');
      } catch (e) {
        return sendJson(res, 400, { error: 'invalid_body', message: 'Could not decode the uploaded file.' });
      }
      if (!bytes || bytes.length === 0) {
        return sendJson(res, 400, { error: 'empty_file', message: 'The uploaded file is empty (0 bytes).' });
      }
      if (bytes.length > materials.MAX_BYTES) {
        return sendJson(res, 413, { error: 'too_large', message: `File exceeds the ${Math.round(materials.MAX_BYTES / 1024 / 1024)} MB limit.` });
      }
      const os = require('os');
      const tmpDir = fs.mkdtempSync(os.tmpdir() + '/fieldnote-mat-');
      try {
        const result = await materials.processMaterial({
          id: null,
          filename,
          bytes,
          tmpDir,
        });
        // Persist EVERY outcome (parsed AND failed) so failures are retryable and
        // visible — a failed material is recorded with status + error, never erased.
        const saved = await materialsStore.saveMaterial({
          dataDir,
          ownerId: s.user.id,
          businessId: biz.id,
          filename,
          bytes,
          status: result.ok ? result.status : result.status,
          kind: result.kind || null,
          label: result.label || null,
          text: result.ok ? result.text : '',
          refs: result.ok ? result.refs : [],
          error: result.ok ? null : result.error,
          sha256: result.sha256 || null,
          size: bytes.length,
        });
        if (!result.ok) {
          return sendJson(res, 422, { error: 'parse_failed', status: result.status, message: result.error, material: saved });
        }
        return sendJson(res, 201, { material: saved });
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* best-effort */ }
      }
    }

    const matDel = pathname.match(/^\/api\/materials\/([^/]+)\/([^/]+)$/);
    if (matDel && method === 'DELETE') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = replyTarget(res, s, matDel[1]);
      if (!biz) return true;
      const r = await materialsStore.deleteMaterial({ dataDir, ownerId: s.user.id, businessId: biz.id, materialId: matDel[2] });
      if (!r.ok) return sendJson(res, 404, { error: 'not_found', message: 'Material not found.' });
      return sendJson(res, 200, { ok: true });
    }

    // ---------- DIGESTS (M-03 material organisation: summary + candidate facts) ----------
    // Selected owned+parsed materials -> Agentaus summary + candidate facts with
    // real source citations. Selection is validated BEFORE any provider call (any
    // foreign/unknown/failed material rejects the whole request with 4xx, so the
    // provider never sees it). Persistence is immutable and owner/brand-scoped.
    const digestCreate = pathname.match(/^\/api\/materials\/digest\/([^/]+)$/);
    if (digestCreate && method === 'POST') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const b = readBody(req);
      const biz = replyTarget(res, s, digestCreate[1]);
      if (!biz) return true;
      const materialIds = Array.isArray(b.materialIds) ? b.materialIds : [];
      // ONLY an OMITTED/undefined mode is allowed to fall back to the legacy
      // Summary default. Any PROVIDED mode must be a string; a provided
      // object/number/null must be rejected with 400 BEFORE the provider is ever
      // called (null is a PROVIDED value, not an omission).
      let mode;
      if (b.mode === undefined) {
        mode = undefined; // omitted -> createDigest defaults to Summary
      } else if (typeof b.mode === 'string') {
        mode = b.mode;
      } else {
        return sendJson(res, 400, { error: 'INVALID_MODE_TYPE', message: 'Digest mode must be a string.' });
      }
      try {
        const r = await digest.createDigest({
          dataDir,
          ownerId: s.user.id,
          businessId: biz.id,
          materialIds,
          mode,
          materialsStore,
          agentaus,
        });
        if (!r.ok) {
          return sendJson(res, r.retryable ? 502 : 422, {
            error: r.code || 'digest_failed',
            message: r.message || 'Digest generation failed.',
            usage: r.usage || null,
          });
        }
        return sendJson(res, 200, { digest: r.digest, usage: r.usage || null });
      } catch (e) {
        if (e && (e.code === 'NO_MATERIALS_SELECTED' || e.code === 'UNKNOWN_MATERIAL' || e.code === 'FOREIGN_MATERIAL' || e.code === 'MATERIAL_NOT_PARSED' || e.code === 'MATERIAL_EMPTY' || e.code === 'INVALID_OWNER_OR_BUSINESS_SEGMENT' || e.code === 'SOURCE_TOO_LARGE')) {
          return sendJson(res, e.code === 'SOURCE_TOO_LARGE' ? 413 : 400, { error: e.code, message: e.message, detail: e.detail || null });
        }
        if (e && e.code === 'INVALID_MODE') {
          return sendJson(res, 400, { error: e.code, message: e.message || 'Invalid digest mode.' });
        }
        if (e && (e.code === 'COUNTER_CORRUPT' || e.code === 'STORAGE_ID_COLLISION' || e.code === 'STORAGE_WRITE_FAILED')) {
          return sendJson(res, 500, { error: e.code, message: (e.message || e.code) });
        }
        throw e;
      }
    }

    const digestList = pathname.match(/^\/api\/materials\/digests\/list\/([^/]+)$/);
    if (digestList && method === 'GET') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = replyTarget(res, s, digestList[1]);
      if (!biz) return true;
      const list = await digest.listDigests({ dataDir, ownerId: s.user.id, businessId: biz.id });
      return sendJson(res, 200, { digests: list });
    }

    const digestGet = pathname.match(/^\/api\/materials\/digests\/([^/]+)\/([^/]+)$/);
    if (digestGet && method === 'GET') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = replyTarget(res, s, digestGet[1]);
      if (!biz) return true;
      const rec = await digest.getDigest({ dataDir, ownerId: s.user.id, businessId: biz.id, digestId: digestGet[2] });
      if (!rec) return sendJson(res, 404, { error: 'not_found', message: 'Digest not found.' });
      return sendJson(res, 200, { digest: rec });
    }

    // --- M-03 review/confirm: controlled server command (never a keyword router). ---
    // POST /api/materials/digests/:brandId/:digestId/confirm
    // Body: { decisions: [{candidateId, decision:'accept'|'reject', replace?, note?}] }
    // Bound to the authenticated owner+brand; revalidates digest/candidate/source
    // refs; records review/audit in the separate sidecar (immutable digest never
    // rewritten); rejects conflicts unless replace:true; idempotent re-submission.
    const digestConfirm = pathname.match(/^\/api\/materials\/digests\/([^/]+)\/([^/]+)\/confirm$/);
    if (digestConfirm && method === 'POST') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = replyTarget(res, s, digestConfirm[1]);
      if (!biz) return true;
      const b = readBody(req);
      const decisions = Array.isArray(b.decisions) ? b.decisions : [];
      try {
        const r = await digest.confirmReviews({
          dataDir,
          ownerId: s.user.id,
          businessId: biz.id,
          digestId: digestConfirm[2],
          decisions,
          materialsStore,
          store, // provides fetchFact / commitReviews / getAuditEvents (canonical single commit)
        });
        return sendJson(res, 200, { ok: true, review: r });
      } catch (e) {
        if (e && (e.code === 'DIGEST_NOT_FOUND' || e.code === 'UNKNOWN_CANDIDATE' || e.code === 'INVALID_DECISION' || e.code === 'NO_DECISIONS' || e.code === 'SOURCE_UNSTABLE' || e.code === 'SOURCE_DRIFT' || e.code === 'FACT_CONFLICT' || e.code === 'INVALID_OWNER_OR_BUSINESS_SEGMENT')) {
          return sendJson(res, e.code === 'FACT_CONFLICT' ? 409 : 400, { error: e.code, message: e.message || e.code, candidateId: e.candidateId || null, existingValue: e.existingValue || null, materialId: e.materialId || null });
        }
        if (e && e.code === 'REVIEW_WRITE_FAILED') {
          return sendJson(res, 500, { error: e.code, message: 'Review could not be persisted.' });
        }
        throw e;
      }
    }

    // GET /api/materials/digests/:brandId/:digestId/reviews — persisted review state.
    const digestReviews = pathname.match(/^\/api\/materials\/digests\/([^/]+)\/([^/]+)\/reviews$/);
    if (digestReviews && method === 'GET') {
      const s = requireAuth(req, res);
      if (!s) return true;
      const biz = replyTarget(res, s, digestReviews[1]);
      if (!biz) return true;
      const events = await digest.getReviews({ dataDir, ownerId: s.user.id, businessId: biz.id, digestId: digestReviews[2], store });
      return sendJson(res, 200, { reviews: events });
    }

    return false;
  }

  return { handle };
}

module.exports = { createRouter };

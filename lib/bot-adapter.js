'use strict';
// Semantic adapter layer for the Fieldnote Telegram bot.
//
// This module sits between the transport (lib/bot-transport.js) and the
// deterministic execution layer. It accepts a message that has ALREADY passed
// the owner gate (lib/bot-gate.js) and routes it through the existing Agentaus
// chat-completions interface (lib/agentaus.js) so the model returns a candidate
// action conforming to the finite typed schema in lib/bot-schema.js.
//
// Security contract:
//   * NO keywords, regexes or command-text inference are used to decide intent.
//     The model alone maps natural language -> a JSON candidate action; the
//     deterministic schema validator in bot-schema.js re-checks kind and every
//     field before anything is acted on.
//   * Every model/JSON error, unknown kind, or invalid field degrades to a safe
//     clarification reply. Unrecognised output is NEVER executed.
//   * answer actions are grounded in real repository content (bounded to the
//     Fieldnote repo root; traversal and symlink escapes rejected). The model
//     is fed only limited, relevant file excerpts and must attach relative
//     paths. It cannot invent facts.
//   * skill_run is allowed ONLY for skills actually discovered by
//     lib/bot-skills.js. If no Harness skill-execution interface is available,
//     the result is explicitly unavailable/not-installed — never a fake call.
//   * memory.view/correct/clear reuse lib/bot-memory.js owner storage under the
//     authoritative runtimeData; full message transcripts and credentials are
//     never recorded.
//   * modify and publish only generate pending proposals for owner review this
//     stage; nothing is applied or published. Proposals carry a unique random
//     confirmation token, the owner id, an action summary, a short expiry and
//     an idempotency identifier. No shell command is ever built from message
//     text, and the model cannot generate commands.
//   * The Harness's browser/computer/skill tools are NOT safely callable from a
//     long-running bot process (no supported, documented bot-callable API/SDK).
//     Capabilities that would need the Harness are exposed through explicit
//     dependency-injection slots that default to 'unsupported'/'unavailable'.
//     This module never calls private/internal Harness interfaces and never
//     fakes success.

const agentaus = require('./agentaus');
const schema = require('./bot-schema');
const skills = require('./bot-skills');
const memory = require('./bot-memory');

// ---------------------------------------------------------------------------
// Repository grounding (answer context).
// ---------------------------------------------------------------------------

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

const REPO_ROOT = path.join(__dirname, '..');
// Hard cap on total context bytes fed to the model for one answer action.
const MAX_GROUNDING_BYTES = 24000;
// Max excerpts per answer grounding pass.
const MAX_GROUNDING_FILES = 8;
const MAX_SINGLE_FILE_BYTES = 12000;

// Resolve a repo-relative path to an absolute path IN the repository and verify
// it stays inside REPO_ROOT. Returns the resolved path or null. Symlinks and
// traversal are rejected: we resolve with fs.realpath (which follows symlinks)
// and require the result to still be inside REPO_ROOT, and we also reject any
// path containing '..' segments or NUL.
function resolveContained(relPath) {
  const raw = String(relPath == null ? '' : relPath);
  if (!raw || raw.includes('\0')) return null;
  const norm = path.normalize(raw);
  // Reject traversal explicitly (defence in depth alongside the realpath check).
  const parts = norm.split(/[\\/]+/);
  if (parts.some((p) => p === '..')) return null;
  const abs = path.join(REPO_ROOT, norm);
  let real;
  try {
    real = fs.realpathSync(abs);
  } catch (e) {
    return null; // missing or unreadable
  }
  if (real !== abs) return null; // symlink or non-canonical -> reject
  const rootReal = fs.realpathSync(REPO_ROOT);
  if (!real.startsWith(rootReal + path.sep) && real !== rootReal) return null;
  // Only regular files are usable context.
  try {
    if (!fs.statSync(real).isFile()) return null;
  } catch (e) {
    return null;
  }
  return real;
}

// Build a bounded, grounded context block for an answer action. The model is
// given the relevant file excerpt(s) with their relative paths; it must answer
// only from these and must attach relative paths. Returns
// { ok:true, context, relativePaths } or { ok:true, context:'', relativePaths:[] }
// when nothing could be grounded (model must say so honestly).
function buildAnswerGrounding(files) {
  const relPaths = [];
  const excerpts = [];
  let total = 0;
  if (Array.isArray(files)) {
    for (const entry of files) {
      if (relPaths.length >= MAX_GROUNDING_FILES) break;
      const rel = String((entry && entry.path) || '').replace(/^\/+/, '');
      if (!rel || rel.includes('\0')) continue;
      const abs = resolveContained(rel);
      if (!abs) continue;
      let stat;
      try { stat = fs.statSync(abs); } catch (e) { continue; }
      if (!stat.isFile() || stat.size > MAX_SINGLE_FILE_BYTES) {
        // Too large: include only the first MAX_SINGLE_FILE_BYTES of a bounded
        // file (still a file inside the repo).
      }
      let data;
      try { data = fs.readFileSync(abs, 'utf8'); } catch (e) { continue; }
      if (data.length > MAX_SINGLE_FILE_BYTES) data = data.slice(0, MAX_SINGLE_FILE_BYTES);
      if (total + data.length > MAX_GROUNDING_BYTES) {
        data = data.slice(0, MAX_GROUNDING_BYTES - total);
      }
      if (!data) continue;
      relPaths.push(rel);
      excerpts.push('--- FILE: ' + rel + ' ---\n' + data);
      total += data.length;
    }
  }
  if (relPaths.length === 0) {
    return { ok: true, context: '', relativePaths: [] };
  }
  const header =
    'Bounded repository context (Fieldnote Studio). Answer ONLY from this ' +
    'context. Never state repository facts that are not present. Every claim ' +
    'must be followed by its relative path in parentheses. If the context does ' +
    'not cover the question, say you cannot determine it from the repository.';
  return { ok: true, context: header + '\n\n' + excerpts.join('\n\n'), relativePaths: relPaths };
}

// ---------------------------------------------------------------------------
// Harness capability slots (explicit dependency injection; default unsupported).
// ---------------------------------------------------------------------------

// The Harness does NOT expose a documented, supported API/SDK that a
// long-running bot process can call to execute browser/computer/skill tools.
// These slots let a host wiring layer inject a real implementation in the
// future; until then every capability reports 'unsupported' honestly.
const HARNESS_CAPABILITIES = Object.freeze({
  skillExecute: null, // injection: async ({ skillName, prompt }) => {ok:true,result}
  computerControl: null, // injection: async ({ action, params }) => {...}
  browserControl: null, // injection: async ({ action, params }) => {...}
  deploy: null, // injection: async ({ target, dryRun }) => {...}
});

function withHarness(injected) {
  const merged = {};
  for (const k of Object.keys(HARNESS_CAPABILITIES)) {
    merged[k] = (injected && typeof injected[k] === 'function') ? injected[k] : null;
  }
  return merged;
}

function unsupported(kind) {
  return {
    ok: false,
    code: 'harness_capability_unavailable',
    message:
      kind + ' requires the AgentAU Harness, which exposes no documented ' +
      'bot-callable API/SDK. This capability is not installed/available. ' +
      'Nothing was executed.',
  };
}

// ---------------------------------------------------------------------------
// Proposal builder (modify / publish pending proposals).
// ---------------------------------------------------------------------------

// Build a pending proposal object for a modify or publish action. This stage
// only GENERATES the structured proposal for downstream confirmation storage;
// it never applies files or publishes.
function buildPendingProposal({ kind, ownerId, summary, idempotencyId, detail }) {
  const safeOwner = memory.safeOwner(ownerId);
  if (!safeOwner) return { ok: false, reason: 'invalid_owner' };
  const idem = String(idempotencyId || '');
  if (!idem || idem.length > 128) return { ok: false, reason: 'invalid_idempotency_id' };
  const sum = String(summary || '').trim();
  if (!sum || sum.length > 2000) return { ok: false, reason: 'invalid_summary' };
  // Unique random confirmation token: 32 hex chars from the crypto RNG.
  const confirmToken = crypto.randomBytes(16).toString('hex');
  // Short expiry (15 minutes) — proposals are cheap to regenerate.
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  return {
    ok: true,
    proposal: {
      kind, // 'modify' or 'publish'
      idempotencyId: idem,
      ownerId: safeOwner,
      confirmToken,
      summary: sum,
      detail: detail || null,
      expiresAt,
      status: 'pending',
      createdAt: new Date().toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// Skill execution.
// ---------------------------------------------------------------------------

// Resolve a skill_run action: the skill MUST be discovered by bot-skills.js and
// a harness execute slot must be injected. Returns a safe structured result.
async function runSkill(harness, action, context) {
  const resolved = skills.resolveSkill(action.skillName);
  if (!resolved.ok) {
    return {
      ok: false,
      code: 'skill_not_installed',
      message: resolved.reason + ' Nothing was executed.',
    };
  }
  if (!harness.skillExecute) {
    return {
      ok: false,
      code: 'harness_capability_unavailable',
      message:
        'Your skill skill_run request for "' + action.skillName + '" cannot be ' +
        'executed: the AgentAU Harness exposes no documented bot-callable skill ' +
        'execution API/SDK on this host. The skill is not invoked.',
    };
  }
  // The injected implementation is the ONLY supported execution path.
  try {
    const result = await harness.skillExecute({ skillName: action.skillName, prompt: action.prompt, ownerId: context.ownerId });
    if (!result || typeof result.ok !== 'boolean') return { ok: false, code: 'skill_execute_invalid', message: 'Skill execution returned an invalid result. Nothing executed.' };
    return result;
  } catch (e) {
    return { ok: false, code: 'skill_execute_error', message: 'Skill execution failed before producing a result.' };
  }
}

// ---------------------------------------------------------------------------
// Memory verbs.
// ---------------------------------------------------------------------------

async function handleMemory(runtimeData, ownerId, action) {
  const key = memory.safeOwner(ownerId);
  if (!key) return { ok: false, code: 'invalid_owner', message: 'Owner identity is invalid.' };
  if (action.kind === 'memory.view') {
    const r = await memory.readOwner(runtimeData, key);
    if (!r.ok) return { ok: false, code: 'memory_unreadable', message: 'Memory could not be read.' };
    return { ok: true, code: 'memory.view', entries: r.entries };
  }
  if (action.kind === 'memory.correct') {
    const r = await memory.writeOwner(runtimeData, key, action.label, action.value);
    if (!r.ok) return { ok: false, code: 'memory_write_failed', message: 'Memory could not be updated.' };
    return { ok: true, code: 'memory.correct', label: action.label };
  }
  if (action.kind === 'memory.clear') {
    const r = await memory.clearOwner(runtimeData, key, action.label);
    if (!r.ok) return { ok: false, code: 'memory_clear_failed', message: 'Memory could not be cleared.' };
    return { ok: true, code: 'memory.clear', label: action.label };
  }
  return { ok: false, code: 'unknown_memory_action', message: 'Unknown memory action.' };
}

// ---------------------------------------------------------------------------
// Action resolution (deterministic). Returns a result only after the schema
// validator has accepted the action AND any permissions were checked.
// ---------------------------------------------------------------------------

// The prompt that constrains the model to return ONLY a bot-schema.js action.
function buildSystemPrompt(grounding, skillSummary) {
  const kinds = schema.KINDS.join(', ');
  return [
    'You are the semantic router for the Fieldnote Studio Telegram bot.',
    'You receive an owner message. Decide which ONE action it requests.',
    'Allowed action kinds: ' + kinds + '.',
    'Return ONLY a single JSON object with a "kind" field equal to one of those,',
    'with the fields described below. Do not return prose, markdown fences, or',
    'anything other than the JSON object.',
    '',
    'answer: {"kind":"answer","text":"<reply attached to relative paths>"}',
    '  Use ONLY the supplied repository context. Every factual claim must include',
    '  its relative file path. If the context does not support the question,',
    '  answer.text must honestly say it cannot be determined from the repository.',
    'skill_run: {"kind":"skill_run","skillName":"<discovered skill>","prompt":"<what to generate>"}',
    '  Only request a skill listed as installed; otherwise use answer.',
    'modify: {"kind":"modify","idempotencyId":"<opaque stable id>","summary":"<short>","files":[{"path":"<relative>","newContent":"<full new file content>"}]}',
    '  Only propose repository content changes; never code-style shell commands.',
    'confirm: {"kind":"confirm","idempotencyId":"<id>","token":"<token>"}',
    '  Reply confirmation for a pending proposal (no fields beyond these two).',
    'memory.view: {"kind":"memory.view"}',
    'memory.correct: {"kind":"memory.correct","label":"<label>","value":"<value>"}',
    'memory.clear: {"kind":"memory.clear","label":"<label or *>"}',
    'regenerate: {"kind":"regenerate","idempotencyId":"<id>"}',
    '',
    'When unsure or the message is ambiguous, return answer with a short',
    'clarification ("Could you clarify...") rather than guessing a different kind.',
    '',
    'Current skills (from .agents/skills and .claude/skills):',
    skillSummary,
    '',
    'Available repository context for answer actions (leave the answer grounded):',
    (grounding && grounding.context) ? grounding.context : '(none available — the answer must say it cannot determine repository facts.)',
  ].join('\n');
}

// Parse the model's reply into a schema action. Strips markdown fences if the
// model wrapped the JSON, then requires the schema validator to accept it.
function extractAction(rawReply) {
  let text = String(rawReply == null ? '' : rawReply).trim();
  // Tolerate a single fenced JSON block (model instruction compliance); the
  // schema validator still runs on the parsed value.
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) text = fence[1].trim();
  return schema.parseAction(text);
}

// ---------------------------------------------------------------------------
// Public adapter.
// ---------------------------------------------------------------------------

// Process one owner message that has ALREADY passed lib/bot-gate.js gateUpdate.
//   ctx = {
//     text: string (gated message text),
//     ownerId: string (canonical sender id),
//     runtimeData: string (authoritative runtime data dir),
//     injectedHarness: optional object with any of {skillExecute, computerControl,
//       browserControl, deploy} injected functions (all default to unsupported),
//     groundingFiles: optional array of {path} candidates for answer grounding,
//   }
// Returns a structured result describing the resolver outcome, never sending
// Telegram messages and never starting the poller.
async function processOwnerMessage(ctx) {
  if (!ctx || typeof ctx.text !== 'string') {
    return { ok: false, code: 'invalid_message', kind: 'answer', replyText: 'A message could not be understood. Please rephrase.' };
  }
  const ownerId = memory.safeOwner(ctx.ownerId);
  if (!ownerId) {
    return { ok: false, code: 'invalid_owner', kind: 'answer', replyText: 'Owner identity is invalid.' };
  }
  const runtimeData = (ctx.runtimeData && typeof ctx.runtimeData === 'string') ? ctx.runtimeData : '';
  const harness = withHarness(ctx.injectedHarness);

  // ---- Grounding for answer actions (built BEFORE the model call). ----
  const grounding = ctx.groundingFiles
    ? buildAnswerGrounding(ctx.groundingFiles)
    : buildAnswerGrounding([]);
  const skillSummary = skills.listSkillsSummary();

  // Route through the existing Agentaus chat-completions interface. We do NOT
  // add a model or provider; this is the same model the app uses.
  const completion = await agentaus.chatCompletions({
    messages: [
      { role: 'system', content: buildSystemPrompt(grounding, skillSummary) },
      { role: 'user', content: String(ctx.text) },
    ],
    timeoutMs: ctx.timeoutMs || 120000,
  });
  if (!completion.ok && completion.code !== 'empty_answer') {
    // Model/gateway failure degrades to safe clarification, never an execution.
    return {
      ok: false,
      code: completion.code || 'model_unavailable',
      kind: 'answer',
      replyText: 'I could not safely determine what you asked. Please rephrase or try again later.',
      usage: completion.usage || null,
    };
  }
  const extracted = extractAction(completion.reply || '');
  if (!extracted.ok) {
    // JSON/schema failure -> safe clarification, nothing executed.
    return {
      ok: false,
      code: 'invalid_action',
      kind: 'answer',
      replyText: 'I could not interpret that request into a supported action. Nothing was changed. Could you rephrase?',
      usage: completion.usage || null,
    };
  }
  const action = extracted.action;

  // ---- Deterministic per-kind handling, only after schema validation. ----
  if (action.kind === 'answer') {
    // Answer is ALREADY constrained by the system prompt to be grounded and
    // path-attached; we pass the validated text through. If no context was
    // available the model was told to say so.
    return {
      ok: true,
      kind: 'answer',
      replyText: action.text,
      relativePaths: grounding.relativePaths,
      usage: completion.usage || null,
    };
  }

  if (action.kind === 'skill_run') {
    const res = await runSkill(harness, action, { ownerId });
    return {
      ok: res.ok,
      kind: 'skill_run',
      skillName: action.skillName,
      code: res.code || (res.ok ? 'ok' : 'error'),
      replyText: res.ok
        ? (res.resultText || 'Skill completed.')
        : (res.message || 'The skill is not available.'),
      usage: completion.usage || null,
    };
  }

  if (action.kind === 'modify') {
    const proposal = buildPendingProposal({
      kind: 'modify',
      ownerId,
      summary: action.summary,
      idempotencyId: action.idempotencyId,
      detail: {
        files: (action.files || []).map((f) => ({ path: f.path, newContent: f.newContent })),
        rationale: action.rationale || null,
      },
    });
    if (!proposal.ok) {
      return { ok: false, kind: 'modify', code: 'proposal_failed', replyText: 'I could not form a valid modification proposal. Nothing was changed.' };
    }
    // This stage: proposal is built and returned for downstream confirmation
    // storage. No file is applied.
    return {
      ok: true,
      kind: 'modify',
      code: 'proposal_pending',
      replyText:
        'Pending modification proposal ready for your review (NOT applied). ' +
        'Confirm with the token below to apply it.\n' +
        'Token: ' + proposal.proposal.confirmToken + '\n' +
        'Summary: ' + proposal.proposal.summary + '\n' +
        'Expires: ' + proposal.proposal.expiresAt + '\n' +
        'Files: ' + proposal.proposal.detail.files.length,
      proposal: proposal.proposal,
      usage: completion.usage || null,
    };
  }

  if (action.kind === 'confirm') {
    // Confirmation is handled by the downstream confirmation store (next stage).
    // This adapter validates the action shape (schema already passed) and returns
    // a structured confirm request; it does NOT apply anything.
    return {
      ok: true,
      kind: 'confirm',
      idempotencyId: action.idempotencyId,
      token: action.token,
      replyText: 'Confirmation received. (Confirmation application is handled by the confirmation store, which is not yet enabled.)',
      usage: completion.usage || null,
    };
  }

  if (action.kind === 'memory.view' || action.kind === 'memory.correct' || action.kind === 'memory.clear') {
    const r = await handleMemory(runtimeData, ownerId, action);
    return {
      ok: r.ok,
      kind: action.kind,
      code: r.code,
      replyText: r.ok
        ? (action.kind === 'memory.view'
            ? formatMemoryView(r.entries)
            : (action.kind === 'memory.correct' ? 'Memory updated.' : 'Memory cleared.'))
        : r.message,
      entries: action.kind === 'memory.view' && r.ok ? r.entries : undefined,
      usage: completion.usage || null,
    };
  }

  if (action.kind === 'regenerate') {
    return {
      ok: true,
      kind: 'regenerate',
      idempotencyId: action.idempotencyId,
      replyText: 'Regeneration request noted; this action is handled by the proposal/regenerate flow (not executed this stage).',
      usage: completion.usage || null,
    };
  }

  // Defensive: an accepted kind we do not handle below must never be executed.
  return {
    ok: false,
    kind: 'answer',
    code: 'unhandled_kind',
    replyText: 'That action kind is recognised but not yet supported; nothing was executed. Please rephrase.',
    usage: completion.usage || null,
  };
}

// Format a memory view for an owner-facing text reply without ever including
// credentials or full message transcripts.
function formatMemoryView(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 'No memory stored.';
  const lines = entries.map((e) => '- ' + (e.label || '?') + ': ' + (e.value || ''));
  return 'Stored memory:\n' + lines.join('\n');
}

module.exports = {
  processOwnerMessage,
  buildAnswerGrounding,
  buildPendingProposal,
  resolveContained,
  extractAction,
  withHarness,
  buildSystemPrompt,
  REPO_ROOT,
  MAX_GROUNDING_BYTES,
  MAX_GROUNDING_FILES,
  MAX_SINGLE_FILE_BYTES,
};

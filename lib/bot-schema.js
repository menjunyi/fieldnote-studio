'use strict';
// Finite, typed action schema for the Telegram bot.
//
// Every natural-language message is routed through Agentaus (Harness gateway)
// which MUST return a JSON object conforming to exactly one of these action
// shapes. The bot's deterministic code validates the shape, idempotency and
// permissions BEFORE any execution. The model never executes code and never
// talks to Telegram directly — it only produces a candidate action.

// A question-answering action (grounded in the repository or docs) or a
// clarification request. No repository mutation is ever implied.
const ANSWER = {
  kind: 'answer',
  text: 'string (required, 1..8000 chars)',
};

// A request to run one of the repository's discovered skills to produce copy,
// a topic list, or similar. skillName must be a skill actually discovered by
// the repo-skill caller; if none are installed, the caller returns none.
const SKILL_RUN = {
  kind: 'skill_run',
  skillName: 'string (required, name of a discovered project skill)',
  prompt: 'string (required, 1..4000 chars, what to generate)',
};

// A request to modify repository content or code. NEVER applied without an
// explicit owner confirmation showing the diff. idempotencyId is supplied by
// the model to make repeats detectable.
const MODIFY = {
  kind: 'modify',
  idempotencyId: 'string (required, max 128 chars, opaque)',
  summary: 'string (required, 1..2000 chars)',
  files: 'array of {path: string, newContent: string} (1..50)',
  rationale: 'string (optional, max 2000 chars)',
};

// Owner explicitly confirmed a previously proposed modify. The confirmation
// flow requires the exact idempotencyId and token of the pending proposal.
const CONFIRM = {
  kind: 'confirm',
  idempotencyId: 'string (required, matches a proposed MODIFY)',
  token: 'string (required, exact confirmation token from the proposal)',
};

// Memory verbs: view the owner's stored memory, correct one label, or clear it.
const MEMORY_VIEW = { kind: 'memory.view' };
const MEMORY_CORRECT = {
  kind: 'memory.correct',
  label: 'string (required, <=80 chars)',
  value: 'string (required, <=2000 chars, exact replacement)',
};
const MEMORY_CLEAR = {
  kind: 'memory.clear',
  label: 'string (required, label or "*" for all)',
};

// Explicit regeneration of a modification proposal (produce a NEW diff). This
// is a READ-only help action; it never applies changes.
const REGENERATE = {
  kind: 'regenerate',
  idempotencyId: 'string (required, opaque, max 128 chars)',
  note: 'string (optional, max 1000 chars)',
};

// No other kinds are accepted. The schema object maps kind -> validator of the
// value's fields. Validators return a list of problems (empty == valid).
const VALIDATORS = {
  answer: (v) => {
    const problems = [];
    if (typeof v.text !== 'string' || v.text.trim().length < 1 || v.text.length > 8000) {
      problems.push('answer.text must be a string of 1..8000 chars');
    }
    return problems;
  },
  skill_run: (v) => {
    const problems = [];
    if (typeof v.skillName !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(v.skillName) || v.skillName.length > 128) {
      problems.push('skill_run.skillName must be a safe skill name (<=128 chars)');
    }
    if (typeof v.prompt !== 'string' || v.prompt.trim().length < 1 || v.prompt.length > 4000) {
      problems.push('skill_run.prompt must be a string of 1..4000 chars');
    }
    return problems;
  },
  modify: (v) => {
    const problems = [];
    if (typeof v.idempotencyId !== 'string' || v.idempotencyId.length < 1 || v.idempotencyId.length > 128) {
      problems.push('modify.idempotencyId is required (1..128 chars)');
    }
    if (typeof v.summary !== 'string' || v.summary.trim().length < 1 || v.summary.length > 2000) {
      problems.push('modify.summary is required (1..2000 chars)');
    }
    if (!Array.isArray(v.files) || v.files.length < 1 || v.files.length > 50) {
      problems.push('modify.files must be an array of 1..50 files');
    } else {
      for (const f of v.files) {
        if (!f || typeof f.path !== 'string' || f.path.length < 1 || f.path.length > 400 || /\0/.test(f.path)) {
          problems.push('modify.files[].path is invalid');
        }
        if (!f || typeof f.newContent !== 'string' || f.newContent.length > 200000) {
          problems.push('modify.files[].newContent is invalid or too large');
        }
      }
    }
    if (v.rationale !== undefined && (typeof v.rationale !== 'string' || v.rationale.length > 2000)) {
      problems.push('modify.rationale is invalid');
    }
    return problems;
  },
  confirm: (v) => {
    const problems = [];
    if (typeof v.idempotencyId !== 'string' || v.idempotencyId.length < 1 || v.idempotencyId.length > 128) {
      problems.push('confirm.idempotencyId is required');
    }
    if (typeof v.token !== 'string' || v.token.length < 1 || v.token.length > 64) {
      problems.push('confirm.token is required');
    }
    return problems;
  },
  'memory.view': () => [],
  'memory.correct': (v) => {
    const problems = [];
    if (typeof v.label !== 'string' || v.label.trim().length < 1 || v.label.length > 80) {
      problems.push('memory.correct.label is required (<=80 chars)');
    }
    if (typeof v.value !== 'string' || v.value.length > 2000) {
      problems.push('memory.correct.value is required (<=2000 chars)');
    }
    return problems;
  },
  'memory.clear': (v) => {
    const problems = [];
    const label = v.label || '';
    if (typeof label !== 'string' || label.length < 1 || label.length > 80) {
      problems.push('memory.clear.label is required (<=80 chars)');
    }
    return problems;
  },
  regenerate: (v) => {
    const problems = [];
    if (typeof v.idempotencyId !== 'string' || v.idempotencyId.length < 1 || v.idempotencyId.length > 128) {
      problems.push('regenerate.idempotencyId is required');
    }
    return problems;
  },
};

// Deterministic schema validation of the model's JSON output. Returns a tuple
// { ok, action, error } where ok is true only when the value is a non-array
// object whose `kind` is a known key and whose fields validate.
function parseAction(jsonText) {
  let obj;
  try {
    obj = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  } catch (e) {
    return { ok: false, error: 'action was not valid JSON.' };
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return { ok: false, error: 'action must be a JSON object.' };
  }
  const kind = obj.kind;
  if (typeof kind !== 'string' || !(kind in VALIDATORS)) {
    return { ok: false, error: 'action.kind is unknown or missing.' };
  }
  const problems = VALIDATORS[kind](obj);
  if (problems.length > 0) {
    return { ok: false, error: problems.join('; ') };
  }
  return { ok: true, action: obj };
}

// The action-kind allowlist, exposed for tests/docs.
const KINDS = Object.freeze([
  'answer',
  'skill_run',
  'modify',
  'confirm',
  'memory.view',
  'memory.correct',
  'memory.clear',
  'regenerate',
]);

module.exports = { KINDS, parseAction };

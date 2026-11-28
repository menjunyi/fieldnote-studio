'use strict';
// Local Agentaus gateway — server-side integration with the Agentaus
// OpenAI-compatible chat-completions endpoint. Node built-ins only.
//
// Security rules this module enforces:
//   * The provider key is read ONLY from the server environment and is never
//     exposed to the frontend (no route here returns it).
//   * No mock/fake generation: if the gateway is unavailable, not configured,
//     times out, or returns an empty answer, callers receive a truthful
//     "unavailable/retryable" result — never a fabricated reply.
//   * All calls go to the local Agentaus-only gateway base URL.
function gatewayUrl() {
  return (process.env.AGENTAUS_BASE_URL || '').replace(/\/+$/, '');
}
function apiKey() {
  return process.env.AGENTAUS_API_KEY || '';
}
function modelName() {
  return process.env.AGENTAUS_MODEL || 'agentaus';
}
function configured() {
  return Boolean(gatewayUrl() && apiKey());
}

// Call the Agentaus chat-completions endpoint using Node's built-in global
// fetch. Returns { ok:true, reply, usage } or { ok:false, code, message,
// retryable, usage }.
async function chatCompletions({ messages, timeoutMs }) {
  if (!configured()) {
    return {
      ok: false,
      code: 'gateway_not_configured',
      message: 'AI gateway is not configured. No generation possible.',
      retryable: true,
    };
  }
  // The harness gateway exposes ONLY /chat/completions under the base URL
  // (AGENTAUS_BASE_URL already includes the /api/gateway prefix). Other paths
  // return 403, so we must target exactly this endpoint.
  const url = gatewayUrl() + '/chat/completions';
  const payload = {
    model: modelName(),
    messages,
    temperature: 0.4,
    reasoning_effort: 'low',
    max_completion_tokens: 4096,
    stream: false,
    // Text-generation tasks must NEVER enable native retrieval: tools is
    // explicitly the empty array and tool_choice is explicitly 'none' so the
    // model can only answer from the supplied (untrusted) message content.
    tools: [],
    tool_choice: 'none',
  };
  let res;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 120000);
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey(),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    const code = e && e.name === 'AbortError' ? 'gateway_timeout' : 'gateway_error';
    return {
      ok: false,
      code,
      message: code === 'gateway_timeout' ? 'AI gateway timed out. Please retry.' : ('AI gateway request failed: ' + ((e && e.message) || 'unknown error')),
      retryable: true,
    };
  }
  clearTimeout(timer);
  let data = null;
  let raw = '';
  try { raw = await res.text(); } catch (e) { /* ignore */ }
  try { data = JSON.parse(raw); } catch (e) { /* non-JSON body */ }

  if (!res.ok) {
    return {
      ok: false,
      code: 'gateway_http_' + res.status,
      message: 'AI gateway returned HTTP ' + res.status + '.',
      retryable: res.status >= 500 || res.status === 429,
      usage: usageOf(data),
    };
  }
  const content = extractContent(data);
  const usage = usageOf(data);
  if (!content || !content.trim()) {
    return {
      ok: false,
      code: 'empty_answer',
      message: 'AI gateway returned an empty answer. Please retry.',
      retryable: true,
      usage,
    };
  }
  return { ok: true, reply: cleanReply(content), usage };
}

function usageOf(data) {
  if (!data || !data.usage) return null;
  return {
    input_tokens: data.usage.input_tokens != null ? data.usage.input_tokens : (data.usage.prompt_tokens || null),
    output_tokens: data.usage.output_tokens != null ? data.usage.output_tokens : (data.usage.completion_tokens || null),
  };
}

function extractContent(data) {
  if (!data || !data.choices || !data.choices[0]) return '';
  const m = data.choices[0].message;
  return (m && typeof m.content === 'string') ? m.content : '';
}

// Remove instruction/boilerplate the model may echo (e.g. prompt template lines
// themselves). Keeps facts/citations/limits intact (PRD line 292).
function cleanReply(text) {
  let s = String(text || '').trim();
  s = s.replace(/^(?:system|assistant)\s*:\s*/i, '');
  s = s.split('\n').map((ln) => ln.trim()).join('\n').trim();
  return s;
}

// Build the system prompt for a customer reply, grounded ONLY in confirmed
// facts. Unconfirmed facts are never passed as truth.
// Returns { ok:true, system, factCount } or { ok:false, code:'missing_facts', missing }
function buildReplyPrompt(biz, customerQuestion) {
  const facts = biz.facts || {};
  const confirmed = {};
  const unconfirmed = [];
  for (const key of Object.keys(facts)) {
    const f = facts[key];
    if (f && f.confirmed === true) confirmed[key] = f.value;
    else unconfirmed.push(key);
  }
  const factCount = Object.keys(confirmed).length;
  if (factCount === 0) {
    return {
      ok: false,
      code: 'missing_facts',
      missing: unconfirmed.length
        ? 'No confirmed facts yet. These facts are still awaiting confirmation: ' + unconfirmed.join(', ') + '. Confirm at least one fact before generating.'
        : 'No facts yet. Add and confirm at least one brand fact before generating.',
    };
  }
  const factLines = Object.keys(confirmed)
    .map((k) => '- ' + k + ': ' + String(confirmed[k]))
    .join('\n');
  const system =
    'You are Fieldnote Studio, a customer-service writer. Write a clear, natural ' +
    'reply to the customer question for the brand below. Use ONLY the confirmed ' +
    'brand facts supplied. Never state anything as fact that is not in the facts. ' +
    'If the facts do not answer the question, say so honestly and ask for the ' +
    'information instead of inventing an answer. Keep formatting simple.\n\n' +
    // Revision guidance is authoritative: when the follow-up user message contains
    // a "Revision guidance:" instruction, it OVERRIDES defaults, including the
    // output language, tone, structure and length choices. Default is English
    // ONLY when no revision guidance specifies otherwise.
    'When the user gives a "Revision guidance:" instruction, it is an explicit ' +
    'directive and takes priority over any default choices — including the output ' +
    'language (for example, if it asks for Chinese, write the whole reply in ' +
    'Chinese), the sentence structure, the tone, and the length. The revision ' +
    'guidance only controls how the reply is written; it never authorises adding ' +
    'facts. Only the confirmed facts below may be stated as fact. If the guidance ' +
    'asks for a language, format or structure, follow it exactly.\n\n' +
    'CONFIRMED BRAND FACTS:\n' + factLines;
  return { ok: true, system, factCount };
}

// Build the system prompt for a REVISION. The operator's natural-language
// modification request is injected as a high-priority dynamic system directive
// (not buried in the user message): it authoritatively decides the OUTPUT
// language, structure and style of this revision, overriding any default or
// UI-selected language, WITHOUT inventing facts and WITHOUT keyword-guessing
// the language (the model reads the guidance text itself; nothing is
// hard-coded and the model output is never post-processed or mocked).
// The real customer question and the prior reply stay in the USER message so
// the revision remains a genuine rewrite of the actual content.
// Returns { ok:true, system } or { ok:false, code:'missing_facts', missing }.
function buildRevisePrompt(biz, guidance) {
  const base = buildReplyPrompt(biz, '');
  if (!base.ok) return base;
  const NL = String.fromCharCode(10);
  const g = String(guidance || '').trim();
  const directive = g ?
    'AUTHORITATIVE REVISION DIRECTIVE (from the operator, decide this ' +
    'revision output).' + NL + g + NL + NL +
    'This directive is a SYSTEM-level command for THIS revision and takes ' +
    'priority over any default or interface language. It determines the exact ' +
    'output language, sentence structure, tone, and length. Comply with it ' +
    'literally. The directive never authorises inventing content: only the ' +
    'confirmed facts below may be stated as fact. ' +
    'Return only the rewritten customer reply. Write every sentence in the ' +
    'requested language. Do not mix unrelated languages or include ' +
    'translations, commentary, or prompt labels. Before returning the reply, ' +
    'check its language, requested length, and factual support.'
    : 'No revision directive was supplied for this revision. Keep the existing ' +
      'reply language and improve it minimally.';
  const system = base.system + NL + NL + directive;
  return { ok: true, system };
}


module.exports = { chatCompletions, buildReplyPrompt, buildRevisePrompt, configured, gatewayUrl, apiKey, modelName };

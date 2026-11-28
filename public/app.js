/* Fieldnote Studio — frontend logic (auth, brands, facts). Plain fetch, no framework. */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);

  const el = {
    authView: $('auth-view'),
    workspaceView: $('workspace-view'),
    accountMenu: $('account-menu'),
    actorEmail: $('actor-email'),
    actorRole: $('actor-role'),
    logoutBtn: $('logout-btn'),
    tabLogin: $('tab-login'),
    tabRegister: $('tab-register'),
    loginForm: $('login-form'),
    registerForm: $('register-form'),
    loginEmail: $('login-email'),
    loginPassword: $('login-password'),
    forgotLink: $('forgot-link'),
    resendLink: $('resend-link'),
    regName: $('reg-name'),
    regEmail: $('reg-email'),
    regPassword: $('reg-password'),
    brandList: $('brand-list'),
    newBrandName: $('new-brand-name'),
    createBrandBtn: $('create-brand-btn'),
    brandDetail: $('brand-detail'),
    detailTitle: $('detail-title'),
    factList: $('fact-list'),
    factKey: $('fact-key'),
    factValue: $('fact-value'),
    factConfirmed: $('fact-confirmed'),
    factNote: $('fact-note'),
    saveFactBtn: $('save-fact-btn'),
    langToggle: $('lang-toggle'),
    replyQuestion: $('reply-question'),
    replyGenerateBtn: $('reply-generate-btn'),
    replyResult: $('reply-result'),
    replyText: $('reply-text'),
    replyReviseBtn: $('reply-revise-btn'),
    replyCopyBtn: $('reply-copy-btn'),
    replyHistory: $('reply-history'),
    replyHistoryList: $('reply-history-list'),
    replyGuidance: $('reply-guidance'),
    materialFile: $('material-file'),
    materialUploadBtn: $('material-upload-btn'),
    materialUploadStatus: $('material-upload-status'),
    materialList: $('material-list'),
    materialListBody: $('material-list-body'),
    materialDetail: $('material-detail'),
    materialDetailTitle: $('material-detail-title'),
    materialDetailText: $('material-detail-text'),
    materialDetailMeta: $('material-detail-meta'),
    materialDetailHash: $('material-detail-hash'),
    materialDetailRefs: $('material-detail-refs'),
    materialDetailVersion: $('material-detail-version'),
    materialDlOriginal: $('material-dl-original'),
    materialDlText: $('material-dl-text'),
    materialHistoryBody: $('material-history-body'),
    pasteName: $('paste-name'),
    pasteText: $('paste-text'),
    pasteSaveBtn: $('paste-save-btn'),
    pasteStatus: $('paste-status'),
    revisionText: $('revision-text'),
    revisionSaveBtn: $('revision-save-btn'),
    revisionStatus: $('revision-status'),
    digestExportBtn: $('digest-export-btn'),
    digestSelect: $('digest-select'),
    digestGenerateBtn: $('digest-generate-btn'),
    digestOpenBtn: $('digest-open-btn'),
    digestStatus: $('digest-status'),
    digestResult: $('digest-result'),
    digestSummary: $('digest-summary'),
    digestCandidatesBody: $('digest-candidates-body'),
    digestConfirmBtn: $('digest-confirm-btn'),
    digestConfirmAllBtn: $('digest-confirm-all-btn'),
    digestHistoryBody: $('digest-history-body'),
    digestMode: $('digest-mode'),
    digestActionsView: $('digest-actions-view'),
    digestQuestionsView: $('digest-questions-view'),
    digestActionsBody: $('digest-actions-body'),
    digestQuestionsBody: $('digest-questions-body'),
    toast: $('toast'),
  };

  let materials = [];       // M-03: current brand's material list { id, filename, status, ... }
  let lastMaterial = null;  // last opened material detail
  let materialTmpDir = null;
  let digestSelection = new Set(); // M-03: selected parsed material ids for digest generation
  let digestMode = 'summary';      // M-03 mode selector: 'summary' | 'actions' | 'questions'
                                  // New generation uses this value; re-opening an existing digest
                                  // shows the SAVED d.mode instead (digestMode is only the new-compose selector).
  let lastDigest = null;           // last opened/generated digest record { id, summary, candidates, mode, actionItems, questions, ... }
  let digestDrafts = new Map();    // M-03 slice2: per-candidate review drafts keyed by candidateId.
                                  // Each entry: { decision:'accept'|'reject'|'', key, value, note, replace,
                                  //   conflict:bool }. Empty decision means no action taken (pending).
  let digestReviewEvents = [];     // persisted review audit for the current digest (from /reviews).
  let digestHistoryLatest = null;  // id of the newest loaded history row (truthful 'Open latest' after refresh).
  let digestSaving = false;        // true while a confirm POST is in flight: disables Confirm and prevents re-enable.
  let digestCancelToken = 0;       // monotonic per-digest guard: two history opens in one brand must
                                  // not let an older response overwrite the most recently selected digest.
  let digestOpToken = 0;           // M-03 op-lifetime: identity of the ACTIVE generation operation,
                                  // distinct from the render token above. A mode switch or brand/logout
                                  // reset may invalidate RENDERING of stale then/catch (digestCancelToken),
                                  // but only the owning operation's own .finally (matched by digestOpToken
                                  // captured at call time) clears the busy state / recomputes Generate so a
                                  // stale call can NEVER re-enable controls belonging to a new context.
  // M-03 paste/revision/history/download state. Busy flags track OWNERSHIP of each
  // in-flight operation (they are cleared only by the owning call's own .finally,
  // keyed by an op token) while render cancellation uses viewGen/materialTok so a
  // mode/history change can never enable a duplicate active request or leave a
  // button permanently disabled.
  let pasteSaving = false;       // a paste POST is in flight
  let revisionSaving = false;    // a revision POST is in flight
  let materialTok = 0;           // monotonic per-material render token: opening a
                                 // different material invalidates stale detail/history
  let materialOpTok = 0;         // identity of the ACTIVE revision operation so only its
                                 // own .finally clears revisionSaving (busy ownership)
  let historyTok = 0;            // monotonic per-material history-load token
  let historyOpTok = 0;          // identity of the ACTIVE history load (busy ownership)
  let dlTok = 0;                 // monotonic per-download token (render/brand guard)
  let dlOpTok = 0;               // identity of the ACTIVE material download op
  let digestDlTok = 0;           // monotonic per-digest-export token
  let digestDlOpTok = 0;         // identity of the ACTIVE digest-export op

  let viewGen = 0;          // M-03: monotonic brand/session generation guard. Every
                            // loadMaterials/openMaterial/uploadMaterial call captures
                            // the generation at start and checks it in each .then/.catch.
                            // Any brand switch or logout bumps viewGen so stale async
                            // responses are discarded instead of painting brand A data
                            // into brand B (or a logged-out view).
  function clearBrandUI() {
    // Used on brand switch and logout: immediately drop stale list/detail state so
    // the previous brand's rows/details can never linger or be repainted.
    lastReply = null;
    el.replyQuestion.value = '';
    el.replyGuidance.value = '';
    el.replyText.textContent = '';
    el.replyHistoryList.innerHTML = '';
    el.replyResult.classList.add('hidden');
    el.replyGenerateBtn.disabled = false;
    el.replyGenerateBtn.textContent = t('generate');
    el.replyReviseBtn.disabled = false;
    el.replyReviseBtn.textContent = t('revise');
    viewGen++;                    // invalidates all in-flight material async callbacks
    materials = [];
    lastMaterial = null;
    el.materialListBody.innerHTML = '';
    el.materialDetail.classList.add('hidden');
    el.materialDetailTitle.textContent = '';
    el.materialDetailText.textContent = '';
    if (el.materialDetailMeta) el.materialDetailMeta.textContent = '';
    if (el.materialDetailRefs) el.materialDetailRefs.innerHTML = '';
    if (el.materialDetailHash) el.materialDetailHash.textContent = '';
    // M-03: reset the version/lineage line, download + revision/history regions so
    // the previous context's material actions can never linger or be repainted.
    if (el.materialDetailVersion) el.materialDetailVersion.textContent = '';
    if (el.materialHistoryBody) el.materialHistoryBody.innerHTML = '';
    if (el.materialDlOriginal) { el.materialDlOriginal.disabled = true; el.materialDlOriginal.classList.add('hidden'); }
    if (el.materialDlText) { el.materialDlText.disabled = true; el.materialDlText.classList.add('hidden'); }
    if (el.revisionText) el.revisionText.value = '';
    if (el.revisionStatus) el.revisionStatus.textContent = '';
    if (el.revisionSaveBtn) el.revisionSaveBtn.disabled = true;
    // Reset upload controls so the new context starts clean and usable (a stale A
    // finally callback is gen-guarded and will NOT re-enable B's button, so B must
    // not inherit A's disabled state or leftover status/file selection).
    el.materialUploadBtn.disabled = false;
    if (el.materialUploadStatus) el.materialUploadStatus.textContent = '';
    if (el.materialFile) el.materialFile.value = '';
    // M-03: new material/paste scope — invalidate in-flight material op/history/download
    // callbacks (their OWN .finally is op-token guarded and will not touch B).
    materialTok++; materialOpTok++;
    historyTok++; historyOpTok++;
    dlTok++; dlOpTok++;
    pasteSaving = false; revisionSaving = false;
    if (el.pasteName) el.pasteName.value = '';
    if (el.pasteText) el.pasteText.value = '';
    if (el.pasteStatus) el.pasteStatus.textContent = '';
    if (el.pasteSaveBtn) el.pasteSaveBtn.disabled = false;
    // Digest slice: reset selection, summary, candidates, history, status, review
    // drafts and the open/confirm buttons so the previous brand's digest can never
    // linger or be repainted into another brand (or a logged-out view).
    digestSelection = new Set();
    digestMode = 'summary';          // selector resets to default; old saved records keep their own mode
    lastDigest = null;
    digestDrafts = new Map();
    digestReviewEvents = [];
    digestHistoryLatest = null;
    digestSaving = false;
    digestCancelToken++;
    digestOpToken++;            // invalidate any in-flight generation op's OWN finally:
                                // an old op may still run backend-side, but its cleanup must
                                // never re-enable controls belonging to this new context.
    if (el.digestSelect) el.digestSelect.innerHTML = '';
    if (el.digestStatus) el.digestStatus.textContent = '';
    if (el.digestResult) el.digestResult.classList.add('hidden');
    if (el.digestSummary) el.digestSummary.textContent = '';
    if (el.digestCandidatesBody) el.digestCandidatesBody.innerHTML = '';
    if (el.digestHistoryBody) el.digestHistoryBody.innerHTML = '';
    // New mode views also belong to the previous context: reset them so a stale
    // actions/questions frame never lingers into another brand or a logged-out view.
    if (el.digestActionsView) el.digestActionsView.classList.add('hidden');
    if (el.digestQuestionsView) el.digestQuestionsView.classList.add('hidden');
    if (el.digestActionsBody) el.digestActionsBody.innerHTML = '';
    if (el.digestQuestionsBody) el.digestQuestionsBody.innerHTML = '';
    if (el.digestMode) {
      const radios = el.digestMode.querySelectorAll('input[name="digest-mode"]');
      radios.forEach((r) => { r.checked = (r.value === 'summary'); });
    }
    const sumView = $('digest-summary-view');
    if (sumView) sumView.classList.remove('hidden');
    if (el.digestGenerateBtn) el.digestGenerateBtn.disabled = false;
    if (el.digestOpenBtn) el.digestOpenBtn.disabled = true;
    if (el.digestConfirmBtn) el.digestConfirmBtn.disabled = true;
    if (el.digestConfirmAllBtn) el.digestConfirmAllBtn.disabled = true;
    // M-03: digest export only targets the SAVED selected digest; new context has none.
    digestDlTok++; digestDlOpTok++;
    if (el.digestExportBtn) { el.digestExportBtn.disabled = true; }
  }

  let actor = null;          // { id, email, role, name }
  let brands = [];           // [{ id, name, facts }]
  let current = null;        // selected brand id
  let lastReply = null;      // last generated reply record { threadId, id, reply }
  let lang = 'zh';           // 'zh' | 'en' — UI copy language

  // ---------- internationalised copy (Chinese default, English toggle) ----------
  const I18N = {
    zh: {
      ready: 'N',
      mainTitle: 'Fieldnote Studio',
      sub: 'Your Sovereign AI Workspace',
      logout: 'Logout',
      langBtn: 'EN',
      loginHeading: 'Log in / Register',
      tabLogin: 'Log In',
      tabRegister: 'Register',
      email: 'Email',
      password: 'Password',
      login: 'Log In',
      forgot: 'Forgot password',
      resend: 'Resend verification',
      regName: 'Display name (optional)',
      regEmail: 'Email',
      regPassword: 'Password (8–128 characters)',
      register: 'Register',
      myBrands: 'My brands',
      factCount: (n) => n + ' fact' + (n === 1 ? '' : 's'),
      noBrands: 'No brands yet. Create your first brand below.',
      noFacts: 'No facts yet. Use the form below to add facts about this brand.',
      createBrand: 'Create a new brand',
      brandName: 'Brand name',
      create: 'Create brand',
      detail: 'Brand',
      addFact: 'Add / edit a business fact',
      factKey: 'Fact name (e.g. mission, products)',
      factValue: 'Fact value',
      confirmed: 'Confirmed',
      awaiting: 'Awaiting confirmation',
      note: 'Note (optional)',
      saveFact: 'Save fact',
      replyTitle: 'Reply to a customer',
      replyHint: 'Generated only from confirmed facts. If a fact is missing, please add and confirm it first.',
      customerQuestion: 'Customer question',
      generate: 'Generate reply',
      generating: 'Generating…',
      generatedReply: 'Generated reply',
      revise: 'Revise / follow up',
      revising: 'Revising…',
      copy: 'Copy',
      history: 'History & versions',
      noHistory: 'No replies yet for this brand. Generate the first one above.',
      version: 'Version',
      statusCompleted: 'completed',
      statusRevised: 'revised',
      unNumbered: 'un-numbered',
      modify: 'Continue modify',
      modifyHint: 'Natural-language change (e.g. make it two sentences, Chinese, product first)',
      revisedWith: 'Revised with guidance:',
      materialsTitle: 'Materials',
      materialsHint: 'Upload source text files (TXT/MD/PDF/DOCX). Parsed text is a material for reference — it is not automatically a confirmed business fact.',
      uploadMaterial: 'Upload material',
      uploading: 'Uploading…',
      materialsList: 'Uploaded materials',
      noMaterials: 'No materials yet for this brand. Upload a TXT/MD/PDF/DOCX above.',
      materialParsed: 'parsed',
      materialFailed: 'parse failed',
      materialUnsupported: 'unsupported',
      materialEmpty: 'empty',
      materialTooLarge: 'too large',
      detail: 'Material detail',
      pasteTitle: 'Paste source text',
      pasteHint: 'Name the source and paste its text below. Saving stores it as an immutable material — it is not automatically a confirmed business fact.',
      pasteName: 'Source name',
      pasteText: 'Source text',
      pasteSave: 'Save material',
      pasteSaving: 'Saving material…',
      pasteEmptyName: 'Enter a source name first.',
      pasteEmptyText: 'Enter some source text to save.',
      versionLabel: 'Version',
      unversioned: 'Unversioned',
      materialDlOriginal: 'Download original',
      materialDlText: 'Download text',
      materialHistoryLabel: 'Version history',
      materialHistoryEmpty: 'No version history for this material.',
      materialHistoryLoad: 'Loading history…',
      revisionTitle: 'Text revision',
      revisionHint: 'Edit the text below and save — a new immutable text version is created and the original is never overwritten. This saves edited text only, not a file replacement.',
      revisionText: 'Edited text',
      revisionSave: 'Save as new revision',
      revisionSaving: 'Saving revision…',
      revisionEmpty: 'Enter edited text before saving a revision.',
      digestExport: 'Export',
      digestExporting: 'Exporting…',
      digestExportNone: 'Open a saved digest first to export it.',
      revOf: 'Revision of',
      materialDlBusy: 'Download in progress…',
      digestTitle: 'Organise materials',
      digestHint: 'Tick parsed materials, choose a mode, then generate. Summary produces a prose overview with candidate facts to review. Action items lists specific actions with owners and due dates. Questions lists unresolved points with their source context.',
      digestGenerate: 'Generate',
      digestOpen: 'Open latest',
      digestModeLegend: 'Mode',
      modeSummary: 'Summary',
      modeActions: 'Action items',
      modeQuestions: 'Questions',
      digestActionsLabel: 'Action items',
      digestQuestionsLabel: 'Open questions',
      digestSummaryLabel: 'Prose summary',
      digestCandidatesLabel: 'Pending candidate facts (for review)',
      digestConfirm: 'Confirm selected facts',
      digestConfirmAll: 'Confirm all facts',
      digestHistoryLabel: 'Generated digests & review state',
      digestNoSelection: 'Select at least one parsed material.',
      digestSelecting: 'Select materials to summarise',
      digestGenerating: 'Generating summary…',
      digestGeneratingHint: 'The AI is organising your selected materials. Results appear here when ready.',
      digestNoCandidates: 'No candidate facts to review.',
      digestNoActions: 'No action items in this digest.',
      digestNoQuestions: 'No open questions in this digest.',
      digestToConfirm: 'To confirm',
      digestOpenMaterial: 'Open source material',
      digestSelectPrompt: 'Select one or more parsed materials to confirm.',
      digestConfirming: 'Confirming…',
      digestConfirmed: 'confirmed',
      digestAccepted: 'accepted',
      digestRejected: 'rejected',
      digestPending: 'pending review',
      digestReviewNote: 'Review note',
      digestUnknownOwner: 'Source owner not stated in the document',
      digestUnknownDate: 'Source date not stated in the document',
      digestQuoteLabel: 'Source quote',
      digestConflict: 'A different confirmed fact already exists with this key.',
      digestReplace: 'Replace existing fact',
      digestNoDigests: 'No digests generated yet for this brand.',
      digestOpenNone: 'No saved digest to open. Generate or pick one from history first.',
      digestEditValue: 'Edit fact value',
      digestSaveEdits: 'Save edits',
      digestConflictReplaceAll: 'Confirm all (replace conflicts)',
      digestReviewKey: 'Reviewed fact name (key)',
      digestReviewValue: 'Reviewed fact value',
      digestAccept: 'Accept fact',
      digestReject: 'Reject fact',
      digestReviewed: 'saved review',
      digestNoAction: 'no action (pending)',
      digestReviewSaved: 'Your review was saved. Reviewed facts below reflect the latest persisted state.',
      digestReviewError: 'Review could not be saved. Your edits are kept for correction.',
      digestConfirmHint: 'Tick a decision per candidate: Accept, Reject, or leave unchanged (pending). Edits to name/value are only submitted when you explicitly save each candidate.',
      digestReviewOf: 'Source must stay matching. Accept confirms the reviewed fact; Reject records the rejection and makes no fact change.',
      digestReplaceCheck: 'Replace existing fact with this value',
      digestEdited: 'reviewer-edited',
      digestPendingSave: 'unsaved choice:',
    },
    en: {
      ready: 'N',
      mainTitle: 'Fieldnote Studio',
      sub: 'Your Sovereign AI Workspace',
      logout: 'Logout',
      langBtn: 'CN',
      loginHeading: 'Log in / Register',
      tabLogin: 'Log In',
      tabRegister: 'Register',
      email: 'Email',
      password: 'Password',
      login: 'Log In',
      forgot: 'Forgot password',
      resend: 'Resend verification',
      regName: 'Display name (optional)',
      regEmail: 'Email',
      regPassword: 'Password (8-128 characters)',
      register: 'Register',
      myBrands: 'My brands',
      factCount: (n) => n + ' fact' + (n === 1 ? '' : 's'),
      noBrands: 'No brands yet. Create your first brand below.',
      noFacts: 'No facts yet. Use the form below to add facts about this brand.',
      createBrand: 'Create a new brand',
      brandName: 'Brand name',
      create: 'Create brand',
      detail: 'Brand',
      addFact: 'Add / edit a business fact',
      factKey: 'Fact name (e.g. mission, products)',
      factValue: 'Fact value',
      confirmed: 'Confirmed',
      awaiting: 'Awaiting confirmation',
      note: 'Note (optional)',
      saveFact: 'Save fact',
      replyTitle: 'Reply to a customer',
      replyHint: 'Generated only from confirmed facts. If a fact is missing, please add and confirm it first.',
      customerQuestion: 'Customer question',
      generate: 'Generate reply',
      generating: 'Generating…',
      generatedReply: 'Generated reply',
      revise: 'Revise / follow up',
      revising: 'Revising…',
      copy: 'Copy',
      history: 'History & versions',
      noHistory: 'No replies yet for this brand. Generate the first one above.',
      version: 'Version',
      statusCompleted: 'completed',
      statusRevised: 'revised',
      unNumbered: 'un-numbered',
      modify: 'Continue modify',
      modifyHint: 'Natural-language change (e.g. make it two sentences, Chinese, product first)',
      revisedWith: 'Revised with guidance:',
      materialsTitle: 'Materials',
      materialsHint: 'Upload source text files (TXT/MD/PDF/DOCX). Parsed text is a material for reference — it is not automatically a confirmed business fact.',
      uploadMaterial: 'Upload material',
      uploading: 'Uploading…',
      materialsList: 'Uploaded materials',
      noMaterials: 'No materials yet for this brand. Upload a TXT/MD/PDF/DOCX above.',
      materialParsed: 'parsed',
      materialFailed: 'parse failed',
      materialUnsupported: 'unsupported',
      materialEmpty: 'empty',
      materialTooLarge: 'too large',
      detail: 'Material detail',
      pasteTitle: 'Paste source text',
      pasteHint: 'Name the source and paste its text below. Saving stores it as an immutable material — it is not automatically a confirmed business fact.',
      pasteName: 'Source name',
      pasteText: 'Source text',
      pasteSave: 'Save material',
      pasteSaving: 'Saving material…',
      pasteEmptyName: 'Enter a source name first.',
      pasteEmptyText: 'Enter some source text to save.',
      versionLabel: 'Version',
      unversioned: 'Unversioned',
      materialDlOriginal: 'Download original',
      materialDlText: 'Download text',
      materialHistoryLabel: 'Version history',
      materialHistoryEmpty: 'No version history for this material.',
      materialHistoryLoad: 'Loading history…',
      revisionTitle: 'Text revision',
      revisionHint: 'Edit the text below and save — a new immutable text version is created and the original is never overwritten. This saves edited text only, not a file replacement.',
      revisionText: 'Edited text',
      revisionSave: 'Save as new revision',
      revisionSaving: 'Saving revision…',
      revisionEmpty: 'Enter edited text before saving a revision.',
      digestExport: 'Export',
      digestExporting: 'Exporting…',
      digestExportNone: 'Open a saved digest first to export it.',
      revOf: 'Revision of',
      materialDlBusy: 'Download in progress…',
      digestTitle: 'Organise materials',
      digestHint: 'Tick parsed materials, choose a mode, then generate. Summary produces a prose overview with candidate facts to review. Action items lists specific actions with owners and due dates. Questions lists unresolved points with their source context.',
      digestGenerate: 'Generate',
      digestOpen: 'Open latest',
      digestModeLegend: 'Mode',
      modeSummary: 'Summary',
      modeActions: 'Action items',
      modeQuestions: 'Questions',
      digestActionsLabel: 'Action items',
      digestQuestionsLabel: 'Open questions',
      digestSummaryLabel: 'Prose summary',
      digestCandidatesLabel: 'Pending candidate facts (for review)',
      digestConfirm: 'Confirm selected facts',
      digestConfirmAll: 'Confirm all facts',
      digestHistoryLabel: 'Generated digests & review state',
      digestNoSelection: 'Select at least one parsed material.',
      digestSelecting: 'Select materials to summarise',
      digestGenerating: 'Generating summary…',
      digestGeneratingHint: 'The AI is organising your selected materials. Results appear here when ready.',
      digestNoCandidates: 'No candidate facts to review.',
      digestNoActions: 'No action items in this digest.',
      digestNoQuestions: 'No open questions in this digest.',
      digestToConfirm: 'To confirm',
      digestOpenMaterial: 'Open source material',
      digestSelectPrompt: 'Select one or more parsed materials to confirm.',
      digestConfirming: 'Confirming…',
      digestConfirmed: 'confirmed',
      digestAccepted: 'accepted',
      digestRejected: 'rejected',
      digestPending: 'pending review',
      digestReviewNote: 'Review note',
      digestUnknownOwner: 'Source owner not stated in the document',
      digestUnknownDate: 'Source date not stated in the document',
      digestQuoteLabel: 'Source quote',
      digestConflict: 'A different confirmed fact already exists with this key.',
      digestReplace: 'Replace existing fact',
      digestNoDigests: 'No digests generated yet for this brand.',
      digestOpenNone: 'No saved digest to open. Generate or pick one from history first.',
      digestEditValue: 'Edit fact value',
      digestSaveEdits: 'Save edits',
      digestConflictReplaceAll: 'Confirm all (replace conflicts)',
      digestReviewKey: 'Reviewed fact name (key)',
      digestReviewValue: 'Reviewed fact value',
      digestAccept: 'Accept fact',
      digestReject: 'Reject fact',
      digestReviewed: 'saved review',
      digestNoAction: 'no action (pending)',
      digestReviewSaved: 'Your review was saved. Reviewed facts below reflect the latest persisted state.',
      digestReviewError: 'Review could not be saved. Your edits are kept for correction.',
      digestConfirmHint: 'Tick a decision per candidate: Accept, Reject, or leave unchanged (pending). Edits to name/value are only submitted when you explicitly save each candidate.',
      digestReviewOf: 'Source must stay matching. Accept confirms the reviewed fact; Reject records the rejection and makes no fact change.',
      digestReplaceCheck: 'Replace existing fact with this value',
      digestEdited: 'reviewer-edited',
      digestPendingSave: 'unsaved choice:',
    },
  };

  // ---------- i18n ----------
  // Current copy table. Static labels are applied via data-i18n attributes on
  // the static DOM; dynamic strings use t('key').
  function t(key) {
    const c = I18N[lang] || I18N.zh;
    return (c && c[key]) != null ? c[key] : key;
  }
  function applyI18n() {
    const c = I18N[lang] || I18N.zh;
    document.querySelectorAll('[data-i18n]').forEach((n) => {
      const k = n.getAttribute('data-i18n');
      if (c[k] != null) n.textContent = c[k];
    });
    el.langToggle.textContent = c.langBtn;
    if (actor) renderActor(actor);
    renderBrandList();
    if (current) renderFactList(brands.find((b) => b.id === current));
    loadReplyHistory();
  }

  // ---------- helpers ----------
  function api(pathname, opts) {
    opts = opts || {};
    return fetch(pathname, {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }).then(async (r) => {
      let data = {};
      try { data = await r.json(); } catch (e) { /* non-json */ }
      if (!r.ok) {
        const err = new Error((data && data.message) || 'Request failed');
        err.status = r.status;
        err.data = data;
        throw err;
      }
      return data;
    });
  }

  let toastTimer = null;
  function toast(msg, kind) {
    el.toast.textContent = msg;
    el.toast.className = 'toast' + (kind ? ' ' + kind : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.className = 'toast hidden'; }, 4000);
  }

  function showView(name) {
    const isAuth = name === 'auth';
    el.authView.classList.toggle('hidden', !isAuth);
    el.workspaceView.classList.toggle('hidden', isAuth);
    el.accountMenu.classList.toggle('hidden', isAuth);
  }

  function setFormError(form, field, message) {
    // A compact, always-visible inline error.
    if (!form._err) {
      const div = document.createElement('div');
      div.className = 'form-error';
      form.appendChild(div);
      form._err = div;
    }
    form._err.textContent = message;
    form._err.classList.remove('hidden');
  }
  function clearFormError(form) {
    if (form && form._err) form._err.classList.add('hidden');
  }

  // ---------- auth flows ----------
  function switchTab(which) {
    const loginVisible = which === 'login';
    el.loginForm.classList.toggle('hidden', !loginVisible);
    el.registerForm.classList.toggle('hidden', loginVisible);
    el.tabLogin.classList.toggle('active', loginVisible);
    el.tabRegister.classList.toggle('active', !loginVisible);
  }

  function renderActor(user) {
    actor = user;
    el.actorEmail.textContent = user.email;
    const roleNames = { owner: 'Owner', editor: 'Editor', admin: 'Admin' };
    el.actorRole.textContent = roleNames[user.role] || user.role;
  }

  function showAccount() {
    showView('workspace');
    renderActor(actor);
    loadBrands();
    loadReplyHistory();
    loadMaterials();
  }

  // ---------- brands ----------
  function loadBrands() {
    api('/api/business/list').then((data) => {
      brands = data.businesses || [];
      renderBrandList();
      if (current && !brands.find((b) => b.id === current)) current = null;
      if (!current && brands.length) selectBrand(brands[0].id);
      else if (!current) { showDetail(false); }
      else {
        // current is still valid after a refresh (e.g. post-save): re-render the
        // fact list from the freshly fetched facts so saved rows appear inline.
        const b = brands.find((x) => x.id === current);
        if (b) renderFactList(b);
        else showDetail(false);
      }
    }).catch((e) => toast(e.message, 'err'));
  }

  function renderBrandList() {
    el.brandList.innerHTML = '';
    if (!brands.length) {
      const p = document.createElement('div');
      p.className = 'fact-empty';
      p.textContent = t('noBrands');
      el.brandList.appendChild(p);
      return;
    }
    brands.forEach((b) => {
      // Real <button> for keyboard accessibility (Tab/Enter/Space).
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'brand-card' + (b.id === current ? ' selected' : '');
      card.setAttribute('aria-pressed', String(b.id === current));
      const name = document.createElement('div');
      name.className = 'bb-name';
      name.textContent = b.name;
      const meta = document.createElement('div');
      meta.className = 'bb-meta';
      meta.textContent = t('factCount')(Object.keys(b.facts || {}).length);
      card.appendChild(name);
      card.appendChild(meta);
      card.addEventListener('click', () => selectBrand(b.id));
      el.brandList.appendChild(card);
    });
  }

  function selectBrand(id) {
    // Brand switch: drop the previous brand's material list/detail immediately so
    // a stale in-flight response for the old brand can never paint into the new one.
    clearBrandUI();
    current = id;
    renderBrandList();
    const b = brands.find((x) => x.id === id);
    if (b) renderFactList(b);
    loadReplyHistory();
    loadMaterials();
    refreshDigestPanels();
    loadDigestHistory();
  }

  // Toggles only visibility of the detail panel. It must NEVER call
  // renderFactList (and renderFactList must never call this with show=true),
  // otherwise the two functions recurse infinitely -> stack overflow.
  function showDetail(show) {
    el.brandDetail.classList.toggle('hidden', !show);
  }

  function renderFactList(b) {
    el.detailTitle.textContent = b.name;
    showDetail(true);
    el.factList.innerHTML = '';
    const keys = Object.keys(b.facts || {});
    if (!keys.length) {
      const p = document.createElement('div');
      p.className = 'fact-empty';
      p.textContent = 'No facts yet. Use the form below to add facts about this brand.';
      el.factList.appendChild(p);
      return;
    }
    keys.forEach((k) => {
      const f = b.facts[k];
      const item = document.createElement('div');
      item.className = 'fact-item';
      const body = document.createElement('div');
      body.className = 'f-body';
      const key = document.createElement('div');
      key.className = 'f-key';
      key.textContent = k;
      const val = document.createElement('div');
      val.className = 'f-val';
      val.textContent = f.value || '(empty)';
      body.appendChild(key);
      body.appendChild(val);
      if (f.note) {
        const m = document.createElement('div');
        m.className = 'f-meta';
        m.textContent = 'Note: ' + f.note;
        body.appendChild(m);
      }
      const badge = document.createElement('span');
      badge.className = 'badge ' + (f.confirmed ? 'ok' : 'gap');
      badge.textContent = f.confirmed ? t('confirmed') : t('awaiting');
      item.appendChild(body);
      item.appendChild(badge);
      el.factList.appendChild(item);
    });
  }

  // ---------- reply to customer (closed loop) ----------
  function loadReplyHistory() {
    if (!current) { el.replyHistoryList.innerHTML = ''; return; }
    const brandId = current;
    const gen = viewGen;
    api('/api/replies/list/' + brandId).then((data) => {
      if (gen !== viewGen || current !== brandId) return;
      renderReplyHistory(data.replies || []);
    }).catch((e) => {
      if (gen !== viewGen || current !== brandId) return;
      // Non-fatal: show the empty state so the panel still renders.
      renderReplyHistory([]);
      if (e.status && e.status >= 400 && e.status < 500) return;
      toast(e.message, 'err');
    });
  }

  // ---------- M-03 materials (TXT/MD/PDF/DOCX) ----------
  function loadMaterials() {
    if (!current) { el.materialListBody.innerHTML = ''; return; }
    // Capture the brand + session generation at request time. If the user switches
    // brand or logs out before this resolves, the response is stale and discarded.
    const gen = viewGen;
    const brandAtCall = current;
    api('/api/materials/list/' + brandAtCall).then((data) => {
      if (gen !== viewGen || current !== brandAtCall) return; // stale: brand/session changed
      materials = data.materials || [];
      renderMaterialList();
      refreshDigestPanels();
    }).catch((e) => {
      if (gen !== viewGen || current !== brandAtCall) return; // stale: don't reuse empty list
      materials = [];
      renderMaterialList();
      refreshDigestPanels();
      if (e.status && e.status >= 400 && e.status < 500) return;
      toast(e.message, 'err');
    });
  }

  function renderMaterialList() {
    el.materialListBody.innerHTML = '';
    if (!materials.length) {
      const p = document.createElement('div');
      p.className = 'fact-empty';
      p.textContent = t('noMaterials');
      el.materialListBody.appendChild(p);
      return;
    }
    materials.forEach((m) => {
      const row = document.createElement('div');
      row.className = 'material-row';
      const head = document.createElement('div');
      head.className = 'm-head';
      const name = document.createElement('span');
      name.className = 'm-name';
      name.textContent = m.filename;
      // real status label
      const lv = { parsed: t('materialParsed'), failed: t('materialFailed'), unsupported: t('materialUnsupported'), empty: t('materialEmpty'), too_large: t('materialTooLarge') };
      const badge = document.createElement('span');
      badge.className = 'badge ' + (m.status === 'parsed' ? 'ok' : 'gap');
      badge.textContent = lv[m.status] || m.status;
      head.appendChild(name);
      head.appendChild(badge);
      const meta = document.createElement('div');
      meta.className = 'm-meta';
      meta.textContent = (m.type ? m.type.toUpperCase() + ' · ' : '') + m.size + ' bytes · ' + m.createdAt;
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn btn-ghost m-open';
      openBtn.textContent = 'View';
      openBtn.addEventListener('click', () => openMaterial(m.id));
      row.appendChild(head);
      row.appendChild(meta);
      row.appendChild(openBtn);
      el.materialListBody.appendChild(row);
    });
  }

  function openMaterial(id) {
    const m = materials.find((x) => x.id === id);
    if (!m) { toast('Material not found.', 'err'); return; }
    // Captured brand + generation + render token. A stale response (brand switched,
    // logged out, or a different material opened while this was in flight) must never
    // repaint the detail panel, stash a cross-brand record, or touch downloads that
    // now belong to another material.
    const gen = viewGen;
    const brandAtCall = current;
    const idAtCall = id;
    materialTok++;
    const mtok = materialTok;
    // Detail view is being re-targeted: a previously opened material's download
    // region and revision form are hidden until THIS open resolves and repaints them.
    if (el.materialDlOriginal) { el.materialDlOriginal.disabled = true; el.materialDlOriginal.classList.add('hidden'); }
    if (el.materialDlText) { el.materialDlText.disabled = true; el.materialDlText.classList.add('hidden'); }
    if (el.materialHistoryBody) el.materialHistoryBody.innerHTML = '';
    if (el.revisionText) el.revisionText.value = '';
    if (el.revisionStatus) el.revisionStatus.textContent = '';
    if (el.revisionSaveBtn) el.revisionSaveBtn.disabled = true;
    api('/api/materials/' + brandAtCall + '/' + idAtCall).then((data) => {
      if (gen !== viewGen || current !== brandAtCall || mtok !== materialTok) return; // stale: discard
      const rec = data.material;
      if (!rec || rec.id !== idAtCall) { toast('Material not found.', 'err'); return; }
      lastMaterial = rec;
      // Real, traceable identity and status — never invented, never a private path.
      const statusLbl = lvLabel(rec.status);
      el.materialDetailTitle.textContent = (rec.filename || m.filename) + ' · ' + rec.id + ' — ' + statusLbl;
      const metaParts = [(rec.type ? rec.type.toUpperCase() : '') + ' · ' + (rec.size != null ? rec.size + ' bytes' : '')];
      if (rec.createdAt) metaParts.push(rec.createdAt);
      el.materialDetailMeta.textContent = metaParts.filter(Boolean).join('  ·  ');
      el.materialDetailHash.textContent = rec.sha256 ? 'SHA-256: ' + rec.sha256 : '';
      // Version lineage: ONLY persisted values are shown. Legacy records carry no
      // version field, so they are truthfully labelled Unversioned rather than
      // inventing version1. revisionOf + revisionOfName come from the stored record.
      if (el.materialDetailVersion) {
        const v = (rec.version !== undefined && rec.version !== null && rec.version !== '')
          ? String(rec.version) : t('unversioned');
        const lineage = [];
        if (rec.revisionOf) lineage.push('revision of ' + rec.revisionOf);
        lineage.push('version: ' + v);
        if (rec.parentId) lineage.push('parent: ' + rec.parentId);
        el.materialDetailVersion.textContent = lineage.join('  ·  ');
      }
      if (rec.status === 'parsed' && rec.text) {
        el.materialDetailText.textContent = rec.text;
      } else {
        // Failed / empty / unsupported materials have no body: show the honest
        // error and the source metadata instead of pretending there is text.
        el.materialDetailText.textContent = rec.error || ('No text available (status: ' + rec.status + ').');
      }
      // Saved (page/paragraph/line) references rendered from stored data — real and
      // traceable back to the source, never fabricated.
      if (el.materialDetailRefs) {
        el.materialDetailRefs.innerHTML = '';
        const refs = Array.isArray(rec.refs) ? rec.refs : [];
        if (refs.length) {
          refs.forEach((r, i) => {
            const loc = [];
            if (r.page != null) loc.push('p' + r.page);
            if (r.paragraph != null) loc.push('¶' + r.paragraph);
            if (r.line != null) loc.push('L' + r.line);
            const div = document.createElement('div');
            div.className = 'ref-item';
            const lc = document.createElement('span');
            lc.className = 'ref-loc';
            lc.textContent = 'ref ' + (i + 1) + (loc.length ? ' [' + loc.join(' ') + ']' : '') + ': ';
            const tx = document.createElement('span');
            tx.textContent = r.text || '';
            div.appendChild(lc);
            div.appendChild(tx);
            el.materialDetailRefs.appendChild(div);
          });
        } else {
          const p = document.createElement('div');
          p.className = 'ref-item';
          p.textContent = 'No source references stored for this material.';
          el.materialDetailRefs.appendChild(p);
        }
      }
      // The revision editor is scope-labelled a TEXT REVISION: it always accepts and
      // saves text (never implying a PDF/DOCX replacement upload). It is pre-filled
      // with this record's stored text when available so it can be edited and saved
      // as a new immutable version of the selected material.
      if (el.revisionText) el.revisionText.value = (rec.status === 'parsed' && rec.text) ? rec.text : '';
      if (el.revisionSaveBtn) el.revisionSaveBtn.disabled = false;
      if (el.revisionStatus) el.revisionStatus.textContent = '';
      // Original download is available for EVERY stored material: the backend
      // serves the stored original bytes by stored id (never a client path). Text
      // download needs a stored text body.
      if (el.materialDlOriginal) { el.materialDlOriginal.classList.remove('hidden'); el.materialDlOriginal.disabled = false; }
      if (el.materialDlText) {
        const hasText = rec.status === 'parsed' && !!rec.text;
        el.materialDlText.classList.toggle('hidden', !hasText);
        el.materialDlText.disabled = !hasText;
      }
      el.materialDetail.classList.remove('hidden');
      loadMaterialHistory(idAtCall);
      renderMaterialList(); // keep row statuses consistent with the opened record
    }).catch((e) => {
      if (gen !== viewGen || current !== brandAtCall || mtok !== materialTok) return; // stale
      toast(e.message, 'err');
    });
  }

  // ---------- M-03 paste / revision / history / downloads ----------
  // Save pasted source text as a new immutable material. The busy lifetime is owned
  // by THIS call's own .finally (pasteOpToken); a brand/logout or material change
  // may bump viewGen/render tokens to discard stale THEN/CATCH, but only the owner
  // clears pasteSaving so changing context can never enable a duplicate save or
  // leave the button permanently disabled in the new context.
  function pasteMaterial() {
    if (!current) { toast('Select a brand first.', 'err'); return; }
    const name = el.pasteName.value.trim();
    const text = el.pasteText.value;
    if (!name) { if (el.pasteStatus) el.pasteStatus.textContent = t('pasteEmptyName'); toast(t('pasteEmptyName'), 'err'); return; }
    if (!text || !text.trim()) { if (el.pasteStatus) el.pasteStatus.textContent = t('pasteEmptyText'); toast(t('pasteEmptyText'), 'err'); return; }
    if (pasteSaving) { toast('Paste save already in progress.', 'err'); return; }
    const gen = viewGen;
    const brandAtCall = current;
    pasteSaving = true;
    el.pasteSaveBtn.disabled = true;
    if (el.pasteStatus) el.pasteStatus.textContent = t('pasteSaving');
    api('/api/materials/paste', { method: 'POST', body: { brandId: brandAtCall, name, text } })
      .then((data) => {
        if (gen !== viewGen || current !== brandAtCall) return; // stale: brand/session changed
        const mat = data.material;
        if (!mat || !mat.id) { if (el.pasteStatus) el.pasteStatus.textContent = 'Paste saved but returned no material.'; return; }
        el.pasteName.value = '';
        el.pasteText.value = '';
        if (el.pasteStatus) el.pasteStatus.textContent = '';
        if (el.revisionText) el.revisionText.value = '';
        toast('Material ' + mat.id + ' saved from pasted text.', 'ok');
        // Refresh the list + detail for the SAME brand so the new material appears
        // and, if no material is open yet, becomes the selected detail.
        loadMaterials();
        if (mat.id) openMaterial(mat.id);
      })
      .catch((e) => {
        if (gen !== viewGen || current !== brandAtCall) return; // stale
        if (el.pasteStatus) el.pasteStatus.textContent = 'Paste failed: ' + e.message;
        toast(e.message, 'err');
      })
      .finally(() => {
        // Only the OWNING op (matched by pasteSaving lifetime) clears busy. A stale
        // op that already finished rendering must never re-enable the new context.
        pasteSaving = false;
        if (gen === viewGen && current === brandAtCall) {
          el.pasteSaveBtn.disabled = false;
          if (el.pasteStatus && el.pasteStatus.textContent === t('pasteSaving')) el.pasteStatus.textContent = '';
        }
      });
  }

  function createRevision() {
    if (!current) { toast('Select a brand first.', 'err'); return; }
    const parent = lastMaterial;
    if (!parent || !parent.id) { toast('Open a material first to create a text revision.', 'err'); return; }
    const text = el.revisionText.value;
    if (!text || !text.trim()) { if (el.revisionStatus) el.revisionStatus.textContent = t('revisionEmpty'); toast(t('revisionEmpty'), 'err'); return; }
    if (revisionSaving) { toast('Revision save already in progress.', 'err'); return; }
    const gen = viewGen;
    const brandAtCall = current;
    const parentId = parent.id;
    // Op-lifetime ownership: this call's own .finally clears revisionSaving so a
    // material/history change (which bumps viewGen/materialTok) can never release an
    // in-flight save or re-enable a duplicate in the new context.
    revisionSaving = true;
    el.revisionSaveBtn.disabled = true;
    if (el.revisionStatus) el.revisionStatus.textContent = t('revisionSaving');
    api('/api/materials/revision/' + brandAtCall + '/' + parentId, { method: 'POST', body: { text } })
      .then((data) => {
        if (gen !== viewGen || current !== brandAtCall) return; // stale: brand/session changed
        const mat = data.material;
        if (!mat || !mat.id) { if (el.revisionStatus) el.revisionStatus.textContent = 'Revision saved but returned no material.'; return; }
        if (el.revisionStatus) el.revisionStatus.textContent = '';
        toast('New text revision ' + mat.id + ' created from ' + parentId + '.', 'ok');
        // Show the newly created revision as the selected material (this also loads
        // its version lineage + history and pre-fills its text for the next revision).
        loadMaterials();
        openMaterial(mat.id);
      })
      .catch((e) => {
        if (gen !== viewGen || current !== brandAtCall) return; // stale
        if (el.revisionStatus) el.revisionStatus.textContent = 'Revision failed: ' + e.message;
        toast(e.message, 'err');
      })
      .finally(() => {
        revisionSaving = false;
        if (gen === viewGen && current === brandAtCall) {
          el.revisionSaveBtn.disabled = false;
          if (el.revisionStatus && el.revisionStatus.textContent === t('revisionSaving')) el.revisionStatus.textContent = '';
        }
      });
  }

  function loadMaterialHistory(id) {
    if (!current) return;
    if (!id) return;
    const gen = viewGen;
    const brandAtCall = current;
    const idAtCall = id;
    historyTok++;
    const htok = historyTok;
    if (el.materialHistoryBody) el.materialHistoryBody.innerHTML = '<div class="fact-empty">' + t('materialHistoryLoad') + '</div>';
    api('/api/materials/history/' + brandAtCall + '/' + idAtCall).then((data) => {
      if (gen !== viewGen || current !== brandAtCall || htok !== historyTok) return; // stale
      const box = el.materialHistoryBody;
      if (!box) return;
      box.innerHTML = '';
      const list = Array.isArray(data.history) ? data.history : [];
      if (!list.length) {
        const p = document.createElement('div');
        p.className = 'fact-empty';
        p.textContent = t('materialHistoryEmpty');
        box.appendChild(p);
        return;
      }
      // Only persisted version field values are shown; legacy rows without a
      // version are labelled Unversioned and each row reopens its ACTUAL material id.
      list.forEach((h) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'history-item';
        const v = (h.version !== undefined && h.version !== null && h.version !== '') ? String(h.version) : t('unversioned');
        const bits = [];
        bits.push((h.id || 'material') + ' · ' + v);
        if (h.revisionOf) bits.push('revision of ' + h.revisionOf);
        if (h.createdAt) bits.push(h.createdAt);
        row.textContent = bits.join('  ·  ');
        row.addEventListener('click', () => openMaterial(h.id));
        box.appendChild(row);
      });
    }).catch((e) => {
      if (gen !== viewGen || current !== brandAtCall || htok !== historyTok) return; // stale
      const box = el.materialHistoryBody;
      if (!box) return;
      box.innerHTML = '';
      const p = document.createElement('div');
      p.className = 'fact-empty';
      p.textContent = 'History failed: ' + e.message;
      box.appendChild(p);
      if (e.status && e.status >= 400 && e.status < 500) return;
      toast(e.message, 'err');
    });
  }

  // Authenticated browser download that resolves to a stored material id + kind on
  // the server. The client NEVER passes a filesystem path: kind is restricted to the
  // fixed set original|text and the id is the stored material id. Same-origin only.
  function downloadMaterial(kind) {
    if (!current) { toast('Select a brand first.', 'err'); return; }
    if (kind !== 'original' && kind !== 'text') { toast('Unsupported download kind.', 'err'); return; }
    const m = lastMaterial;
    if (!m || !m.id) { toast('Open a material first to download it.', 'err'); return; }
    const gen = viewGen;
    const brandAtCall = current;
    const idAtCall = m.id;
    dlTok++;
    const dtok = dlTok;
    const safeName = String(m.filename || (kind === 'original' ? 'original' : 'text'));
    fetch('/api/materials/export/' + brandAtCall + '/' + idAtCall + '?kind=' + encodeURIComponent(kind), {
      method: 'GET',
      credentials: 'same-origin',
    }).then((r) => {
      if (gen !== viewGen || current !== brandAtCall || dtok !== dlTok) return; // stale
      if (!r.ok) {
        return r.json().then((d) => { const e = new Error((d && d.message) || 'Download failed'); e.status = r.status; throw e; }).catch((err) => { throw err; });
      }
      const disp = r.headers.get('Content-Disposition') || '';
      let fn = safeName;
      const mm = /filename\*?=(?:"([^"]+)"|([^;]+))/i.exec(disp);
      if (mm) fn = (mm[1] || mm[2] || '').trim() || safeName;
      return r.blob().then((blob) => {
        if (gen !== viewGen || current !== brandAtCall || dtok !== dlTok) return; // stale
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fn;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        toast('Downloaded ' + (kind === 'original' ? 'original' : 'text') + ' for ' + idAtCall + '.', 'ok');
      });
    }).catch((e) => {
      if (gen !== viewGen || current !== brandAtCall || dtok !== dlTok) return; // stale
      toast(e.message, 'err');
    });
  }

  // Export the SAVED selected digest by stored digest id (never an unsaved candidate
  // draft). The backend returns the full persisted digest; the client only supplies
  // the stored digest id.
  function exportDigest() {
    if (!current) { toast('Select a brand first.', 'err'); return; }
    const d = lastDigest;
    if (!d || !d.id) { toast(t('digestExportNone'), 'err'); return; }
    const gen = viewGen;
    const brandAtCall = current;
    const idAtCall = d.id;
    digestDlTok++;
    const dtok = digestDlTok;
    if (el.digestExportBtn) el.digestExportBtn.disabled = true;
    if (el.digestStatus) el.digestStatus.textContent = t('digestExporting');
    fetch('/api/materials/digests/export/' + brandAtCall + '/' + idAtCall, {
      method: 'GET',
      credentials: 'same-origin',
    }).then((r) => {
      if (gen !== viewGen || current !== brandAtCall || dtok !== digestDlTok) return; // stale
      if (!r.ok) {
        return r.json().then((d2) => { const e = new Error((d2 && d2.message) || 'Export failed'); e.status = r.status; throw e; }).catch((err) => { throw err; });
      }
      const disp = r.headers.get('Content-Disposition') || '';
      let fn = 'digest-' + idAtCall + '.json';
      const mm = /filename\*?=(?:"([^"]+)"|([^;]+))/i.exec(disp);
      if (mm) fn = (mm[1] || mm[2] || '').trim() || fn;
      return r.blob().then((blob) => {
        if (gen !== viewGen || current !== brandAtCall || dtok !== digestDlTok) return; // stale
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fn;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        toast('Exported digest ' + idAtCall + '.', 'ok');
        if (el.digestStatus) el.digestStatus.textContent = '';
      });
    }).catch((e) => {
      if (gen !== viewGen || current !== brandAtCall || dtok !== digestDlTok) return; // stale
      if (el.digestExportBtn) el.digestExportBtn.disabled = false;
      if (el.digestStatus) el.digestStatus.textContent = 'Export failed: ' + e.message;
      toast(e.message, 'err');
    });
  }

  // ---------- M-03 material digest (summary + pending candidate facts) ----------
  // Selection checkboxes (keyboard-accessible <label><input type=checkbox>) rebuilt
  // from the loaded parsed materials. Only status==='parsed' materials can be chosen
  // - the server rejects any other selection BEFORE any AI call, so the UI mirrors
  // that contract instead of sending doomed requests.
  function renderDigestSelection() {
    const box = el.digestSelect;
    if (!box) return;
    box.innerHTML = '';
    const parsed = materials.filter((m) => m.status === 'parsed');
    if (!parsed.length) {
      const p = document.createElement('div');
      p.className = 'fact-empty';
      p.textContent = t('digestSelecting');
      box.appendChild(p);
      return;
    }
    parsed.forEach((m) => {
      const label = document.createElement('label');
      label.className = 'digest-sel';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = m.id;
      cb.checked = digestSelection.has(m.id);
      cb.addEventListener('change', () => {
        if (cb.checked) digestSelection.add(m.id); else digestSelection.delete(m.id);
      });
      const txt = document.createElement('span');
      // Real identity + upload time from the stored row - never invented. The id is
      // the material's stable owner-scoped identity used by the digest API.
      txt.textContent = m.filename + ' · ' + (m.createdAt || 'unknown upload time') + ' · ' + m.id;
      label.appendChild(cb);
      label.appendChild(txt);
      box.appendChild(label);
    });
  }

  // Rebuild the digest selection whenever the materials list is reloaded/updated.
  // Called after loadMaterials and after upload reconciliation so checkboxes always
  // match the loaded set for the CURRENT brand (gen-guarded by the caller).
  function refreshDigestPanels() {
    renderDigestSelection();
  }

  function loadDigestHistory() {
    if (!current) { if (el.digestHistoryBody) el.digestHistoryBody.innerHTML = ''; return; }
    const gen = viewGen;
    const brandAtCall = current;
    api('/api/materials/digests/list/' + brandAtCall).then((data) => {
      if (gen !== viewGen || current !== brandAtCall) return; // stale: discard
      renderDigestHistory(data.digests || []);
    }).catch((e) => {
      if (gen !== viewGen || current !== brandAtCall) return; // stale
      renderDigestHistory([]);
      if (e.status && e.status >= 400 && e.status < 500) return;
      toast(e.message, 'err');
    });
  }

  // History list is metadata only (id/status/summary/candidateCount/createdAt). Each
  // row is a real keyboard-accessible button that reopens the saved digest.
  function renderDigestHistory(list) {
    const box = el.digestHistoryBody;
    if (!box) return;
    box.innerHTML = '';
    if (!Array.isArray(list) || !list.length) {
      digestHistoryLatest = null;
      if (el.digestOpenBtn) el.digestOpenBtn.disabled = true;
      const p = document.createElement('div');
      p.className = 'fact-empty';
      p.textContent = t('digestNoDigests');
      box.appendChild(p);
      return;
    }
    // Track the newest saved row so 'Open latest' can truthfully reopen it even
    // after a refresh where lastDigest is null. Sorted newest-first below uses the
    // same createdAt ordering, so the first element is the latest.
    const sorted = [...list].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    digestHistoryLatest = (sorted[0] && sorted[0].id) || null;
    if (el.digestOpenBtn) el.digestOpenBtn.disabled = !digestHistoryLatest;
    sorted.forEach((d) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'digest-history-item';
      const mode = d.mode === 'actions' || d.mode === 'questions' ? d.mode : 'summary';
      let countTxt;
      if (mode === 'actions') {
        const n = Number.isInteger(d.actionItemCount) ? d.actionItemCount : 0;
        countTxt = n + ' action item' + (n === 1 ? '' : 's');
      } else if (mode === 'questions') {
        const n = Number.isInteger(d.questionCount) ? d.questionCount : 0;
        countTxt = n + ' question' + (n === 1 ? '' : 's');
      } else {
        const n = Number.isInteger(d.candidateCount) ? d.candidateCount : 0;
        countTxt = n + ' candidate' + (n === 1 ? '' : 's');
      }
      const time = fmtTime(d.createdAt);
      btn.textContent = (d.id || 'digest') + ' · ' + (d.status || 'draft') + ' · ' + mode + ' · ' +
        countTxt + (time ? ' · ' + time : '');
      btn.addEventListener('click', () => openDigest(d.id));
      box.appendChild(btn);
    });
  }

  // Generate a digest from the selected parsed materials against the EXISTING
  // owner-brand API. The response carries the summary prose and the candidate facts
  // with REAL source citations; generation NEVER confirms facts (they stay pending).
  // Like openDigest, starting a generation advances the request-identity token and
  // clears old review drafts/state so a stale response can never repaint the most
  // recently selected digest.
  function generateDigest() {
    if (!current) { toast('Select a brand first.', 'err'); return; }
    const chosen = materials.filter((m) => digestSelection.has(m.id) && m.status === 'parsed').map((m) => m.id);
    if (!chosen.length) { toast(t('digestNoSelection'), 'err'); return; }
    const gen = viewGen;
    const brandAtCall = current;
    const modeAtCall = digestMode; // exact selected mode for this generation
    // Operation identity: this call OWNS the Generate busy lifetime. A mode switch
    // or brand/logout may bump the RENDER token (digestCancelToken) to discard stale
    // then/catch, but only THIS op's own .finally (matched by opTok) clears busy, so
    // a mode change can never re-enable Generate while this call is still running.
    digestOpToken++;
    const opTok = digestOpToken;
    // New request identity: invalidate any in-flight open/reviews for a previous digest.
    digestCancelToken++;
    const tok = digestCancelToken;
    digestDrafts = new Map();
    digestReviewEvents = [];
    el.digestGenerateBtn.disabled = true;
    // Mode-specific loading copy for the ACTUAL chosen digest mode. The generic
    // 'Generating summary…' never appears for the other modes.
    const loadingCopy = { actions: 'Generating action items…', questions: 'Generating questions…', summary: 'Generating summary…' };
    el.digestStatus.textContent = loadingCopy[modeAtCall] || 'Generating…';
    api('/api/materials/digest/' + brandAtCall, { method: 'POST', body: { materialIds: chosen, mode: modeAtCall } })
      .then((data) => {
        if (gen !== viewGen || current !== brandAtCall || tok !== digestCancelToken) return; // stale: discard
        const d = data.digest;
        if (!d || !d.id) { el.digestStatus.textContent = 'Generation finished but returned no digest.'; return; }
        el.digestStatus.textContent = '';
        lastDigest = d;
        el.digestOpenBtn.disabled = false;
        renderDigestResult(d);
        loadDigestReviews();
        loadDigestHistory();
        toast('Digest ' + d.id + ' generated.', 'ok');
      })
      .catch((e) => {
        if (gen !== viewGen || current !== brandAtCall || tok !== digestCancelToken) return; // stale
        el.digestStatus.textContent = 'Generation failed: ' + e.message;
        toast(e.message, 'err');
      })
      .finally(() => {
        // Clear busy by THIS operation's own identity (opTok), NOT the render token.
        // Even if a mode switch/brand/logout has already bumped digestCancelToken (so
        // stale then/catch no-op above), the owning call's finally must clear busy and
        // recompute Generate controls. Cleanup of an old op must never re-enable
        // controls belonging to a NEW context: only re-enable when this op is still the
        // current operation AND still in the same brand/session (viewGen, digestOpToken).
        if (opTok === digestOpToken && gen === viewGen) {
          if (current === brandAtCall) {
            // Same brand: this op owns the Generate busy state, so clear it.
            el.digestGenerateBtn.disabled = false;
          } else {
            // Brand changed: this op's cleanup must not touch the new brand's controls.
            // The new context (clearBrandUI) already restored its own Generate state.
          }
        }
      });
  }

  // Reopen a saved digest (from history or the Open-latest button). Fetched full
  // detail carries summary + candidates with genuine source quotations. Each open
  // advances the request-identity token so an older response can never repaint the
  // most recently selected digest (rapid history A→B must never render A/reviews
  // over B). Old review drafts/state are cleared at open start; success validates
  // token+generation+brand+expected digest before rendering and then loads that
  // digest's persisted reviews.
  function openDigest(id) {
    if (!current) { toast('Select a brand first.', 'err'); return; }
    if (!id) { toast('Digest id missing.', 'err'); return; }
    const gen = viewGen;
    const brandAtCall = current;
    const idAtCall = id;
    // New request identity: invalidate any in-flight open/reviews for a previous digest.
    digestCancelToken++;
    const tok = digestCancelToken;
    // Clear review drafts/state for the previously shown digest.
    digestDrafts = new Map();
    digestReviewEvents = [];
    el.digestStatus.textContent = 'Opening ' + idAtCall + '…';
    api('/api/materials/digests/' + brandAtCall + '/' + idAtCall).then((data) => {
      if (gen !== viewGen || current !== brandAtCall || tok !== digestCancelToken) return; // stale: discard
      const d = data.digest;
      if (!d || d.id !== idAtCall) { el.digestStatus.textContent = ''; toast('Digest not found.', 'err'); return; }
      lastDigest = d;
      el.digestStatus.textContent = '';
      el.digestOpenBtn.disabled = false;
      renderDigestResult(d);
      loadDigestReviews();
      toast('Opened digest ' + d.id + '.', 'ok');
    }).catch((e) => {
      if (gen !== viewGen || current !== brandAtCall || tok !== digestCancelToken) return; // stale
      el.digestStatus.textContent = 'Open failed: ' + e.message;
      toast(e.message, 'err');
    });
  }


  // Effective persisted review state for a candidate: the LATEST audit event for
  // that candidateId (accept/reject with reviewed key/value), or null if none.
  function effectiveReview(candidateId) {
    if (!Array.isArray(digestReviewEvents)) return null;
    for (let i = digestReviewEvents.length - 1; i >= 0; i--) {
      if (digestReviewEvents[i] && digestReviewEvents[i].candidateId === candidateId) return digestReviewEvents[i];
    }
    return null;
  }

  // Load the persisted review audit for the currently open digest (GET /reviews).
  // Captures session-generation + brand + digest identity; discards stale responses
  // so two history opens in one brand can never let an older response overwrite the
  // most recently selected digest (each open bumps digestCancelToken).
  function loadDigestReviews() {
    if (!current || !lastDigest || !lastDigest.id) return;
    const gen = viewGen;
    const brandAtCall = current;
    const idAtCall = lastDigest.id;
    const tok = digestCancelToken;
    api('/api/materials/digests/' + brandAtCall + '/' + idAtCall + '/reviews').then((data) => {
      if (gen !== viewGen || current !== brandAtCall || tok !== digestCancelToken) return; // stale
      if (lastDigest && lastDigest.id !== idAtCall) return;
      digestReviewEvents = Array.isArray(data.reviews) ? data.reviews : [];
      renderDigestResult(lastDigest);
    }).catch((e) => {
      if (gen !== viewGen || current !== brandAtCall || tok !== digestCancelToken) return; // stale
      if (e.status && e.status >= 400 && e.status < 500) { digestReviewEvents = []; renderDigestResult(lastDigest); return; }
      toast(e.message, 'err');
    });
  }

  // Render a digest: the SUMMARY prose is shown separately from the candidate
  // review cards. The generated summary and candidate facts are IMMUTABLE and never
  // rewritten; later review (accept/reject/edited values) is shown separately on
  // each card from the persisted audit. Each card exposes editable reviewed
  // key/value plus deliberate Accept/Reject actions and an explicit Replace checkbox
  // for an already-confirmed fact. No decision (pending) stays distinct from a
  // saved review - nothing is ever silently confirmed. The internal CANDIDATES JSON
  // protocol stays hidden.
  // Minimised English source summary line for Actions/Questions items (genuine
  // materialId / sha256 / ref / quote from the persisted record). All untrusted
  // text is applied via textContent (never innerHTML).
  function sourceLineFor(prefix, item) {
    const parts = [];
    if (prefix) parts.push(prefix + ': ' + (item.materialId || 'unknown'));
    if (item.sha256) parts.push('SHA-256: ' + item.sha256);
    if (item.ref) parts.push('ref ' + item.ref);
    return parts.join(' · ');
  }

  // Build a keyboard-operable <details> source disclosure reusing the same visual
  // classes as the Summary candidate cards (.d-src / .d-src-body / .d-src-id /
  // .ref-quote). quote text is always set via textContent.
  function buildSourceDetails(item) {
    const src = document.createElement('details');
    src.className = 'd-src';
    const srcSum = document.createElement('summary');
    srcSum.textContent = t('digestQuoteLabel');
    src.appendChild(srcSum);
    const srcBody = document.createElement('div');
    srcBody.className = 'd-src-body';
    const idLine = document.createElement('div');
    idLine.className = 'd-src-id';
    idLine.textContent = sourceLineFor('source', item);
    srcBody.appendChild(idLine);
    if (item.quote) {
      const quote = document.createElement('blockquote');
      quote.className = 'ref-quote';
      quote.textContent = String(item.quote);
      srcBody.appendChild(quote);
    }
    src.appendChild(srcBody);
    return src;
  }

  // Reuse the existing material-open flyout when a source materialId is available.
  // openMaterial(id) expects the material ID (not the whole object), so we forward
  // the actual source-material ID from the persisted action/question record.
  function wireOpenMaterial(target, materialId) {
    if (!target || !materialId) return;
    target.addEventListener('click', () => {
      openMaterial(materialId);
    });
  }

  // Render the Actions mode view from a persisted record. Empty actionItems array
  // is an honest empty state (nothing is invented).
  function renderActionsView(d) {
    const view = el.digestActionsView;
    const body = el.digestActionsBody;
    if (!view || !body) return;
    body.innerHTML = '';
    const items = Array.isArray(d.actionItems) ? d.actionItems : [];
    if (!items.length) {
      const p = document.createElement('div');
      p.className = 'fact-empty';
      p.textContent = t('digestNoActions');
      body.appendChild(p);
      return;
    }
    items.forEach((a) => {
      const card = document.createElement('div');
      card.className = 'digest-cand';
      // action headline
      const head = document.createElement('div');
      head.className = 'd-fact-head';
      const fact = document.createElement('span');
      fact.className = 'd-fact';
      fact.textContent = a.action || '(empty action)';
      head.appendChild(fact);
      card.appendChild(head);
      // owner / due date, null => To confirm
      const meta = document.createElement('div');
      meta.className = 'd-meta';
      meta.textContent = 'owner: ' + (a.owner ? a.owner : t('digestToConfirm')) + ' · due: ' + (a.dueDate ? a.dueDate : t('digestToConfirm'));
      card.appendChild(meta);
      // source disclosure + open material link
      const src = buildSourceDetails(a);
      if (a.materialId) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn btn-ghost d-open-material';
        openBtn.textContent = t('digestOpenMaterial');
        wireOpenMaterial(openBtn, a.materialId);
        card.appendChild(openBtn);
      }
      card.appendChild(src);
      body.appendChild(card);
    });
  }

  // Render the Questions mode view from a persisted record: the unresolved question
  // plus note and source context. No fabricated answers are shown.
  function renderQuestionsView(d) {
    const view = el.digestQuestionsView;
    const body = el.digestQuestionsBody;
    if (!view || !body) return;
    body.innerHTML = '';
    const items = Array.isArray(d.questions) ? d.questions : [];
    if (!items.length) {
      const p = document.createElement('div');
      p.className = 'fact-empty';
      p.textContent = t('digestNoQuestions');
      body.appendChild(p);
      return;
    }
    items.forEach((q) => {
      const card = document.createElement('div');
      card.className = 'digest-cand';
      const head = document.createElement('div');
      head.className = 'd-fact-head';
      const fact = document.createElement('span');
      fact.className = 'd-fact';
      fact.textContent = q.question || '(empty question)';
      head.appendChild(fact);
      card.appendChild(head);
      if (q.note) {
        const note = document.createElement('div');
        note.className = 'd-meta';
        note.textContent = 'note: ' + q.note;
        card.appendChild(note);
      }
      const src = buildSourceDetails(q);
      if (q.materialId) {
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn btn-ghost d-open-material';
        openBtn.textContent = t('digestOpenMaterial');
        wireOpenMaterial(openBtn, q.materialId);
        card.appendChild(openBtn);
      }
      card.appendChild(src);
      body.appendChild(card);
    });
  }

  function renderDigestResult(d) {
    if (!d) return;
    // Mode of the SAVED record drives what we render (legacy without mode => Summary).
    const mode = d.mode === 'actions' || d.mode === 'questions' ? d.mode : 'summary';
    el.digestResult.classList.remove('hidden');
    // M-03: the rendered result is the SAVED selected digest (lastDigest has already
    // been set to it by generateDigest/openDigest), so Export can target the exact
    // stored digest id. It must be enabled here — not for unsaved candidate drafts.
    if (el.digestExportBtn) { el.digestExportBtn.disabled = false; }
    // New-style Views container: show exactly the saved mode's panel. The summary
    // prose+candidates live in #digest-summary-view; the confirm actions are only
    // meaningful for Summary Candidate review, so they hide for other modes too.
    if (el.digestActionsView) el.digestActionsView.classList.toggle('hidden', mode !== 'actions');
    if (el.digestQuestionsView) el.digestQuestionsView.classList.toggle('hidden', mode !== 'questions');
    const sumView = $('digest-summary-view');
    if (sumView) sumView.classList.toggle('hidden', mode !== 'summary');
    const confirmWrap = el.digestConfirmBtn ? el.digestConfirmBtn.parentElement : null;
    if (confirmWrap) confirmWrap.classList.toggle('hidden', mode !== 'summary');
    // Actions/Questions render FIRST, before any Summary empty-candidate return.
    if (mode === 'actions') { renderActionsView(d); return; }
    if (mode === 'questions') { renderQuestionsView(d); return; }
    // Summary mode: delegate to the existing prose+candidate renderer.
    if (el.digestSummary) el.digestSummary.textContent = d.summary || '';
    const body = el.digestCandidatesBody;
    if (!body) return;
    body.innerHTML = '';
    const cands = Array.isArray(d.candidates) ? d.candidates : [];
    if (!cands.length) {
      const p = document.createElement('div');
      p.className = 'fact-empty';
      p.textContent = t('digestNoCandidates');
      body.appendChild(p);
      return;
    }
    cands.forEach((c) => {
      const cid = c.id;
      const prior = effectiveReview(cid);
      const draft = digestDrafts.get(cid) || {};
      // Persisted review state (if any) is the review baseline; drafts keep edits
      // that have not been submitted yet during this open.
      const reviewedKey = (draft.keyEdited === true ? draft.key : ((prior && prior.key) || c.fact));
      const reviewedValue = (draft.valueEdited === true ? draft.value : ((prior && prior.value) || c.fact));
      // PERSISTED status derives ONLY from server prior events. An unsaved draft
      // decision (including after a 409 conflict) must never pretend persisted
      // acceptance; it is shown separately as a pending-save indication.
      const persistedDecision = prior ? prior.decision : '';
      const draftDecision = draft.decision; // may be undefined (no choice yet)
      const editedKey = draft.keyEdited === true || (prior && prior.keyEdited);
      const editedValue = draft.valueEdited === true || (prior && prior.valueEdited);

      const card = document.createElement('div');
      card.className = 'digest-cand';
      // --- immutable generated fact (never rewritten) ---
      const factHead = document.createElement('div');
      factHead.className = 'd-fact-head';
      const fact = document.createElement('span');
      fact.className = 'd-fact';
      fact.textContent = c.fact || '(empty)';
      factHead.appendChild(fact);
      // Status badge: pending (no persisted action) vs saved review (accept/reject).
      const badge = document.createElement('span');
      badge.className = 'badge ' + (persistedDecision ? (persistedDecision === 'accept' ? 'ok' : 'err') : 'gap');
      badge.textContent = persistedDecision ? (persistedDecision === 'accept' ? t('digestAccepted') : t('digestRejected')) : t('digestPending');
      factHead.appendChild(badge);
      // Unsaved draft choice is shown separately as a pending-save indicator so the
      // badge never claims persisted acceptance for a not-yet-saved selection. The
      // element always exists and is toggled by refreshPendingUI so a staged
      // Accept/Reject decision is visible immediately without remounting the card.
      const pendingEl = document.createElement('span');
      pendingEl.className = 'badge d-pending-save';
      pendingEl.hidden = !draftDecision;
      pendingEl.textContent = t('digestPendingSave') + ' ' + (draftDecision === 'accept' ? t('digestAccepted') : t('digestRejected'));
      factHead.appendChild(pendingEl);
      card.appendChild(factHead);
      // Owner/date stay unknown when the document did not state them.
      const ownerDate = document.createElement('div');
      ownerDate.className = 'd-meta';
      ownerDate.textContent = 'owner: ' + (c.owner ? c.owner : t('digestUnknownOwner')) + ' · date: ' + (c.date ? c.date : t('digestUnknownDate'));
      card.appendChild(ownerDate);
      // --- editable reviewed key/value (submitted only on deliberate save) ---
      const form = document.createElement('div');
      form.className = 'd-form';
      const keyLabel = document.createElement('label');
      keyLabel.className = 'd-label';
      keyLabel.textContent = t('digestReviewKey');
      keyLabel.setAttribute('for', 'digest-key-' + cid);
      const keyIn = document.createElement('input');
      keyIn.type = 'text';
      keyIn.id = 'digest-key-' + cid;
      keyIn.value = reviewedKey;
      keyIn.addEventListener('input', () => { const cur = digestDrafts.get(cid) || {}; digestDrafts.set(cid, Object.assign({}, cur, { key: keyIn.value, keyEdited: keyIn.value !== (prior && prior.key !== undefined ? prior.key : c.fact) })); });
      const valLabel = document.createElement('label');
      valLabel.className = 'd-label';
      valLabel.textContent = t('digestReviewValue');
      valLabel.setAttribute('for', 'digest-val-' + cid);
      const valIn = document.createElement('textarea');
      valIn.rows = 2;
      valIn.id = 'digest-val-' + cid;
      valIn.value = reviewedValue;
      valIn.addEventListener('input', () => { const cur = digestDrafts.get(cid) || {}; digestDrafts.set(cid, Object.assign({}, cur, { value: valIn.value, valueEdited: valIn.value !== (prior && prior.value !== undefined ? prior.value : c.fact) })); });
      form.appendChild(keyLabel);
      form.appendChild(keyIn);
      form.appendChild(valLabel);
      form.appendChild(valIn);
      // Explicit replace-existing checkbox (for an already-confirmed conflicting fact).
      // Distinguish undefined draft from explicit false so a prior true can be unchecked.
      const repLabel = document.createElement('label');
      repLabel.className = 'd-replace';
      const repCheck = document.createElement('input');
      repCheck.type = 'checkbox';
      repCheck.id = 'digest-rep-' + cid;
      repCheck.checked = (draft.replace === true) || (draft.replace === undefined && prior && prior.replace === true);
      const repTxt = document.createElement('span');
      repTxt.textContent = t('digestReplaceCheck');
      repLabel.appendChild(repCheck);
      repLabel.appendChild(repTxt);
      repCheck.addEventListener('change', () => { const cur = digestDrafts.get(cid) || {}; digestDrafts.set(cid, Object.assign({}, cur, { replace: repCheck.checked })); });
      form.appendChild(repLabel);
      // Note field (optional, recorded in audit).
      const noteLabel = document.createElement('label');
      noteLabel.className = 'd-label';
      noteLabel.textContent = t('digestReviewNote');
      noteLabel.setAttribute('for', 'digest-note-' + cid);
      const noteIn = document.createElement('input');
      noteIn.type = 'text';
      noteIn.id = 'digest-note-' + cid;
      noteIn.value = (draft.note !== undefined ? draft.note : ((prior && prior.note) || ''));
      noteIn.addEventListener('input', () => { const cur = digestDrafts.get(cid) || {}; digestDrafts.set(cid, Object.assign({}, cur, { note: noteIn.value })); });
      form.appendChild(noteLabel);
      form.appendChild(noteIn);
      // Deliberate Accept / Reject buttons (mutually exclusive; default no-action).
      // The handlers read the CURRENT draft/effective choice at click time so an edit
      // made after a selection can be deliberately re-confirmed (clicking Accept again
      // re-accepts the edited value rather than clearing it).
      const actions = document.createElement('div');
      actions.className = 'd-actions';
      const acceptBtn = document.createElement('button');
      acceptBtn.type = 'button';
      acceptBtn.className = 'btn btn-primary d-act';
      acceptBtn.textContent = t('digestAccept');
      const rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'btn btn-danger d-act';
      rejectBtn.textContent = t('digestReject');
      const updateActive = () => {
        const cur = digestDrafts.get(cid);
        const choice = cur && cur.decision !== undefined ? cur.decision : persistedDecision;
        acceptBtn.classList.toggle('active', choice === 'accept');
        rejectBtn.classList.toggle('active', choice === 'reject');
      };
      // Reflect a just-staged draft decision immediately: update the pending-save
      // badge in place (without remounting the card, which would drop focus and the
      // note being typed) and refresh the confirm button from the SAME draft state
      // that submitDigestReviews reads, so explicit save is enabled exactly when a
      // deliberate accept/reject is staged and disabled again when it is cleared.
      const refreshPendingUI = () => {
        const cur = digestDrafts.get(cid) || {};
        const staged = cur.decision === 'accept' || cur.decision === 'reject';
        pendingEl.hidden = !staged;
        if (staged) pendingEl.textContent = t('digestPendingSave') + ' ' + (cur.decision === 'accept' ? t('digestAccepted') : t('digestRejected'));
        refreshConfirmEnabled();
      };
      const setDecision = (decision) => {
        const cur = digestDrafts.get(cid) || {};
        digestDrafts.set(cid, Object.assign({}, cur, { decision, conflict: undefined }));
        updateActive();
        refreshPendingUI();
      };
      acceptBtn.addEventListener('click', () => {
        const cur = digestDrafts.get(cid);
        const choice = cur && cur.decision !== undefined ? cur.decision : persistedDecision;
        setDecision(choice === 'accept' ? '' : 'accept');
      });
      rejectBtn.addEventListener('click', () => {
        const cur = digestDrafts.get(cid);
        const choice = cur && cur.decision !== undefined ? cur.decision : persistedDecision;
        setDecision(choice === 'reject' ? '' : 'reject');
      });
      updateActive();
      actions.appendChild(acceptBtn);
      actions.appendChild(rejectBtn);
      form.appendChild(actions);
      card.appendChild(form);
      // --- genuine source disclosure: keyboard-operable details/summary ---
      const src = document.createElement('details');
      src.className = 'd-src';
      const srcSum = document.createElement('summary');
      srcSum.textContent = t('digestQuoteLabel');
      src.appendChild(srcSum);
      const srcBody = document.createElement('div');
      srcBody.className = 'd-src-body';
      const idLine = document.createElement('div');
      idLine.className = 'd-src-id';
      idLine.textContent = 'source: ' + (c.materialId || 'unknown') + (c.sha256 ? ' · SHA-256: ' + c.sha256 : '') + (c.ref ? ' · ref ' + c.ref : '');
      srcBody.appendChild(idLine);
      const quote = document.createElement('blockquote');
      quote.className = 'ref-quote';
      quote.textContent = c.quote ? String(c.quote) : '';
      srcBody.appendChild(quote);
      src.appendChild(srcBody);
      card.appendChild(src);
      body.appendChild(card);
      // Conflict / error banner keeps the current edit visible in the card.
      if (draft.conflict) {
        const clash = document.createElement('div');
        clash.className = 'd-conflict';
        clash.textContent = draft.conflict;
        card.appendChild(clash);
      }
    });
  }

  // Enable/disable the explicit save (Confirm) button from the SAME draft state that
  // submitDigestReviews reads: enabled only while at least one candidate has a
  // deliberate accept/reject staged and not yet persisted, AND no save is in
  // flight. Pure pending (no decision) never enables save, and selection changes
  // never re-enable while a POST is in progress. Called after every
  // Accept/Reject staging/clear and after a confirm POST settles.
  function refreshConfirmEnabled() {
    if (!el.digestConfirmBtn) return;
    let hasDecision = false;
    digestDrafts.forEach((dr) => { if (dr && (dr.decision === 'accept' || dr.decision === 'reject')) hasDecision = true; });
    el.digestConfirmBtn.disabled = digestSaving || !hasDecision;
  }

  // Submit the reviewer's deliberate decisions (accept/reject) to the CONTROLLED
  // confirm endpoint. Only candidates with an explicit decision are submitted;
  // no-action/pending candidates are never silently confirmed. Edited key/value and
  // the replace flag ride along per decision. On success the persisted review audit
  // and the latest effective state are re-fetched and confirmed facts refresh.
  function submitDigestReviews() {
    if (!current || !lastDigest || !lastDigest.id) { toast('Open a digest to review first.', 'err'); return; }
    const decisions = [];
    digestDrafts.forEach((dr, cid) => {
      if (dr.decision !== 'accept' && dr.decision !== 'reject') return; // pending stays pending
      const cand = (Array.isArray(lastDigest.candidates) ? lastDigest.candidates : []).find((x) => x.id === cid);
      const prior = effectiveReview(cid);
      decisions.push({
        candidateId: cid,
        decision: dr.decision,
        key: (dr.keyEdited === true && dr.key !== undefined) ? dr.key : ((prior && prior.key) || (cand && cand.fact) || ''),
        value: (dr.valueEdited === true && dr.value !== undefined) ? dr.value : ((prior && prior.value) || (cand && cand.fact) || ''),
        replace: dr.decision === 'accept' && dr.replace === true,
        note: (dr.note !== undefined && dr.note.trim()) ? dr.note.trim() : '',
      });
    });
    if (!decisions.length) { toast(t('digestSelectPrompt'), 'err'); return; }
    const gen = viewGen;
    const brandAtCall = current;
    const idAtCall = lastDigest.id;
    const tok = digestCancelToken;
    // Prevent repeat submit while this POST is in flight; selection changes cannot
    // re-enable Confirm until the POST settles (refreshConfirmEnabled reads saving).
    digestSaving = true;
    refreshConfirmEnabled();
    api('/api/materials/digests/' + brandAtCall + '/' + idAtCall + '/confirm', { method: 'POST', body: { decisions } })
      .then((data) => {
        if (gen !== viewGen || current !== brandAtCall || tok !== digestCancelToken) return;
        // Clear submitted drafts (they are now persisted) then re-fetch review state.
        decisions.forEach((dd) => digestDrafts.delete(dd.candidateId));
        toast(t('digestReviewSaved'), 'ok');
        loadDigestReviews();
        loadDigestHistory();
        loadBrands();
      })
      .catch((e) => {
        if (gen !== viewGen || current !== brandAtCall || tok !== digestCancelToken) return; // stale
        // Keep current edits for correction; surface the conflict/error visibly.
        if (e.data && e.data.error === 'FACT_CONFLICT') {
          const cid = e.data.candidateId;
          const dr = digestDrafts.get(cid);
          if (dr) digestDrafts.set(cid, Object.assign({}, dr, { conflict: t('digestConflict') + ' ' + (e.data.existingValue !== undefined ? 'Existing value: ' + e.data.existingValue : '') }));
          renderDigestResult(lastDigest);
        }
        if (el.digestStatus) el.digestStatus.textContent = t('digestReviewError') + ' ' + e.message;
        toast(e.message, 'err');
      })
      .finally(() => {
        if (gen === viewGen && tok === digestCancelToken) {
          digestSaving = false;
          refreshConfirmEnabled(); // derives from CURRENT drafts + saving, never unconditional
        }
      });
  }


  function lvLabel(status) {
    const lv = { parsed: t('materialParsed'), failed: t('materialFailed'), unsupported: t('materialUnsupported'), empty: t('materialEmpty'), too_large: t('materialTooLarge') };
    return lv[status] || status;
  }

  function uploadMaterial() {
    if (!current) { toast('Select a brand first.', 'err'); return; }
    const f = el.materialFile.files && el.materialFile.files[0];
    if (!f) { toast('Choose a file first.', 'err'); return; }
    // Client-side size guard matches the server cap (20 MB).
    if (f.size > 20 * 1024 * 1024) {
      toast('File exceeds the 20 MB limit.', 'err');
      el.materialFile.value = '';
      return;
    }
    // Capture the destination (brand) and session generation BEFORE FileReader
    // starts. The POST and every .then/.catch use ONLY this captured context, so
    // switching brand A->B mid-read can never store A's file under B or paint
    // A's text back into B's panel; stale results are discarded.
    const gen = viewGen;
    const brandAtCall = current;
    const fname = f.name;
    const reader = new FileReader();
    el.materialUploadBtn.disabled = true;
    el.materialUploadStatus.textContent = t('uploading') + ' ' + fname;
    reader.onload = () => {
      const base64 = String(reader.result).split(',')[1] || '';
      api('/api/materials/upload', {
        method: 'POST',
        body: { brandId: brandAtCall, filename: fname, content: base64 },
      }).then((data) => {
        if (gen !== viewGen || current !== brandAtCall) return; // stale: discard entirely
        el.materialUploadStatus.textContent = data.material
          ? 'Saved: ' + data.material.filename + ' (' + (lvLabel(data.material.status)) + ', ' + data.material.size + ' bytes)'
          : 'Upload finished.';
        el.materialFile.value = '';
        materials.unshift(data.material || {});
        renderMaterialList();
        refreshDigestPanels();
        toast(data.material && data.material.status === 'parsed' ? 'Material parsed and saved.' : 'Material recorded (' + lvLabel(data.material.status) + ').', data.material && data.material.status === 'parsed' ? 'ok' : 'err');
      }).catch((e) => {
        if (gen !== viewGen || current !== brandAtCall) return; // stale: don't toast into new brand
        // A 422 parse_failed still persisted the material server-side; the response
        // carries it in e.data.material. Reconcile it into the list by its real ID so
        // the failed row appears immediately, without turning the honest failure into
        // a parsed success.
        const failed = (e.data && e.data.material) || null;
        if (failed && failed.id) {
          const i = materials.findIndex((m) => m.id === failed.id);
          if (i >= 0) materials[i] = failed; else materials.unshift(failed);
          renderMaterialList();
          refreshDigestPanels();
        }
        el.materialUploadStatus.textContent = 'Upload failed: ' + e.message;
        toast(e.message, 'err');
      }).finally(() => {
        if (gen === viewGen) el.materialUploadBtn.disabled = false;
      });
    };
    reader.onerror = () => {
      if (gen !== viewGen) return; // stale
      el.materialUploadBtn.disabled = false;
      el.materialUploadStatus.textContent = 'Could not read the file.';
      toast('Could not read the file.', 'err');
    };
    reader.readAsDataURL(f);
  }

  function renderReplyHistory(replies) {
    el.replyHistoryList.innerHTML = '';
    if (!replies.length) {
      const p = document.createElement('div');
      p.className = 'fact-empty';
      p.textContent = t('noHistory');
      el.replyHistoryList.appendChild(p);
      return;
    }
    // Newest first (the API returns newest-first already; sort defensively).
    [...replies].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')).forEach((r) => {
      const item = document.createElement('details');
      item.className = 'history-item';
      const sum = document.createElement('summary');
      // Honest version label: legacy records written before the version field
      // existed have version:null and are labelled "un-numbered" — we never
      // fabricate a version number for pre-existing data (Round 10 contract).
      const ver = Number.isInteger(r.version) ? 'v' + r.version : t('unNumbered');
      const time = fmtTime(r.createdAt);
      const question = (r.question && r.question.trim()) ? r.question.trim() : '(no question)';
      sum.innerHTML = '<span class="hv-ver">' + ver + '</span> \u00b7 ' +
        '<span class="hv-status">' + (r.status === 'revised' ? t('statusRevised') : t('statusCompleted')) + '</span> \u00b7 ' +
        (time ? '<span class="hv-time">' + time + '</span> \u00b7 ' : '') + r.id +
        '<div class="hv-question">' + escapeHtml(question) + '</div>';
      const pre = document.createElement('div');
      pre.className = 'reply-text';
      pre.textContent = r.reply;
      item.appendChild(sum);
      // Show the operator's revision guidance verbatim (readable, not truncated)
      // so history discloses exactly which directive produced this revision.
      if (r.guidance && String(r.guidance).trim()) {
        const g = document.createElement('div');
        g.className = 'reply-guidance-text';
        g.textContent = t('revisedWith') + ' ' + String(r.guidance).trim();
        item.appendChild(g);
      }
      item.appendChild(pre);
      // "Continue modify" — load this version into the edit area so the operator
      // can type a natural-language change (e.g. "make it two sentences, Chinese,
      // product first") and send a real revision that keeps the prior version.
      const modBtn = document.createElement('button');
      modBtn.type = 'button';
      modBtn.className = 'modify-btn';
      modBtn.setAttribute('data-reply', r.id);
      modBtn.textContent = t('modify');
      modBtn.addEventListener('click', () => continueModify(r));
      const row = document.createElement('div');
      row.className = 'history-row';
      row.appendChild(item);
      row.appendChild(modBtn);
      el.replyHistoryList.appendChild(row);
    });
  }

  // Human-friendly local time (e.g. 17:48) from an ISO timestamp; '' if absent.
  function fmtTime(ts) {
    if (!ts) return '';
    const d = new Date(ts);
    if (isNaN(d.getTime())) return '';
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    return hh + ':' + mm;
  }
  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function generateReply() {
    const q = (el.replyQuestion.value || '').trim();
    if (!q) { toast('Please enter the customer question first.', 'err'); return; }
    el.replyGenerateBtn.disabled = true;
    el.replyGenerateBtn.textContent = 'Generating\u2026';
    const brandId = current;
    const gen = viewGen;
    api('/api/replies/generate/' + brandId, { method: 'POST', body: { question: q } })
      .then((data) => {
        if (gen !== viewGen || current !== brandId) return;
        // API returns the saved record nested under { reply: saved } (Round 10).
        const r = data.reply || {};
        lastReply = { threadId: r.threadId, id: r.id, reply: r.reply, businessId: current };
        el.replyText.textContent = r.reply;
        el.replyResult.classList.remove('hidden');
        toast(r.usage ? 'Generated \u00b7 ' + (r.usage.output_tokens || 0) + ' output tokens' : 'Generated', 'ok');
        // Refresh history immediately (the generate response carries no history).
        loadReplyHistory();
      })
      .catch((e) => {
        toast(e.message, 'err');
        if (e.data && e.data.missingFacts) {
          // Surface which facts must still be confirmed.
          toast('Missing confirmed fact(s): ' + e.data.missingFacts.join(', '), 'err');
        }
      })
      .finally(() => {
        if (gen !== viewGen) return;
        el.replyGenerateBtn.disabled = false;
        el.replyGenerateBtn.textContent = t('generate');
      });
  }

  function reviseReply() {
    if (!lastReply || lastReply.businessId !== current) { toast('Select or generate a reply for this brand first.', 'err'); return; }
    const target = lastReply;
    const gen = viewGen;
    const question = el.replyQuestion.value.trim();
    const guidance = (el.replyGuidance && el.replyGuidance.value || '').trim();
    el.replyReviseBtn.disabled = true;
    el.replyReviseBtn.textContent = 'Revising\u2026';
    api('/api/replies/revise/' + target.id, { method: 'POST', body: { question, guidance } })
      .then((data) => {
        if (gen !== viewGen || current !== target.businessId || lastReply !== target) return;
        const r = data.reply || {};
        lastReply = { threadId: r.threadId, id: r.id, reply: r.reply, businessId: current };
        el.replyText.textContent = r.reply;
        if (el.replyGuidance) el.replyGuidance.value = '';
        toast(r.usage ? 'Revised \u00b7 ' + (r.usage.output_tokens || 0) + ' output tokens' : 'Revised', 'ok');
        // Refresh history immediately (the revise response carries no history).
        loadReplyHistory();
      })
      .catch((e) => toast(e.message, 'err'))
      .finally(() => {
        if (gen !== viewGen) return;
        el.replyReviseBtn.disabled = false;
        el.replyReviseBtn.textContent = t('revise');
      });
  }

  // \"Continue modify\": load a selected history version into the edit area so the
  // operator sees the customer question + prior reply and can type a fresh
  // natural-language requirement (e.g. \"make it two sentences, Chinese, product
  // first\"). The real revision targets THIS reply/thread and keeps all prior
  // versions. Works after refresh because the guidance field is a real input.
  function continueModify(r) {
    if (!r) return;
    if (el.replyQuestion) el.replyQuestion.value = (r.question || '').trim();
    if (el.replyText) el.replyText.textContent = r.reply || '';
    if (el.replyResult) el.replyResult.classList.remove('hidden');
    if (el.replyGuidance) { el.replyGuidance.value = ''; el.replyGuidance.focus(); }
    // Revising re-targets the selected version (not just the latest).
    lastReply = { threadId: r.threadId, id: r.id, reply: r.reply, businessId: current };
    toast('Loaded ' + r.id + ' into the editor. Type a change below and click Revise.', 'ok');
  }

  function copyReply() {
    const text = el.replyText.textContent;
    if (!text) { toast('Nothing to copy yet.', 'err'); return; }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => toast('Copied to clipboard', 'ok')).catch(() => copyFallback(text));
    } else {
      copyFallback(text);
    }
  }
  function copyFallback(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('Copied to clipboard', 'ok'); }
    catch (e) { toast('Copy failed - select the text manually.', 'err'); }
    document.body.removeChild(ta);
  }

  // ---------- events ----------
  el.tabLogin.addEventListener('click', () => switchTab('login'));
  el.tabRegister.addEventListener('click', () => switchTab('register'));

  el.loginForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    clearFormError(el.loginForm);
    const payload = { email: el.loginEmail.value.trim(), password: el.loginPassword.value };
    api('/api/auth/login', { method: 'POST', body: payload })
      .then((data) => {
        renderActor(data.user);
        toast('Logged in as ' + data.user.email, 'ok');
        el.loginEmail.value = ''; el.loginPassword.value = '';
        showAccount();
      })
      .catch((e) => setFormError(el.loginForm, null, e.message));
  });

  el.registerForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    clearFormError(el.registerForm);
    const payload = {
      name: el.regName.value.trim(),
      email: el.regEmail.value.trim(),
      password: el.regPassword.value,
    };
    api('/api/auth/register', { method: 'POST', body: payload })
      .then((data) => {
        renderActor(data.user);
        toast('Account created for ' + data.user.email, 'ok');
        el.regName.value = ''; el.regEmail.value = ''; el.regPassword.value = '';
        showAccount();
      })
      .catch((e) => setFormError(el.registerForm, null, e.message));
  });

  el.logoutBtn.addEventListener('click', () => {
    api('/api/auth/logout', { method: 'POST', body: {} }).catch(() => {});
    // Boundary: bump viewGen + clear brand UI so in-flight material callbacks for
    // the old session are invalidated (they must never paint into a logged-out view).
    clearBrandUI();
    actor = null; brands = []; current = null;
    toast('Logged out', 'ok');
    showView('auth');
    switchTab('login');
  });

  function emailNotAvailable(e) {
    const msg = e.data && e.data.code === 'email_unavailable'
      ? 'Email service is not available in this build. Password reset / verification cannot be sent.'
      : e.message;
    toast(msg, 'err');
  }
  el.forgotLink.addEventListener('click', (ev) => {
    ev.preventDefault();
    const email = el.loginEmail.value.trim();
    if (!email) { toast('Enter your email first.', 'err'); return; }
    el.forgotLink.disabled = true;
    api('/api/auth/forgot', { method: 'POST', body: { email } })
      .then((d) => toast((d && d.message) || 'Reset link sent.', 'ok'))
      .catch(emailNotAvailable)
      .finally(() => { el.forgotLink.disabled = false; });
  });
  el.resendLink.addEventListener('click', (ev) => {
    ev.preventDefault();
    const email = el.loginEmail.value.trim();
    if (!email) { toast('Enter your email first to resend verification.', 'err'); return; }
    api('/api/auth/resend', { method: 'POST', body: { email } })
      .then((d) => toast((d && d.message) || 'Verification resent.', 'ok'))
      .catch(emailNotAvailable);
  });

  el.createBrandBtn.addEventListener('click', () => {
    const name = el.newBrandName.value.trim();
    if (name.length < 2) { toast('Brand name must be at least 2 characters.', 'err'); return; }
    el.createBrandBtn.disabled = true;
    api('/api/business', { method: 'POST', body: { name } })
      .then((data) => {
        toast('Brand "' + data.business.name + '" created.', 'ok');
        el.newBrandName.value = '';
        loadBrands();
        // Reuse the normal brand-selection path so the new brand's material state
        // loads immediately (empty-state included) and no prior brand details remain.
        selectBrand(data.business.id);
      })
      .catch((e) => toast(e.message, 'err'))
      .finally(() => { el.createBrandBtn.disabled = false; });
  });

  el.langToggle.addEventListener('click', () => {
    lang = lang === 'zh' ? 'en' : 'zh';
    applyI18n();
    toast('Language: ' + (lang === 'zh' ? 'Chinese' : 'English'), 'ok');
  });

  el.replyGenerateBtn.addEventListener('click', generateReply);
  el.replyReviseBtn.addEventListener('click', reviseReply);
  el.replyCopyBtn.addEventListener('click', copyReply);

  el.materialUploadBtn.addEventListener('click', uploadMaterial);
  el.materialFile.addEventListener('change', () => {
    el.materialUploadStatus.textContent = '';
  });

  // Digest workflow: Generate sends the current selection to the owner-brand digest
  // API; Open reopens a saved digest (from history or Open-latest) via openDigest.
  // Confirm submits only deliberate accept/reject decisions (with edited values and
  // the replace flag) to the controlled confirm endpoint - pending candidates are
  // never silently confirmed, so confirm-all stays disabled.
  el.digestGenerateBtn.addEventListener('click', generateDigest);
  if (el.digestConfirmBtn) el.digestConfirmBtn.addEventListener('click', submitDigestReviews);
  if (el.digestConfirmAllBtn) el.digestConfirmAllBtn.disabled = true; // no silent confirm-all
  // Mode selector: switching the radio updates digestMode state and, because a
  // different mode produces a different result shape, invalidates any in-flight
  // generate/open responses (digestCancelToken) and clears the incompatible
  // result/draft so one mode's output can never be shown under another mode. The
  // selector is NOT re-applied to an already rendered saved digest - reopening a
  // history row uses the record's own saved mode.
  if (el.digestMode) {
    el.digestMode.addEventListener('change', (ev) => {
      const v = ev.target && ev.target.value;
      const next = (v === 'actions' || v === 'questions') ? v : 'summary';
      if (next !== digestMode) {
        digestMode = next;
        digestCancelToken++;       // discard stale in-flight generate/open responses
        digestDrafts = new Map();  // review drafts belong to the previous digest view
        lastDigest = null;         // rendered result was for the previous mode
        el.digestStatus.textContent = '';
        if (el.digestResult) el.digestResult.classList.add('hidden');
        if (el.digestConfirmBtn) el.digestConfirmBtn.disabled = true;
        // M-03: lastDigest no longer refers to the rendered result, so Export must be
        // disabled until a saved digest is re-rendered (renderDigestResult re-enables).
        if (el.digestExportBtn) el.digestExportBtn.disabled = true;
        // NO proactive re-enable of Generate here: a mode switch bumps the RENDER
        // token (digestCancelToken) so stale then/catch no-op, but that does NOT
        // cancel the running generation operation. Generate must stay disabled
        // until the OWNING operation's own .finally clears busy by its digestOpToken
        // identity (see generateDigest) — even if the mode changed meanwhile. Only
        // 'Open latest' reflects history availability independent of the op lifetime.
        if (el.digestOpenBtn) el.digestOpenBtn.disabled = !digestHistoryLatest;
      }
    });
  }
  // 'Open latest' truthfully derives the newest saved digest from the loaded
  // history (the most recently created row), so it still works after an ordinary
  // refresh when lastDigest is null. It never fabricates a digest: with no history
  // row loaded it stays a clear no-op with guidance.
  if (el.digestOpenBtn) {
    el.digestOpenBtn.addEventListener('click', () => {
      const latestId = digestHistoryLatest;
      if (latestId) { openDigest(latestId); return; }
      if (lastDigest && lastDigest.id) { openDigest(lastDigest.id); return; }
      toast(t('digestOpenNone'), 'err');
    });
  }

  el.saveFactBtn.addEventListener('click', () => {
    if (!current) { toast('Select a brand first.', 'err'); return; }
    const key = el.factKey.value.trim();
    if (!key) { toast('Fact name is required.', 'err'); return; }
    const payload = {
      key,
      value: el.factValue.value.trim(),
      confirmed: el.factConfirmed.checked,
      note: el.factNote.value.trim(),
    };
    el.saveFactBtn.disabled = true;
    api('/api/business/' + current, { method: 'PATCH', body: payload })
      .then(() => {
        toast('Fact "' + key + '" saved (SOT updated).', 'ok');
        el.factKey.value = ''; el.factValue.value = ''; el.factNote.value = '';
        el.factConfirmed.checked = false;
        loadBrands();
      })
      .catch((e) => toast(e.message, 'err'))
      .finally(() => { el.saveFactBtn.disabled = false; });
  });

  // ---------- boot: restore session on refresh ----------
  applyI18n();
  api('/api/auth/me')
    .then((data) => { if (data.user) { renderActor(data.user); showAccount(); } else bootAuthView(); })
    .catch(() => bootAuthView());

  function bootAuthView() {
    // Boundary (no session on boot/refresh): invalidate in-flight material
    // callbacks and clear any stale brand UI so nothing paints into an
    // unauthenticated view.
    clearBrandUI();
    actor = null; brands = []; current = null;
    showView('auth');
    applyI18n();
    switchTab('login');
  }
})();

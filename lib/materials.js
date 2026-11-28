'use strict';
// M-03 materials pipeline — local parsing only, Node built-ins + installed
// CLI tools (pypdf for PDF, unzip + Python stdlib XML for DOCX).
// No external AI/provider is used for parsing in this first batch.
// TXT/MD are decoded verbatim (UTF-8) preserving Chinese + line breaks.
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const PYTHON_BIN = process.env.FIELDNOTE_PYTHON_BIN || '/usr/bin/python3';

// Allowed file types for the FIRST M-03 batch. Everything else (images, audio,
// links) is explicitly PENDING — the upload endpoint must reject them.
const ALLOWED = {
  '.txt': { kind: 'text', label: 'TXT' },
  '.md':  { kind: 'text', label: 'Markdown' }, // Markdown parsed as plain text (MD is a text format)
  '.pdf': { kind: 'pdf',  label: 'PDF' },
  '.docx':{ kind: 'docx', label: 'DOCX' },
};

// Hard size cap (bytes): 20 MB. Kept in one place so both the endpoint and the
// frontend validation can reference the same contract.
const MAX_BYTES = 20 * 1024 * 1024;

// Safe path segment: only letters, digits, '-', '_', '.' — never '..', '/' or
// backslashes. Used for storage sub-directory names (owner/brand/ids are our
// own generated ids, but defence-in-depth).
function safeSegment(name) {
  return typeof name === 'string' && /^[A-Za-z0-9_.-]+$/.test(name) && !name.includes('..') && name.length <= 64;
}

// Return the validated identifier itself (unchanged) when it is a safe,
// non-empty segment, otherwise ''. This separates *validation* (safeSegment,
// boolean) from *the validated string* used in path building. Callers must
// reject invalid ids explicitly rather than falling back to a shared public
// default, so distinct owners/brands never collide on one directory.
function validatedSegment(name) {
  return safeSegment(name) && name.length > 0 ? name : '';
}

function extOf(filename) {
  const lower = (filename || '').toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot <= 0) return '';
  return lower.slice(dot);
}

// Normalise the uploaded original filename: keep only the basename, strip any
// path components so we never persist a path that could escape.
function safeOriginalName(filename) {
  const base = String(filename || '').replace(/\\/g, '/').split('/').pop() || '';
  // Strip control characters.
  return base.replace(/[\x00-\x1f\x7f]/g, '');
}

// ---- real, local parsing ----

// Run a child process and capture stdout/stderr. The child receives NO stdin:
// callers that must pass data write it to a local temp file first and pass the
// path as argv (child_process.execFile ignores an `input` option for stdin, and
// those helpers must also keep a hard timeout so a hung parser cannot block).
async function execCapture(cmd, args, opts) {
  return new Promise((resolve) => {
    execFile(cmd, args, { ...(opts || {}), maxBuffer: MAX_BYTES + 1024 * 1024, timeout: opts && opts.timeout ? opts.timeout : 60000 }, (err, stdout, stderr) => {
      resolve({ err, stdout, stderr });
    });
  });
}

// TXT/MD: byte-for-byte UTF-8 decode (never a lossy re-encode). Chinese and line
// breaks are preserved because we do not transform the bytes at all.
function parseText(bytes) {
  return Buffer.from(bytes).toString('utf8');
}

// PDF: extract with the installed pypdf (Python) so CJK/STSong fonts are decoded
// correctly. Poppler's pdftotext drops the STSong-Light/UniGB-UCS2-H text (missing
// language pack), so we must not rely on it. Pages are joined with '\f' separators
// so buildRefs keeps truthful per-page {page,line} refs that map back to the source.
// The input is written to a local temp file and passed as argv — execFile never
// feeds an `input` option to stdin, so Python reads the file path directly.
async function parsePdf(bytes, tmpDir) {
  const inPath = path.join(tmpDir, 'in.pdf');
  await fsp.writeFile(inPath, Buffer.from(bytes));
  const py = `import sys
try:
    from pypdf import PdfReader
except Exception:
    from PyPDF2 import PdfReader
p = sys.argv[1]
try:
    r = PdfReader(p)
except Exception as e:
    sys.stderr.write('ERR '+str(e)); sys.exit(1)
out = []
try:
    for pg in r.pages:
        out.append(pg.extract_text() or '')
except Exception as e:
    sys.stderr.write('ERR '+str(e)); sys.exit(1)
sys.stdout.write(('\\f' if len(out) > 1 else '').join(out))
`;
  const r = await execCapture(PYTHON_BIN, ['-c', py, inPath], {});
  if (r.err) throw new Error('PDF extraction failed: ' + (r.stderr || '').trim());
  return r.stdout || '';
}

// Parse word/document.xml into an ordered list of ACTUAL <w:p> paragraphs using
// Python stdlib xml.etree. ElementTree expands namespace prefixes: tags are
// "{http://schemas.openxmlformats.org/...}w:p" (and "...}w:t"/"...}w:tab"), so we
// match the LOCAL name after the final '}'. Genuine empty paragraphs (<w:p/> with
// no text runs) are preserved as "". The result is transported as a JSON array
// (never NUL, which cannot appear inside process argv). XML head/tail and
// container-boundary newlines are NEVER counted as paragraphs.
const DOCX_XML_PARSE_PY = `import sys, json
p = sys.argv[1]
try:
    import xml.etree.ElementTree as ET
    root = ET.parse(p)
except Exception as e:
    sys.stderr.write('ERR '+str(e)); sys.exit(1)
def local(tag):
    i = tag.rfind('}')
    return tag[i+1:] if i >= 0 else tag
paras = []
def runs_text(el):
    parts = []
    for n in el.iter():
        if local(n.tag) == 't' and n.text:
            parts.append(n.text)
        elif local(n.tag) == 'tab':
            parts.append(' ')
    return ''.join(parts)
for n in root.iter():
    if local(n.tag) == 'p':
        paras.append(runs_text(n))
sys.stdout.write(json.dumps(paras))
`;

// DOCX: a zip archive; word/document.xml holds the text. We use unzip to extract
// word/document.xml (and a fallback scan via Python stdlib zipfile when unzip is
// unavailable), write it to a local temp file, then parse the actual <w:p>
// paragraph nodes in document order with DOCX_XML_PARSE_PY.
async function parseDocx(bytes, tmpDir) {
  const src = path.join(tmpDir, 'in.docx');
  await fsp.writeFile(src, Buffer.from(bytes));
  // zipinfo sanity: must actually be a zip (docx). unzip -p streams document.xml.
  const r = await execCapture('/usr/bin/unzip', ['-p', src, 'word/document.xml'], {});
  let xml;
  if (r.err || !r.stdout) {
    // Fallback: Python stdlib zipfile (no third-party docx needed).
    const py = `import zipfile,sys,io
p=sys.argv[1]
try:
    z=zipfile.ZipFile(p)
    with z.open('word/document.xml','r') as f:
        sys.stdout.write(f.read())
except Exception as e:
    sys.stderr.write('ERR '+str(e)); sys.exit(1)`;
    const pr = await execCapture(PYTHON_BIN, ['-c', py, src], {});
    if (pr.err) return { text: '', error: 'DOCX is not a valid Word archive: ' + (pr.stderr || '').trim() };
    xml = pr.stdout;
  } else {
    xml = r.stdout;
  }
  const xmlPath = path.join(tmpDir, 'document.xml');
  await fsp.writeFile(xmlPath, Buffer.from(xml || ''));
  // Parse the ACTUAL <w:p> paragraph nodes (document order) via Python stdlib
  // xml.etree. XML head/tail and container-boundary newlines are NEVER counted:
  // only real <w:p> elements become paragraphs, and genuine empty paragraphs
  // (<w:p/> with no text runs) are preserved as "". Result is a JSON array.
  const pr = await execCapture(PYTHON_BIN, ['-c', DOCX_XML_PARSE_PY, xmlPath], {});
  if (pr.err) return { text: '', error: 'DOCX paragraph parse failed: ' + (pr.stderr || '').trim() };
  let paras;
  try {
    paras = JSON.parse(pr.stdout || '[]');
  } catch (e) {
    return { text: '', error: 'DOCX paragraph parse produced invalid output: ' + (pr.stderr || '').trim() };
  }
  if (!Array.isArray(paras)) {
    return { text: '', error: 'DOCX paragraph parse produced non-array output.' };
  }
  // Join the real paragraphs with '\n' and NO leading/trailing newline, so
  // buildRefs split('\n') yields exactly the document's paragraph list.
  return { text: paras.join('\n'), error: null };
}

// Kept as an exported compatibility wrapper: returns the raw XML string.
function docxXmlToText(xml) {
  return String(xml || '');
}

// Build traceable source references (material ID + page/paragraph/line).
// For text/markdown: refs are per-line ranges (every line gets a line number).
// For pdf: pages are split on '\f' (form feed) page breaks — each page into
// lines, refs carry {page,line}.
// For docx: paragraphs, refs carry {paragraph}.
function buildRefs(kind, text) {
  const refs = [];
  if (kind === 'text') {
    const lines = text.split('\n');
    lines.forEach((ln, i) => refs.push({ page: null, paragraph: null, line: i + 1, text: ln }));
  } else if (kind === 'pdf') {
    const pages = text.split('\f'); // form feed = page separator used by pypdf join
    pages.forEach((pg, pi) => {
      const lines = pg.split('\n');
      lines.forEach((ln, li) => refs.push({ page: pi + 1, paragraph: null, line: li + 1, text: ln }));
    });
  } else if (kind === 'docx') {
    const paras = text.split('\n');
    paras.forEach((p, i) => refs.push({ page: null, paragraph: i + 1, line: null, text: p }));
  }
  return refs;
}

// Unified entry: validates extension, parses the real file, returns material
// record fields. Never returns mocked/empty success: an empty extraction or a
// parse failure produces { ok:false, error }. Failures ALSO carry the original
// type/label/size/sha256 so the caller can persist truthful diagnostics without
// pretending success or rewriting evidence.
async function processMaterial({ id, filename, bytes, tmpDir }) {
  const ext = extOf(filename);
  const type = ALLOWED[ext];
  // Metadata about the ORIGINAL upload, returned on success AND failure: the
  // true format (or null for unsupported), byte size and content hash.
  const meta = {
    kind: type ? type.kind : null,
    label: type ? type.label : null,
    size: bytes ? bytes.length : 0,
    sha256: bytes && bytes.length > 0 ? crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex') : null,
  };
  if (!type) {
    return Object.assign({ ok: false, status: 'unsupported', error: `Unsupported file type "${ext || '(none)'}". Supported: .txt, .md, .pdf, .docx.` }, meta);
  }
  if (!bytes || bytes.length === 0) {
    return Object.assign({ ok: false, status: 'empty', error: 'The uploaded file is empty (0 bytes).' }, meta);
  }
  if (bytes.length > MAX_BYTES) {
    return Object.assign({ ok: false, status: 'too_large', error: `File exceeds the ${Math.round(MAX_BYTES / 1024 / 1024)} MB limit.` }, meta);
  }

  try {
    let text = '';
    let parseError = null;
    if (type.kind === 'text') {
      text = parseText(bytes);
    } else if (type.kind === 'pdf') {
      text = await parsePdf(bytes, tmpDir);
    } else if (type.kind === 'docx') {
      const r = await parseDocx(bytes, tmpDir);
      if (r.error) parseError = r.error;
      else text = r.text;
    }
    if (parseError) {
      return Object.assign({ ok: false, status: 'failed', error: parseError }, meta);
    }
    if (!text || text.trim().length === 0) {
      // Empty extraction is NEVER success — surface it as a parse failure the
      // user can retry (scanned images / password-protected PDFs land here).
      return Object.assign({ ok: false, status: 'failed', error: 'No extractable text was found. The file may be a scanned image or password-protected. Please add text in a TXT/MD file instead.' }, meta);
    }
    const refs = buildRefs(type.kind, text);
    return Object.assign({
      ok: true,
      status: 'parsed',
      text,
      refs,
    }, meta);
  } catch (e) {
    return Object.assign({ ok: false, status: 'failed', error: 'Parsing error: ' + (e.message || String(e)) }, meta);
  }
}

// ---- pasted-text entry (M-03 backend increment) ----
// Validate and normalise NAMED pasted text as a NEW parsed material of kind
// 'text'. This reuses the exact same validation/size contract as a TXT upload
// (non-empty, <= MAX_BYTES, UTF-8 verbatim) and the same ref builder, so a
// pasted source is a first-class parsed material in list/get/digests/exports —
// never a separate or privileged path. Returns { ok, status, text, refs, meta }
// exactly shaped like processMaterial's success/failure envelope.
function processPastText({ name, text }) {
  const nameStr = String(name || '').trim();
  const safeName = nameStr ? safeOriginalName(nameStr) : '';
  const label = safeName && safeName.length > 0 ? safeName : 'pasted.txt';
  // UTF-8 verbatim bytes of the pasted string (never lossy re-encoded).
  const bytes = Buffer.from(String(text == null ? '' : text), 'utf8');
  const meta = {
    kind: 'text',
    label: 'TXT',
    size: bytes.length,
    sha256: bytes.length > 0 ? crypto.createHash('sha256').update(bytes).digest('hex') : null,
  };
  if (!text || String(text).trim().length === 0) {
    return Object.assign({ ok: false, status: 'empty', error: 'Pasted text is empty. Please paste some text to add.' }, meta);
  }
  if (bytes.length > MAX_BYTES) {
    return Object.assign({ ok: false, status: 'too_large', error: `Pasted text exceeds the ${Math.round(MAX_BYTES / 1024 / 1024)} MB limit.` }, meta);
  }
  const parsed = parseText(bytes);
  const refs = buildRefs('text', parsed);
  return Object.assign({ ok: true, status: 'parsed', text: parsed, refs }, meta);
}

// Storage helpers (authoritative NEXORA_DATA_DIR, keyed by owner/brand).
function materialsRoot(dataDir) {
  return path.join(dataDir, 'materials');
}
function materialDir(dataDir, ownerId, businessId, materialId) {
  const seg = validatedSegment(materialId);
  return path.join(materialsRoot(dataDir), validatedSegment(ownerId), validatedSegment(businessId), seg);
}

module.exports = {
  ALLOWED,
  MAX_BYTES,
  extOf,
  safeOriginalName,
  safeSegment,
  validatedSegment,
  processMaterial,
  processPastText,
  materialsRoot,
  materialDir,
  docxXmlToText,
};

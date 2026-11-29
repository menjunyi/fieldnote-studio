'use strict';
// Fieldnote Studio local application — Node HTTP server (built-ins only), port 4327.
// All persistence is local JSON. Sessions use random tokens in a store.
// The Reply-to-customer AI feature calls the local Agentaus-only gateway
// server-side (key stays in the environment, never exposed to the frontend).
const http = require('http');
const fs = require('fs');
const path = require('path');

const { Store } = require('../lib/store');
const { hashPassword, verifyPassword } = require('../lib/password');
const { sendJson } = require('../lib/http');
const { createRouter } = require('../routes/router');
const agentaus = require('../lib/agentaus');
const materials = require('../lib/materials');
const materialsStore = require('../lib/materials-store');
const digest = require('../lib/digest');

const PORT = Number(process.env.PORT || 4327);
const DATA_DIR = process.env.FIELDNOTE_DATA_DIR || process.env.NEXORA_DATA_DIR || path.join(__dirname, '..', 'data');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const SITE_DIR = path.join(__dirname, '..', 'site');

// Session cookie name and signer secret.
// Dedicated to this app (NOT the generic "sid") so cookies from another service
// on a different port cannot be reused here, and a fixed opaque secret is used to
// derive session identifiers (never the port number).
const SESSION_COOKIE = 'nexora_agentau_sid';
// Exact Host and Origin allowlists. Local preview values are the default;
// production supplies its HTTPS host and origin through the environment.
const csvSetting = (key, fallback) => (process.env[key] || fallback).split(',').map((value) => value.trim()).filter(Boolean);
const ALLOWED_HOSTS = new Set(csvSetting('FIELDNOTE_ALLOWED_HOSTS', '127.0.0.1:4327,localhost:4327'));
const ALLOWED_ORIGINS = new Set(csvSetting('FIELDNOTE_ALLOWED_ORIGINS', Array.from(ALLOWED_HOSTS, (host) => 'http://' + host).join(',')));
const SECURE_COOKIES = process.env.FIELDNOTE_SECURE_COOKIES === '1';
const COOKIE_ATTRIBUTE = SECURE_COOKIES ? '; Secure' : '';

// In-memory session token cache (tokens also persisted in store; this map keeps
// lookups cheap and is rebuilt on restart from the store).
function createApp(opts) {
  const store = new Store(DATA_DIR);
  const router = createRouter({ store, hashPassword, verifyPassword, emailProvider: { available: false, reason: 'No email provider configured in this isolated build.' }, agentaus, materials, materialsStore, digest, dataDir: DATA_DIR });
  const sessionCache = new Map(); // token -> userId

  // Load persisted sessions into cache on start.
  for (const [tok, s] of Object.entries(store.data.sessions || {})) {
    sessionCache.set(tok, s.userId);
  }
  function getSessionUser(req) {
    const cookie = req.headers.cookie || '';
    // Read our dedicated cookie only (prefixed regex so we never match a
    // substring such as nexora_agentau_sid from another value).
    const m = cookie.match(new RegExp('(?:^|;\\s*)' + SESSION_COOKIE + '=([^;]+)'));
    if (!m) return null;
    // Malformed percent-encoded tokens (e.g. a stray '%' not followed by two
    // hex digits) would throw URIError out of decodeURIComponent and crash the
    // async callback. Treat any decode failure as "no valid session" — the
    // request proceeds unauthenticated and routes answer 401, never a crash.
    let token;
    try {
      token = decodeURIComponent(m[1]);
    } catch (e) {
      return null;
    }
    // The persisted store is authoritative: the cache may still hold a token
    // after logout deletes the session (would otherwise bypass revocation).
    const rec = (store.data.sessions || {})[token];
    if (!rec) {
      sessionCache.delete(token);
      return null;
    }
    sessionCache.set(token, rec.userId);
    const user = store.getUserById(rec.userId);
    return user ? { token, user } : null;
  }

  function setSession(res, token) {
    const value = `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${COOKIE_ATTRIBUTE}`;
    res.setHeader('Set-Cookie', value);
  }

  function clearSession(res) {
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${COOKIE_ATTRIBUTE}`);
  }

  // Content-Security-Policy: frontend is fully self-contained (all assets local,
  // fetches only our own API). No external CDNs, production URLs, or model SDKs.
  const SECURITY_HEADERS = {
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  };

  const server = http.createServer((req, res) => {
    try {
      // Apply hardening headers to every response (API and static alike).
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
      const url = new URL(req.url, 'http://127.0.0.1');

      // ---- Request boundary (Host / Origin enforcement) ----
      // Fixed mirror Host values only; there is no CORS layer here, so a request
      // whose Origin differs from its own Host (cross-pair, proxy headers, or a
      // production preflight) is rejected outright at the boundary. The browser
      // sends Origin as a full scheme+authority (http://127.0.0.1:4327). For an
      // allowed request Host we require the RAW Origin to EXACTLY equal
      // "http://" + that same Host — an independent has() check, a parse/rebuild,
      // or a differing scheme/port/path would admit a cross-pair, so those all
      // fail closed.
      const host = req.headers.host || '';
      const rawOrigin = req.headers.origin || '';
      const hostAllowed = ALLOWED_HOSTS.has(host);
      // For an allowed Host, the Origin must be raw http:// + the SAME allowed
      // Host value. Any other Origin (bare host, different scheme, path, or the
      // localhost/127 cross-pair) is rejected.
      const pairAllowed = hostAllowed && ALLOWED_ORIGINS.has(rawOrigin) && (() => {
        try { return new URL(rawOrigin).host === host; } catch (e) { return false; }
      })();
      const boundaryOk = (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS')
        ? hostAllowed
        : pairAllowed;
      if (!boundaryOk) {
        // Reject immediately and do not touch the router.
        sendJson(res, 403, { error: 'forbidden', message: 'Request origin is not allowed.' });
        return;
      }

      // ---- Bounded body accumulation ----
      // Cap buffered request bytes (same contract as MAX_BYTES used for source
      // uploads). The cap is checked on every chunk so we never buffer an
      // unbounded body; we also do not parse JSON that could not be complete.
      // uploads). The cap is a bounded TOTAL JSON ceiling with headroom for the
      // base64 4/3 expansion plus JSON framing of a maximal 20 MiB source file.
      // The 20 MiB source limit is separately enforced in the router, so a 20 MiB
      // raw file (≈26.7 MiB base64 + JSON) must pass the boundary and reach it.
      const MAX_REQ_BYTES = 32 * 1024 * 1024;
      const body = [];
      let bodyBytes = 0;
      let tooLarge = false;
      req.on('data', (c) => {
        if (tooLarge) return;
        bodyBytes += c.length;
        if (bodyBytes > MAX_REQ_BYTES) { tooLarge = true; body.length = 0; return; }
        body.push(c);
      });
      req.on('end', async () => {
        if (tooLarge) {
          sendJson(res, 413, { error: 'too_large', message: 'Request body exceeds the allowed size limit.' });
          return;
        }
        const text = Buffer.concat(body).toString('utf8');
        let json = {};
        let parsedOk = false;
        // MUTATING endpoints require application/json. Charset suffix and
        // absent body (GET/DELETE carry no content-type requirement) are fine;
        // a POST with a non-JSON content type is rejected before routing.
        const ct = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
          if (ct !== 'application/json') {
            sendJson(res, 415, { error: 'unsupported_media_type', message: 'Content-Type must be application/json.' });
            return;
          }
          try { json = text ? JSON.parse(text) : {}; parsedOk = true; } catch (e) { parsedOk = false; }
        } else {
          parsedOk = true;
        }
        req.parsed = json;
        req.parsedOk = parsedOk;
        req.sessionUser = getSessionUser(req);
        req.urlObj = url;

        const staticMatch = url.pathname.startsWith('/public/') || url.pathname === '/' || url.pathname === '/demo' || url.pathname.startsWith('/demo/');
        if (url.pathname === '/health') {
          sendJson(res, 200, { status: 'ok', service: 'fieldnote-studio', port: PORT });
          return;
        }
        if (url.pathname === '/favicon.ico') {
          res.writeHead(204); res.end(); return;
        }
        if (url.pathname === '/demo') {
          res.writeHead(308, { Location: '/demo/' }); res.end(); return;
        }
        if (staticMatch) {
          if (url.pathname.startsWith('/demo/')) serveStatic(res, url.pathname, SITE_DIR, '/demo/');
          else serveStatic(res, url.pathname);
          return;
        }

        if (url.pathname === '/api/auth/logout') {
          // Logout rides on the cookie and needs no JSON body; allow it even
          // though it is a POST, since the browser sends it without a body.
        } else if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
          if (!parsedOk && text.length > 0) {
            sendJson(res, 400, { error: 'invalid_json', message: 'Request body must be valid JSON.' });
            return;
          }
        }

        let handled = false;
        try {
          handled = await router.handle(req, res, {
            setSession, clearSession, getSessionUser: () => req.sessionUser,
          });
        } catch (e) {
          // A route may throw AFTER already writing a response (e.g. a rejected
          // downstream call). Trying to write a 500 then would crash the process
          // with ERR_HTTP_HEADERS_SENT — the whole server dies on one bad request.
          // Guard: only write the 500 if nothing has been sent yet.
          if (!res.writableEnded && !res.headersSent) {
            sendJson(res, 500, { error: 'internal_error', message: 'Unexpected server error' });
          } else {
            try { res.end(); } catch (e2) { /* already closed */ }
          }
          return;
        }
        if (handled) return;
        // Defensive guard: if the handler already wrote a response but returned a
        // falsy value, do NOT write a second response (that would crash the process
        // with ERR_HTTP_HEADERS_SENT). Only emit 404 when nothing has been written.
        if (res.writableEnded || res.headersSent) return;
        sendJson(res, 404, { error: 'not_found' });
      });
    } catch (e) {
      sendJson(res, 500, { error: 'internal_error', message: 'Bad request' });
    }
  });

  // Production default (unchanged): listen on the host loopback interface (4327).
  // A test may pass { noListen: true } to defer listening and instead attach the
  // server to a temporary Unix-domain socket (server.listen(socket)) so it can
  // exercise the full HTTP path over a real connection on this VM. When no
  // explicit opts object is supplied (normal startup) the default is unchanged.
  if (!(opts && opts.noListen)) {
    server.listen(PORT, '127.0.0.1', () => {
    console.log(`Fieldnote Studio listening on http://127.0.0.1:${PORT}`);
    });
  }

  return { server, store, port: PORT };
}

function serveStatic(res, pathname, rootDir = PUBLIC_DIR, prefix = '/public/') {
  const rel = pathname === '/' || pathname === prefix
    ? 'index.html'
    : pathname.startsWith(prefix) ? pathname.slice(prefix.length) : pathname.replace(/^\/public\//, '');
  const safe = path.normalize(rel).replace(/^(\.\.(\/|\\))+/, '');
  const file = path.join(rootDir, safe);
  if (!file.startsWith(rootDir)) { sendJson(res, 403, { error: 'forbidden' }); return; }
  fs.readFile(file, (err, data) => {
    if (err) { sendJson(res, 404, { error: 'not_found' }); return; }
    const ext = path.extname(file).toLowerCase();
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' };
    // Round 10: no-store so normal and hard refreshes load the SAME current
    // build (prevents stale HTML/JS/CSS from masking a fix during acceptance).
    res.writeHead(200, {
      'Content-Type': types[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store',
      'Pragma': 'no-cache',
    });
    res.end(data);
  });
}

module.exports = { createApp };

if (require.main === module) {
  createApp();
}

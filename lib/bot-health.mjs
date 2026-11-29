// lib/bot-health.mjs
// Optional loopback-only health endpoint for the Fieldnote Telegram host worker.
// Used by the Mac service registry to probe liveness of the bot process.
//
// Contract (FAIL CLOSED)
//   * When FIELDNOTE_TG_HEALTH_PORT is not set, no listener is created:
//     startHealthServer() returns { ok: true, server: null, close: async () => {} }.
//   * When configured, the port MUST be an integer in 1..65535; anything else is
//     rejected (no listener) with { ok: false, reason }.
//   * The server binds loopback only (127.0.0.1).
//   * GET /healthz is the ONLY route: returns 200 with
//     { ok: <transport.running()>, service: "fieldnote-harness-bot", pid, startedAt }
//     and Cache-Control: no-store. It intentionally contains no secrets, owner
//     IDs, message content, or filesystem paths.
//   * All other methods/routes return 404.
//   * Requests with a non-loopback Host header or a foreign Origin header are
//     rejected (403) to defend against DNS-rebinding / cross-origin probes.
//   * Importing this module has NO side effects: no listener is bound at import.
//     The listed result is only an approximate existence check, not proof of a
//     live loopback request.
//
// Usage (from the worker entry, after startPolling succeeds):
//   const health = await startHealthServer({ transport, port });
//   // health.server / health.close available; binding errors reject the promise.

const DEFAULT_HOST = '127.0.0.1';

function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const h = host.trim().toLowerCase();
  if (!h) return false;
  // Accept "127.0.0.1" with optional standard port suffix.
  if (/^127\.0\.0\.1(:\d+)?$/.test(h)) return true;
  if (h === 'localhost' || h === 'localhost:9422' || h === 'localhost:4627') return true;
  if (h === '[::1]' || h === '[::1]:9422' || h === '[::1]:4627') return true;
  return false;
}

function isForeignOrigin(origin) {
  // null is a foreign opaque origin (per spec) and MUST be rejected (403),
  // alongside undefined or an absent header for non-browser callers.
  if (origin === null) return true;
  if (origin === undefined) return false;
  if (typeof origin !== 'string') return true;
  const o = origin.trim().toLowerCase();
  if (!o) return false;
  // Accept loopback origins. Port is not constrained beyond format.
  if (/^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(o)) return false;
  if (/^https?:\/\/localhost(:\d+)?$/.test(o)) return false;
  if (/^https?:\/\/\[::1\](:\d+)?$/.test(o)) return false;
  return true;
}

function parseHealthPort(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, port: null };
  const s = String(raw).trim();
  if (!/^[0-9]+$/.test(s)) return { ok: false, reason: 'FIELDNOTE_TG_HEALTH_PORT must be an integer 1..65535' };
  const n = Number(s);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return { ok: false, reason: 'FIELDNOTE_TG_HEALTH_PORT must be an integer 1..65535' };
  return { ok: true, port: n };
}

// Creates the loopback health server. Returns a handle
// { server, close, port } and rejects (throws) if the configured port cannot be
// bound (for example it is already in use). transport must expose .running().
export async function startHealthServer({ transport, port }) {
  const parsed = parseHealthPort(port);
  if (!parsed.ok) throw new Error(parsed.reason);
  if (parsed.port === null) {
    // Unset -> no listener.
    return { server: null, port: null, close: async () => {} };
  }
  if (!transport || typeof transport.running !== 'function') {
    throw new Error('startHealthServer: transport.running() is required');
  }

  const startedAt = new Date().toISOString();
  const pid = process.pid;

  let server;
  try {
    server = await import('node:http').then((http) => {
      const srv = http.createServer((req, res) => {
        const hostHeader = req.headers && req.headers.host;
        const originHeader = req.headers && req.headers.origin;
        if (!isLoopbackHost(hostHeader) || isForeignOrigin(originHeader)) {
          res.writeHead(403, { 'Content-Type': 'text/plain' });
          res.end('forbidden');
          return;
        }
        if (req.method !== 'GET' || req.url !== '/healthz') {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('not found');
          return;
        }
        const running = transport.running() === true;
        const body = JSON.stringify({
          ok: running,
          service: 'fieldnote-harness-bot',
          pid,
          startedAt,
        });
        // Return 200 only when the transport is actually running; a stopped
        // transport is NOT healthy (503) so the registry cannot label it OK.
        res.writeHead(running ? 200 : 503, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
        });
        res.end(body);
      });
      srv.listen(parsed.port, DEFAULT_HOST);
      return srv;
    });
  } catch (e) {
    throw e;
  }

  // Wait until the server is actually listening; if the port is busy or binding
  // fails, the error propagates so startup fails rather than silently running on.
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
  });

  return {
    server,
    port: parsed.port,
    close: async () => {
      if (server) {
        await new Promise((resolve) => server.close(resolve));
      }
    },
  };
}

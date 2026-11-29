'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { test, after } = require('node:test');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fieldnote-production-boundary-'));
const socketPath = path.join(root, 'http.sock');
const host = 'fieldnote.proairesis.digital';
const origin = `https://${host}`;
process.env.FIELDNOTE_DATA_DIR = path.join(root, 'data');
process.env.FIELDNOTE_ALLOWED_HOSTS = host;
process.env.FIELDNOTE_ALLOWED_ORIGINS = origin;
process.env.FIELDNOTE_SECURE_COOKIES = '1';
delete process.env.NEXORA_DATA_DIR;
delete process.env.AGENTAUS_BASE_URL;
delete process.env.AGENTAUS_API_KEY;

const { createApp } = require('../app/server');
const app = createApp({ noListen: true });
app.server.listen(socketPath);

function request(method, pathname, { requestHost = host, requestOrigin, body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { Host: requestHost, ...headers };
    if (requestOrigin) requestHeaders.Origin = requestOrigin;
    if (body !== undefined) {
      requestHeaders['Content-Type'] = 'application/json';
      requestHeaders['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request({ socketPath, path: pathname, method, headers: requestHeaders }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

after(async () => {
  await new Promise((resolve) => app.server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

test('production host serves the application and use-case walkthrough', async () => {
  const home = await request('GET', '/');
  assert.equal(home.status, 200);
  assert.match(home.body, /<title>Fieldnote Studio<\/title>/);
  assert.match(home.body, /id="login-form"/);

  const demo = await request('GET', '/demo/');
  assert.equal(demo.status, 200);
  assert.match(demo.body, /id="video"/);
  assert.match(demo.body, /<a href="\.\/d\.html">Minghan Li<\/a>/);

  const member = await request('GET', '/demo/d.html');
  assert.equal(member.status, 200);
  assert.match(member.body, /<h1>Minghan Li<\/h1>/);
});

test('production mutations require the exact HTTPS origin and set Secure cookies', async () => {
  const body = JSON.stringify({ email: 'sample@example.test', password: 'sample-password-123' });
  const missingOrigin = await request('POST', '/api/auth/register', { body });
  assert.equal(missingOrigin.status, 403);

  const wrongOrigin = await request('POST', '/api/auth/register', {
    body,
    requestOrigin: 'https://other.proairesis.digital',
  });
  assert.equal(wrongOrigin.status, 403);

  const register = await request('POST', '/api/auth/register', { body, requestOrigin: origin });
  assert.equal(register.status, 201, register.body);
  const cookies = Array.isArray(register.headers['set-cookie'])
    ? register.headers['set-cookie']
    : [register.headers['set-cookie']];
  assert.ok(cookies.some((cookie) => cookie && cookie.includes('HttpOnly') && cookie.includes('Secure')));
});

test('production rejects unknown hosts and non-HTTPS origins', async () => {
  const unknownHost = await request('GET', '/health', { requestHost: 'attacker.example' });
  assert.equal(unknownHost.status, 403);

  const httpOrigin = await request('POST', '/api/auth/register', {
    body: JSON.stringify({ email: 'other@example.test', password: 'sample-password-123' }),
    requestOrigin: `http://${host}`,
  });
  assert.equal(httpOrigin.status, 403);
});

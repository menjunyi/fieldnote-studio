'use strict';
// Shared HTTP response helpers (isolated from route/app modules to avoid circular deps).

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
  return true; // signal the request was fully handled
}

module.exports = { sendJson };

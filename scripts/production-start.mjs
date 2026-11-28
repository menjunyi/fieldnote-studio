import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const GATEWAY_URL = 'http://127.0.0.1:8821/api/gateway';

export function configureGateway() {
  delete process.env.AGENTAUS_API_KEY;
  const tokenPath = process.env.FIELDNOTE_GATEWAY_TOKEN_FILE;
  if (!tokenPath || process.env.AGENTAUS_BASE_URL !== GATEWAY_URL) return false;

  let descriptor;
  try {
    descriptor = fs.openSync(tokenPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const info = fs.fstatSync(descriptor);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0 || info.size > 1024) {
      return false;
    }
    const token = fs.readFileSync(descriptor, 'utf8').trim();
    if (!/^[a-f0-9]{64}$/.test(token)) return false;
    process.env.AGENTAUS_API_KEY = token;
    return true;
  } catch {
    return false;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

if (process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === import.meta.url) {
  if (!configureGateway()) {
    console.error('Fieldnote AI gateway unavailable: the private project token could not be loaded.');
  }
  const { createApp } = await import('../app/server.js');
  createApp();
}

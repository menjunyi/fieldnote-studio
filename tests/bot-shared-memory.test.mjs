import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { addProjectFact, readProjectFacts, updateProjectFact, removeProjectFact, searchProjectFacts } from '../lib/bot-shared-memory.js';

async function runtimeDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fieldnote-project-memory-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('shared project facts survive reload and retain source metadata', async (t) => {
  const runtimeData = await runtimeDir(t);
  const added = await addProjectFact(runtimeData, 'FieldnoteOwner', 'The site stores confirmed business facts before drafting replies.', {
    source: 'owner-confirmed', sourceMessageId: 'update-101', now: '2026-11-29T10:00:00.000Z',
  });
  assert.equal(added.ok, true);
  const loaded = await readProjectFacts(runtimeData);
  assert.equal(loaded.ok, true);
  assert.deepEqual(loaded.entries, [{
    id: added.entry.id,
    text: 'The site stores confirmed business facts before drafting replies.',
    source: 'owner-confirmed',
    sourceMessageId: 'update-101',
    createdAt: '2026-11-29T10:00:00.000Z',
    updatedAt: '2026-11-29T10:00:00.000Z',
  }]);
});

test('replayed owner updates do not duplicate a shared project fact', async (t) => {
  const runtimeData = await runtimeDir(t);
  const first = await addProjectFact(runtimeData, 'Owner_7', 'Use the confirmed facts for support replies.', {
    source: 'telegram-owner', sourceMessageId: 'update-44',
  });
  const replay = await addProjectFact(runtimeData, 'Owner_7', 'Use the confirmed facts for support replies.', {
    source: 'telegram-owner', sourceMessageId: 'update-44',
  });
  assert.equal(first.ok, true);
  assert.equal(replay.ok, true);
  assert.equal(replay.duplicate, true);
  assert.equal((await readProjectFacts(runtimeData)).entries.length, 1);
});

test('project fact edits, removes, and literal retrieval affect only the selected entry', async (t) => {
  const runtimeData = await runtimeDir(t);
  const keep = await addProjectFact(runtimeData, 'Owner_7', 'The help page explains booking limits.', { source: 'owner-confirmed' });
  const drop = await addProjectFact(runtimeData, 'Owner_7', 'The test color is blue.', { source: 'owner-confirmed' });
  const edited = await updateProjectFact(runtimeData, 'Owner_7', keep.entry.id, 'The help page explains booking limits and lead times.', { source: 'owner-confirmed' });
  assert.equal(edited.ok, true);
  const found = await searchProjectFacts(runtimeData, 'booking limits');
  assert.deepEqual(found.entries.map((entry) => entry.id), [keep.entry.id]);
  const removed = await removeProjectFact(runtimeData, 'Owner_7', drop.entry.id);
  assert.equal(removed.ok, true);
  const remaining = await readProjectFacts(runtimeData);
  assert.deepEqual(remaining.entries.map((entry) => entry.id), [keep.entry.id]);
  assert.equal(remaining.entries[0].text, 'The help page explains booking limits and lead times.');
});

test('shared project memory files are restricted to the runtime owner', async (t) => {
  const runtimeData = await runtimeDir(t);
  await addProjectFact(runtimeData, 'Owner_7', 'A short verified fact.', { source: 'owner-confirmed' });
  const dir = path.join(runtimeData, 'host-worker');
  const file = path.join(dir, 'shared-project-memory.json');
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
});

test('corrupt shared memory fails closed and leaves the source file untouched', async (t) => {
  const runtimeData = await runtimeDir(t);
  const dir = path.join(runtimeData, 'host-worker');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'shared-project-memory.json');
  await fs.writeFile(file, '{broken');
  const result = await readProjectFacts(runtimeData);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'memory_unreadable');
  assert.equal(await fs.readFile(file, 'utf8'), '{broken');
});

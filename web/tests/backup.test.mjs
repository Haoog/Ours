import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBackup, editorMediaAccept, readBackup, selectedMediaType } from '../backup.js';
import { createSyncEngine } from '../sync-engine.js';

const extensions = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
  avif: 'image/avif', heic: 'image/heic', heif: 'image/heif', bmp: 'image/bmp',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', '3gp': 'video/3gpp', m4v: 'video/x-m4v',
};

test('editor picker and MIME validation share the backup allowlist', () => {
  assert.deepEqual(editorMediaAccept.split(',').sort(), Object.keys(extensions).map(ext => `.${ext}`).sort());
  for (const [ext, type] of Object.entries(extensions)) {
    assert.equal(selectedMediaType(new File(['sample'], `test.${ext.toUpperCase()}`)), type);
    assert.equal(selectedMediaType(new File(['sample'], `test.${ext}`, { type })), type);
  }
  assert.equal(selectedMediaType(new File(['sample'], 'old.bmp', { type: 'image/x-ms-bmp' })), 'image/bmp');
  for (const [name, type] of [
    ['test.png', 'image/svg+xml'], ['test.svg', 'image/png'], ['test.svgz', ''],
    ['test.ico', 'image/vnd.microsoft.icon'], ['test.tiff', 'image/tiff'], ['test.mkv', 'video/x-matroska'],
    ['test.ogv', 'video/ogg'], ['test.mpg', 'video/mpeg'], ['test.3g2', 'video/3gpp2'],
  ]) assert.equal(selectedMediaType(new File(['sample'], name, { type })), '', name);
});

function device(options, deviceId, memories = []) {
  let state = { revision: 'initial', memories, baseline: null, pending: null };
  const engine = createSyncEngine({
    ...options, deviceId, spaceId: 'test-space', allowLocalhost: true,
    readLocal: async () => state,
    compareAndSwap: async ({ expectedRevision, nextRevision, ...next }) => {
      if (state.revision !== expectedRevision) return null;
      state = { revision: nextRevision, ...next };
      return nextRevision;
    },
    withLock: callback => callback(),
  });
  return { sync: engine.sync, memories: () => state.memories };
}

test('every editor MIME round-trips through backup and sync with identical bytes', async t => {
  const registered = Object.entries(extensions).map(([ext, type]) => [ext, type, type]);
  registered.push(['bmp', 'image/x-ms-bmp', 'image/bmp']); // A record saved by the previous editor.
  const memories = registered.map(([ext, storedType], index) => ({
    id: `sample-${index}`, date: '2026-12-11', text: '', createdAt: 1, updatedAt: 1,
    media: [{ id: 'media', name: `test.${ext}`, type: storedType, blob: new Blob([`sample-${index}`], { type: storedType }) }],
  }));
  async function assertMedia(records) {
    assert.equal(records.length, memories.length);
    for (const [index, [, , canonicalType]] of registered.entries()) {
      const [item] = records.find(record => record.id === `sample-${index}`).media;
      assert.equal(item.type, canonicalType);
      assert.equal(item.blob.type, canonicalType);
      assert.equal(await item.blob.text(), `sample-${index}`);
    }
  }
  await assertMedia(await readBackup(await createBackup(memories)));

  const directory = await mkdtemp(join(tmpdir(), 'ours-media-contract-'));
  let child;
  t.after(async () => {
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  });
  await Promise.all(['server.js', 'package.json'].map(name =>
    copyFile(new URL(`../../ours-sync/${name}`, import.meta.url), join(directory, name))));
  const token = randomBytes(32).toString('base64url');
  child = spawn(process.execPath, [join(directory, 'server.js')], {
    cwd: directory, env: { OURS_SYNC_PORT: '0', OURS_SYNC_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Test sync server did not start')), 10000);
    let output = '';
    child.stdout.on('data', chunk => {
      output += chunk;
      const match = /listening on 127\.0\.0\.1:(\d+)/.exec(output);
      if (match) { clearTimeout(timeout); resolve(match[1]); }
    });
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('exit', () => { clearTimeout(timeout); reject(new Error('Test sync server exited')); });
  });
  const options = { baseUrl: `http://127.0.0.1:${port}`, token };
  const sender = device(options, 'sender', memories);
  const receiver = device(options, 'receiver');
  assert.equal((await sender.sync()).status, 'synced');
  assert.equal((await receiver.sync()).status, 'synced');
  await assertMedia(receiver.memories());
});

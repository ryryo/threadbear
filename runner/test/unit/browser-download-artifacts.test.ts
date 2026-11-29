import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/fakes.ts';
import {
  MAX_BROWSER_DOWNLOAD_BYTES,
  readBrowserDownloadArtifact,
  saveBrowserDownloadArtifact,
  type BrowserDownloadScope,
} from '../../src/browser-download-artifacts.ts';

const threadId = 't-1';
const tabId = 'tab-abc123-1';
const bytes = Buffer.from('threadbear-owned-download\n');
const data = bytes.toString('base64');

function storeFor(home: string) {
  return { mediaDir: (id: string) => path.join(home, 'threads', id, 'media') };
}

function scope(overrides: Partial<BrowserDownloadScope> = {}): BrowserDownloadScope {
  return {
    threadId,
    requestId: 'req-1',
    tabId,
    deadline: Date.now() + 60_000,
    isCurrent: () => true,
    ...overrides,
  };
}

function reservation(log: { reserved?: number; adjusted: number[] } = { adjusted: [] }) {
  return (size: number) => {
    log.reserved = size;
    return (actual: number) => log.adjusted.push(actual);
  };
}

test('a bounded download is saved once under the conversation root and comes back opaque', () => {
  const home = tmpDir('tb-browser-download-');
  const log: { reserved?: number; adjusted: number[] } = { adjusted: [] };
  const result = saveBrowserDownloadArtifact({
    store: storeFor(home), scope: scope(), data, mediaType: 'application/octet-stream',
    bytes: bytes.length, reserve: reservation(log),
  });
  assert.equal(result.status, 'saved');
  if (result.status !== 'saved') return;
  const root = path.join(home, 'threads', threadId, 'media');
  const internal = result.artifact.runnerFileRef();
  assert.equal(result.artifact.threadId, threadId);
  assert.equal(result.artifact.mediaType, 'application/octet-stream');
  assert.equal(result.artifact.bytes, bytes.length);
  assert.equal(result.artifact.name, 'browser-download.bin');
  assert.match(result.artifact.id, /^browser-download-[0-9a-f]{10}$/);
  assert.equal(path.dirname(internal.path), root);
  assert.ok(fs.readFileSync(internal.path).equals(bytes));
  assert.equal(log.reserved, bytes.length);
  assert.deepEqual(log.adjusted, [bytes.length]);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(root).mode & 0o077, 0);
    assert.equal(fs.statSync(internal.path).mode & 0o077, 0);
  }
  const wire = JSON.stringify(result.artifact);
  assert.ok(!wire.includes(home));
  assert.ok(!wire.includes(root));
  assert.ok(!wire.includes('path'));
  assert.ok(!wire.includes('data'));

  const read = readBrowserDownloadArtifact({ store: storeFor(home), threadId, id: result.artifact.id });
  assert.equal(read.status, 'done');
  if (read.status !== 'done') return;
  assert.deepEqual(read.artifact, {
    id: result.artifact.id,
    mediaType: 'application/octet-stream',
    bytes: bytes.length,
    name: 'browser-download.bin',
  });
  assert.equal(readBrowserDownloadArtifact({
    store: storeFor(home), threadId: 't-2', id: result.artifact.id,
  }).status, 'not_executed');
  assert.equal(readBrowserDownloadArtifact({
    store: storeFor(home), threadId, id: `../${result.artifact.id}`,
  }).status, 'not_executed');
});

test('the same download replayed in one conversation reuses the file without another reservation', () => {
  const home = tmpDir('tb-browser-download-');
  const first = saveBrowserDownloadArtifact({
    store: storeFor(home), scope: scope(), data, mediaType: 'application/octet-stream',
    bytes: bytes.length, reserve: reservation(),
  });
  assert.equal(first.status, 'saved');
  if (first.status !== 'saved') return;
  let reservedAgain = false;
  const second = saveBrowserDownloadArtifact({
    store: storeFor(home), scope: scope(), data, mediaType: 'application/octet-stream',
    bytes: bytes.length, reserve: () => { reservedAgain = true; return () => {}; },
  });
  assert.equal(second.status, 'saved');
  if (second.status !== 'saved') return;
  assert.equal(second.artifact.id, first.artifact.id);
  assert.equal(second.artifact.runnerFileRef().path, first.artifact.runnerFileRef().path);
  assert.equal(reservedAgain, false);
});

test('wrong scope, cancellation, expiry, media type, size and bytes write nothing', () => {
  const home = tmpDir('tb-browser-download-');
  const cases: Array<{ data: string; mediaType: string; bytes: number; scope: BrowserDownloadScope }> = [
    { data, mediaType: 'application/octet-stream', bytes: bytes.length, scope: scope({ isCurrent: () => false }) },
    { data, mediaType: 'application/octet-stream', bytes: bytes.length, scope: scope({ signal: AbortSignal.abort() }) },
    { data, mediaType: 'application/octet-stream', bytes: bytes.length, scope: scope({ deadline: Date.now() - 1 }) },
    { data, mediaType: 'application/octet-stream', bytes: bytes.length, scope: scope({ threadId: '../other' }) },
    { data, mediaType: 'text/html', bytes: bytes.length, scope: scope() },
    { data, mediaType: 'application/octet-stream', bytes: bytes.length + 1, scope: scope() },
    { data: '!!!!', mediaType: 'application/octet-stream', bytes: 3, scope: scope() },
  ];
  for (const candidate of cases) {
    let reserved = false;
    const result = saveBrowserDownloadArtifact({
      store: storeFor(home), scope: candidate.scope, data: candidate.data,
      mediaType: candidate.mediaType, bytes: candidate.bytes,
      reserve: () => { reserved = true; return () => {}; },
    });
    assert.equal(result.status, 'not_executed', JSON.stringify(candidate).slice(0, 120));
    assert.equal(reserved, false);
    assert.equal(fs.existsSync(path.join(home, 'threads')), false);
  }
  const tooBig = Buffer.alloc(MAX_BROWSER_DOWNLOAD_BYTES + 1, 1).toString('base64');
  assert.equal(saveBrowserDownloadArtifact({
    store: storeFor(home), scope: scope(), data: tooBig,
    mediaType: 'application/octet-stream', bytes: MAX_BROWSER_DOWNLOAD_BYTES + 1,
    reserve: reservation(),
  }).status, 'not_executed');
});

test('a cancellation while reserving releases the reservation and leaves no file', () => {
  const home = tmpDir('tb-browser-download-');
  let current = true;
  const log = { adjusted: [] as number[] };
  const result = saveBrowserDownloadArtifact({
    store: storeFor(home), scope: scope({ isCurrent: () => current }), data,
    mediaType: 'application/octet-stream', bytes: bytes.length,
    reserve: (size) => {
      log.adjusted.push(-size);
      current = false;
      return (actual) => log.adjusted.push(actual);
    },
  });
  assert.equal(result.status, 'not_executed');
  assert.deepEqual(log.adjusted, [-bytes.length, 0]);
  const root = path.join(home, 'threads', threadId, 'media');
  assert.deepEqual(fs.existsSync(root) ? fs.readdirSync(root) : [], []);
});

// The Runner-side private image artifact seam: only a bounded PNG/JPEG from
// the exact authenticated Browser capture, written through the existing media
// helper into one conversation's media root, with an opaque result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/fakes.ts';
import { ImportQuota } from '../../src/media-quota.ts';
import { makePng } from '../helpers/png.ts';
import {
  MAX_BROWSER_IMAGE_BASE64,
  readBrowserImageArtifact,
  saveBrowserImageArtifact,
  type BrowserCapturedImage,
  type BrowserImageReservation,
  type BrowserImageScope,
} from '../../src/browser-image-artifacts.ts';

const threadId = 't-1';
const tabId = 'tab-abc123-1';

function storeFor(home: string) {
  return { mediaDir: (id: string) => path.join(home, 'threads', id, 'media') };
}

function scope(overrides: Partial<BrowserImageScope> = {}): BrowserImageScope {
  return {
    threadId,
    requestId: 'req-1',
    tabId,
    deadline: Date.now() + 60_000,
    isCurrent: () => true,
    ...overrides,
  };
}

function pngImage(width = 4, height = 3): BrowserCapturedImage {
  return {
    data: makePng(width, height).toString('base64'),
    mimeType: 'image/png',
    width,
    height,
  };
}

// A header-only JPEG is enough for the existing header sniffer and this
// seam's signature/ending checks; it must not be called a decodable photo.
function makeJpeg(width: number, height: number): Buffer {
  const app0 = Buffer.from([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ]);
  const sof = Buffer.alloc(19);
  sof[0] = 0xff;
  sof[1] = 0xc0;
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(height, 5);
  sof.writeUInt16BE(width, 7);
  sof[9] = 3;
  sof.set([1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1], 10);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof, Buffer.from([0xff, 0xd9])]);
}

function jpegImage(width = 7, height = 5): BrowserCapturedImage {
  return {
    data: makeJpeg(width, height).toString('base64'),
    mimeType: 'image/jpeg',
    width,
    height,
  };
}

function reservation(log: { reserved?: number; adjusted: number[] }): BrowserImageReservation {
  return (bytes) => {
    log.reserved = bytes;
    return (actualBytes) => log.adjusted.push(actualBytes);
  };
}

test('a bounded PNG is saved once under the conversation media root and comes back opaque', () => {
  const home = tmpDir('tb-browser-image-');
  const image = pngImage();
  const log: { reserved?: number; adjusted: number[] } = { adjusted: [] };
  const result = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope(),
    image,
    reserve: reservation(log),
  });
  assert.equal(result.status, 'saved');
  if (result.status !== 'saved') return;
  const root = path.join(home, 'threads', threadId, 'media');
  const internal = result.artifact.runnerImageRef();
  assert.equal(result.artifact.threadId, threadId);
  assert.equal(result.artifact.mediaType, 'image/png');
  assert.equal(result.artifact.width, 4);
  assert.equal(result.artifact.height, 3);
  assert.equal(result.artifact.bytes, makePng(4, 3).length);
  assert.match(result.artifact.id, /^browser-[0-9a-f]{10}$/);
  assert.equal(path.dirname(internal.path), root);
  assert.ok(fs.readFileSync(internal.path).equals(makePng(4, 3)));
  assert.equal(log.reserved, result.artifact.bytes);
  assert.deepEqual(log.adjusted, [result.artifact.bytes]);
  assert.deepEqual(fs.readdirSync(root), [path.basename(internal.path)]);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(root).mode & 0o077, 0, 'the conversation root stays private');
    assert.equal(fs.statSync(internal.path).mode & 0o077, 0, 'the image stays private');
  }
  // The public result has no path; only the Runner-internal ref does.
  const wire = JSON.stringify(result.artifact);
  assert.ok(!wire.includes(home));
  assert.ok(!wire.includes(root));
  assert.ok(!wire.includes('path'));
});

test('a bounded JPEG keeps its type, extension and exact bytes', () => {
  const home = tmpDir('tb-browser-image-');
  const image = jpegImage();
  const log: { reserved?: number; adjusted: number[] } = { adjusted: [] };
  const result = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope(),
    image,
    reserve: reservation(log),
  });
  assert.equal(result.status, 'saved');
  if (result.status !== 'saved') return;
  assert.equal(result.artifact.mediaType, 'image/jpeg');
  assert.equal(result.artifact.width, 7);
  assert.equal(result.artifact.height, 5);
  const internal = result.artifact.runnerImageRef();
  assert.match(internal.path, /\.jpg$/);
  assert.ok(fs.readFileSync(internal.path).equals(makeJpeg(7, 5)));
  assert.equal(log.reserved, makeJpeg(7, 5).length);
});

test('the same bytes replayed in the same conversation reuse the file without another reservation', () => {
  const home = tmpDir('tb-browser-image-');
  const image = pngImage(8, 6);
  const firstLog = { adjusted: [] as number[] };
  const first = saveBrowserImageArtifact({
    store: storeFor(home), scope: scope(), image, reserve: reservation(firstLog),
  });
  assert.equal(first.status, 'saved');
  if (first.status !== 'saved') return;

  let reservedAgain = false;
  const second = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope(),
    image,
    reserve: () => {
      reservedAgain = true;
      return () => {};
    },
  });
  assert.equal(second.status, 'saved');
  if (second.status !== 'saved') return;
  assert.equal(second.artifact.id, first.artifact.id);
  assert.equal(second.artifact.runnerImageRef().path, first.artifact.runnerImageRef().path);
  assert.equal(reservedAgain, false);
  assert.deepEqual(firstLog.adjusted, [first.artifact.bytes]);
});

test('a saved image is reusable by opaque ID only in its own conversation', () => {
  const home = tmpDir('tb-browser-image-');
  const image = pngImage(6, 4);
  const saved = saveBrowserImageArtifact({
    store: storeFor(home), scope: scope(), image, reserve: () => () => {},
  });
  assert.equal(saved.status, 'saved');
  if (saved.status !== 'saved') return;
  const root = path.join(home, 'threads', threadId, 'media');
  const before = fs.readdirSync(root);

  const read = readBrowserImageArtifact({ store: storeFor(home), threadId, id: saved.artifact.id });
  assert.equal(read.status, 'done');
  if (read.status !== 'done') return;
  assert.deepEqual(read.image, image);
  assert.deepEqual(read.artifact, {
    id: saved.artifact.id,
    mediaType: 'image/png',
    width: 6,
    height: 4,
    bytes: makePng(6, 4).length,
  });
  assert.deepEqual(fs.readdirSync(root), before, 'reading an artifact writes nothing');

  const other = readBrowserImageArtifact({ store: storeFor(home), threadId: 't-2', id: saved.artifact.id });
  assert.equal(other.status, 'not_executed', 'another conversation cannot read it');
  const pathId = readBrowserImageArtifact({ store: storeFor(home), threadId, id: `../${saved.artifact.id}` });
  assert.equal(pathId.status, 'not_executed');

  fs.writeFileSync(path.join(root, path.basename(saved.artifact.runnerImageRef().path)), Buffer.alloc(makePng(6, 4).length, 7));
  const tampered = readBrowserImageArtifact({ store: storeFor(home), threadId, id: saved.artifact.id });
  assert.equal(tampered.status, 'not_executed', 'the bytes must still match the ID');
});

test('wrong scope, cancellation and expiry write nothing', () => {
  const home = tmpDir('tb-browser-image-');
  const cases: BrowserImageScope[] = [
    scope({ isCurrent: () => false }),
    scope({ signal: AbortSignal.abort() }),
    scope({ deadline: Date.now() - 1 }),
    scope({ threadId: '../other' }),
    scope({ tabId: 'not-a-tab' }),
    scope({ isCurrent: () => { throw new Error('gone'); } }),
  ];
  for (const current of cases) {
    let reserved = false;
    const result = saveBrowserImageArtifact({
      store: storeFor(home),
      scope: current,
      image: pngImage(),
      reserve: () => {
        reserved = true;
        return () => {};
      },
    });
    assert.equal(result.status, 'not_executed');
    assert.equal(reserved, false, 'nothing reserved before a wrong-scope refusal');
    assert.equal(fs.existsSync(path.join(home, 'threads')), false, 'nothing created');
  }
});

test('a cancellation while reserving is checked again before the image is written', () => {
  const home = tmpDir('tb-browser-image-');
  let current = true;
  const log: { reserved?: number; adjusted: number[] } = { adjusted: [] };
  const result = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope({ isCurrent: () => current }),
    image: pngImage(),
    reserve: (bytes) => {
      log.reserved = bytes;
      current = false;
      return (actual) => log.adjusted.push(actual);
    },
  });
  assert.equal(result.status, 'not_executed');
  const root = path.join(home, 'threads', threadId, 'media');
  assert.deepEqual(fs.existsSync(root) ? fs.readdirSync(root) : [], []);
  assert.equal(log.reserved, makePng(4, 3).length);
  assert.deepEqual(log.adjusted, [0], 'a reservation with no file settles only as a release');
});

test('a deadline crossing after the write rolls back the file and quota once', () => {
  const home = tmpDir('tb-browser-image-');
  let checks = 0;
  const log: { reserved?: number; adjusted: number[] } = { adjusted: [] };
  const result = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope({
      isCurrent: () => {
        checks++;
        // Initial check, pre-write check, post-reserve check pass; the final
        // scope check after the file is written crosses the deadline.
        return checks < 4;
      },
    }),
    image: pngImage(6, 5),
    reserve: (bytes) => {
      log.reserved = bytes;
      return (actual) => log.adjusted.push(actual);
    },
  });
  assert.equal(result.status, 'incomplete');
  const root = path.join(home, 'threads', threadId, 'media');
  assert.deepEqual(fs.readdirSync(root), [], 'the just-written file is rolled back');
  assert.equal(log.reserved, makePng(6, 5).length);
  assert.deepEqual(log.adjusted, [0], 'the abandoned reservation is released once');
  assert.equal(checks, 4);
});

test('a quota settlement failure after writing removes the file and adjusts exactly once', () => {
  const home = tmpDir('tb-browser-image-');
  let adjustments = 0;
  const result = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope(),
    image: pngImage(7, 4),
    reserve: () => (actual) => {
      adjustments++;
      assert.equal(actual, makePng(7, 4).length);
      throw new Error('quota settlement failed');
    },
  });
  assert.equal(result.status, 'incomplete');
  const root = path.join(home, 'threads', threadId, 'media');
  assert.deepEqual(fs.readdirSync(root), []);
  assert.equal(adjustments, 1, 'no ignored second adjustment');
});

test('a refused reservation writes nothing', () => {
  const home = tmpDir('tb-browser-image-');
  let reservedBytes = 0;
  const result = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope(),
    image: pngImage(),
    reserve: (bytes) => {
      reservedBytes = bytes;
      throw new Error('over quota');
    },
  });
  assert.equal(result.status, 'not_executed');
  assert.equal(reservedBytes, makePng(4, 3).length);
  const root = path.join(home, 'threads', threadId, 'media');
  assert.deepEqual(fs.existsSync(root) ? fs.readdirSync(root) : [], []);
});

test('invalid, truncated, mismatched or oversized images are refused before any write', () => {
  const home = tmpDir('tb-browser-image-');
  const png = makePng(4, 3);
  const truncated = png.subarray(0, png.length - 1);
  const jpeg = makeJpeg(7, 5);
  const truncatedJpeg = jpeg.subarray(0, jpeg.length - 1);
  const cases: BrowserCapturedImage[] = [
    { data: png.toString('base64'), mimeType: 'image/jpeg', width: 4, height: 3 },
    { data: png.toString('base64'), mimeType: 'image/png', width: 5, height: 3 },
    { data: truncated.toString('base64'), mimeType: 'image/png', width: 4, height: 3 },
    { data: truncatedJpeg.toString('base64'), mimeType: 'image/jpeg', width: 7, height: 5 },
    { data: Buffer.from('not an image').toString('base64'), mimeType: 'image/png', width: 4, height: 3 },
    { data: 'A'.repeat(MAX_BROWSER_IMAGE_BASE64 + 1), mimeType: 'image/png', width: 4, height: 3 },
    { data: png.toString('base64'), mimeType: 'image/png', width: 16_385, height: 1 },
  ];
  for (const image of cases) {
    let reserved = false;
    const result = saveBrowserImageArtifact({
      store: storeFor(home),
      scope: scope(),
      image,
      reserve: () => {
        reserved = true;
        return () => {};
      },
    });
    assert.equal(result.status, 'not_executed');
    assert.equal(reserved, false);
    assert.equal(fs.existsSync(path.join(home, 'threads')), false);
  }
});

test('an existing name with different bytes is refused, not overwritten', () => {
  const home = tmpDir('tb-browser-image-');
  const image = pngImage(9, 7);
  const first = saveBrowserImageArtifact({
    store: storeFor(home), scope: scope(), image, reserve: () => () => {},
  });
  assert.equal(first.status, 'saved');
  if (first.status !== 'saved') return;
  const file = first.artifact.runnerImageRef().path;
  const original = fs.readFileSync(file);
  fs.writeFileSync(file, Buffer.alloc(original.length, 7));
  let reserved = false;
  const second = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope(),
    image,
    reserve: () => {
      reserved = true;
      return () => {};
    },
  });
  assert.equal(second.status, 'not_executed');
  assert.equal(reserved, false);
  assert.ok(fs.readFileSync(file).equals(Buffer.alloc(original.length, 7)), 'the other bytes are left alone');
});

test('a nested link at the image name is not followed or replaced', { skip: process.platform === 'win32' }, () => {
  const home = tmpDir('tb-browser-image-');
  const image = pngImage(5, 4);
  const first = saveBrowserImageArtifact({
    store: storeFor(home), scope: scope(), image, reserve: () => () => {},
  });
  assert.equal(first.status, 'saved');
  if (first.status !== 'saved') return;
  const file = first.artifact.runnerImageRef().path;
  const decoy = path.join(home, 'decoy.png');
  const bytes = fs.readFileSync(file);
  fs.writeFileSync(decoy, bytes);
  fs.rmSync(file);
  fs.symlinkSync(decoy, file);
  let reserved = false;
  const result = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope(),
    image,
    reserve: () => {
      reserved = true;
      return () => {};
    },
  });
  assert.equal(result.status, 'not_executed');
  assert.equal(reserved, false);
  assert.deepEqual(fs.readFileSync(decoy), bytes);
  assert.equal(fs.lstatSync(file).isSymbolicLink(), true);
});

test('a symlinked conversation media root is refused', { skip: process.platform === 'win32' }, () => {
  const home = tmpDir('tb-browser-image-');
  const actual = path.join(home, 'actual');
  fs.mkdirSync(actual);
  const linked = path.join(home, 'threads', threadId, 'media');
  fs.mkdirSync(path.dirname(linked), { recursive: true });
  fs.symlinkSync(actual, linked);
  const result = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope(),
    image: pngImage(),
    reserve: () => () => {},
  });
  assert.equal(result.status, 'not_executed');
  assert.deepEqual(fs.readdirSync(actual), []);
});

test('Browser image reservations share the non-Full per-thread and all-thread quota', () => {
  const perThread = new ImportQuota({
    perThread: { files: 10, bytes: 10 },
    all: { files: 10, bytes: 100 },
  });
  const first = perThread.reserveBrowserImage('t-1', 6);
  assert.throws(() => perThread.reserveBrowserImage('t-1', 1), /already adding/);
  first(6);
  const second = perThread.reserveBrowserImage('t-1', 4);
  second(4);
  assert.throws(() => perThread.reserveBrowserImage('t-1', 1), /today/);

  const all = new ImportQuota({
    perThread: { files: 10, bytes: 100 },
    all: { files: 2, bytes: 100 },
  });
  const a = all.reserveBrowserImage('t-1', 4);
  a(4);
  const b = all.reserveBrowserImage('t-2', 4);
  b(4);
  assert.throws(() => all.reserveBrowserImage('t-3', 1), /Threads below Full/);
});

test('a released Browser reservation gives back its file and byte place', () => {
  const quota = new ImportQuota({
    perThread: { files: 1, bytes: 10 },
    all: { files: 1, bytes: 10 },
  });
  const released = quota.reserveBrowserImage('t-1', 8);
  released(0);
  const used = quota.reserveBrowserImage('t-1', 8);
  used(8);
  assert.throws(() => quota.reserveBrowserImage('t-1', 1), /today/);
});

test('a saved Browser image consumes the shared non-Full quota and the next is refused', () => {
  const home = tmpDir('tb-browser-image-');
  const root = path.join(home, 'threads', threadId, 'media');
  const quota = new ImportQuota({
    perThread: { files: 1, bytes: 1024 * 1024 },
    all: { files: 10, bytes: 10 * 1024 * 1024 },
  });
  const first = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope(),
    image: pngImage(4, 3),
    reserve: (bytes) => quota.reserveBrowserImage(threadId, bytes),
  });
  assert.equal(first.status, 'saved');
  const second = saveBrowserImageArtifact({
    store: storeFor(home),
    scope: scope(),
    image: pngImage(5, 4),
    reserve: (bytes) => quota.reserveBrowserImage(threadId, bytes),
  });
  assert.equal(second.status, 'not_executed');
  assert.equal(fs.existsSync(root) ? fs.readdirSync(root).length : 0, 1);
});

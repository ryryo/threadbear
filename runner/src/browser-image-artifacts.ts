// Private Browser image artifacts for one conversation.
//
// The desktop already returns a bounded PNG/JPEG through the existing
// `desktop.browserComplete` result shape. This module is the Runner-side
// completion seam for a save the caller explicitly asked for:
//
//   exact bounded capture bytes
//     -> signature, ending, byte count and dimensions checked
//     -> existing `saveBase64Image` written once into this conversation's
//        own media root, under its content-addressed name
//     -> read back as a regular file with the same bytes
//     -> opaque artifact ID plus an internal ImageRef
//
// It never accepts a filesystem path, never reads an arbitrary media file,
// never publishes, never records or prints, and never invents a second store.
// The only root it writes is `ThreadStore.mediaDir(threadId)`, and the only
// image helper is `media.ts`'s existing atomically staged `saveBase64Image`.
// A later read by opaque ID derives that same content-addressed name, re-reads
// it without following a link, and re-checks hash, mode and image ending; it
// keeps no index and creates no second store.
//
// The parent owns routing, authorization, shared result types and the real
// CEF check. It must pass a scope whose `isCurrent` is true only for the same
// request, connection, tab and conversation, and a reservation from the
// existing media quota (a no-op for a Full-access caller).
//
// Sizes follow the existing Browser image result limit: 2 MiB of base64 and
// 2 MiB decoded, with a 16,384-pixel edge and 32 MP area ceiling. Larger CEF
// outputs need the chunked transport described in the W03 report: a one-time
// staging ID in the existing authenticated desktop result, bounded chunks
// over that same connection, a `.partial` in this media root, size/hash/
// header/ending checks, an atomic rename, an explicit drop/ack, and a TTL
// sweep for app staging. There is deliberately no path or generic file-read
// escape hatch here.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { base64Bytes } from './base64-stream.ts';
import { extForMediaType, saveBase64ImageNoReplace, sniffImage } from './media.ts';
import type { ImageRef } from './protocol.ts';
import type { ThreadStore } from './store.ts';

/** The existing Browser result's base64 string cap. */
export const MAX_BROWSER_IMAGE_BASE64 = 2 * 1024 * 1024;
/** Decoded bytes allowed into the conversation's media root. */
export const MAX_BROWSER_IMAGE_BYTES = 2 * 1024 * 1024;
/** The full-page capture's largest edge. */
export const MAX_BROWSER_IMAGE_EDGE = 16_384;
/** The full-page capture's largest pixel area. */
export const MAX_BROWSER_IMAGE_PIXELS = 32 * 1024 * 1024;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const SAFE_THREAD = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_REQUEST = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_TAB = /^tab-[a-f0-9]+-[0-9]+$/;

export type BrowserImageMime = 'image/png' | 'image/jpeg';

/** The exact `image` object from an authenticated `capture`/`capture_full_page`. */
export type BrowserCapturedImage = {
  data: string;
  mimeType: BrowserImageMime;
  width: number;
  height: number;
};

/**
 * The parent's binding to the exact request and conversation. `isCurrent`
 * must re-check the same connection, request ID, tab, authorization and
 * cancellation state; it must not merely return true.
 */
export type BrowserImageScope = {
  threadId: string;
  requestId: string;
  tabId: string;
  /** Absolute millisecond deadline, on the same clock as the request. */
  deadline: number;
  signal?: AbortSignal;
  isCurrent: () => boolean;
};

/**
 * The existing media quota's reservation hook. It is called once with the
 * exact decoded size before any image bytes are written; the returned adjust
 * callback receives the same size once the file is complete, and 0 when a
 * reservation produced no published image (wrong scope, cancellation, write
 * or validation failure). A Full-access caller passes a no-op, deliberately,
 * so quota bypass is visible at the call site rather than implicit here.
 */
export type BrowserImageReservation = (
  bytes: number,
) => ((actualBytes: number) => void) | void;

export type BrowserImageSaveResult =
  | { status: 'saved'; artifact: BrowserImageArtifact }
  | { status: 'not_executed'; reason: string }
  | { status: 'incomplete'; reason: string };

/**
 * An opaque result for one conversation. `#image` is the only path-bearing
 * value and is intentionally non-enumerable, so serializing this result for
 * a tool or another client cannot expose a filesystem path. The parent uses
 * `runnerImageRef()` only inside the Runner.
 */
export class BrowserImageArtifact {
  readonly id: string;
  readonly threadId: string;
  readonly mediaType: BrowserImageMime;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly #image: ImageRef;

  constructor(
    id: string,
    threadId: string,
    mediaType: BrowserImageMime,
    width: number,
    height: number,
    bytes: number,
    image: ImageRef,
  ) {
    this.id = id;
    this.threadId = threadId;
    this.mediaType = mediaType;
    this.width = width;
    this.height = height;
    this.bytes = bytes;
    this.#image = image;
  }

  /** Runner-internal only. Never put this on a tool result or the wire. */
  runnerImageRef(): ImageRef {
    return { ...this.#image };
  }
}

export type SaveBrowserImageOptions = {
  /** Existing Runner store; the path is derived, never supplied by the caller. */
  store: Pick<ThreadStore, 'mediaDir'>;
  scope: BrowserImageScope;
  image: BrowserCapturedImage;
  reserve: BrowserImageReservation;
};

type ValidatedCapture = {
  bytes: Buffer;
  mediaType: BrowserImageMime;
  width: number;
  height: number;
  sha: string;
};

type ScopeFailure = { ok: false; reason: string } | { ok: true };

function scopeFailure(scope: BrowserImageScope): ScopeFailure {
  if (!scope || typeof scope !== 'object') return { ok: false, reason: 'The Browser capture has no request scope.' };
  if (typeof scope.threadId !== 'string' || !SAFE_THREAD.test(scope.threadId)) {
    return { ok: false, reason: 'The Browser capture has no valid conversation.' };
  }
  if (typeof scope.requestId !== 'string' || !SAFE_REQUEST.test(scope.requestId)) {
    return { ok: false, reason: 'The Browser capture has no valid request.' };
  }
  if (typeof scope.tabId !== 'string' || !SAFE_TAB.test(scope.tabId)) {
    return { ok: false, reason: 'The Browser capture has no valid tab.' };
  }
  if (!Number.isFinite(scope.deadline)) {
    return { ok: false, reason: 'The Browser capture has no valid deadline.' };
  }
  if (Date.now() >= scope.deadline) {
    return { ok: false, reason: 'The Browser capture expired before it was saved.' };
  }
  if (scope.signal?.aborted) {
    return { ok: false, reason: 'The Browser capture was cancelled.' };
  }
  if (typeof scope.isCurrent !== 'function') {
    return { ok: false, reason: 'The Browser capture has no current-page check.' };
  }
  try {
    if (!scope.isCurrent()) {
      return { ok: false, reason: 'The Browser capture is no longer the same conversation request.' };
    }
  } catch {
    return { ok: false, reason: 'The Browser capture is no longer the same conversation request.' };
  }
  return { ok: true };
}

function pngComplete(bytes: Buffer): boolean {
  return bytes.length >= 33
    && bytes.subarray(0, 8).equals(PNG_SIGNATURE)
    && bytes.readUInt32BE(8) === 13
    && bytes.toString('ascii', 12, 16) === 'IHDR'
    && bytes.subarray(bytes.length - 12).equals(PNG_IEND);
}

function jpegComplete(bytes: Buffer): boolean {
  return bytes.length >= 4
    && bytes[0] === 0xff
    && bytes[1] === 0xd8
    && bytes[bytes.length - 2] === 0xff
    && bytes[bytes.length - 1] === 0xd9;
}

function validateCapture(image: BrowserCapturedImage): ValidatedCapture | string {
  if (!image || typeof image !== 'object') return 'The Browser capture had no image.';
  if (image.mimeType !== 'image/png' && image.mimeType !== 'image/jpeg') {
    return 'The Browser capture was not a PNG or JPEG image.';
  }
  if (typeof image.data !== 'string' || image.data.length > MAX_BROWSER_IMAGE_BASE64) {
    return 'The Browser capture was too large.';
  }
  if (!Number.isInteger(image.width)
    || !Number.isInteger(image.height)
    || image.width <= 0
    || image.height <= 0
    || image.width > MAX_BROWSER_IMAGE_EDGE
    || image.height > MAX_BROWSER_IMAGE_EDGE
    || image.width * image.height > MAX_BROWSER_IMAGE_PIXELS) {
    return 'The Browser capture had invalid dimensions.';
  }

  let expected: number;
  try {
    expected = base64Bytes(image.data, MAX_BROWSER_IMAGE_BYTES);
  } catch {
    return 'The Browser capture was not valid bounded base64.';
  }
  const bytes = Buffer.from(image.data, 'base64');
  if (bytes.length !== expected || bytes.length > MAX_BROWSER_IMAGE_BYTES) {
    return 'The Browser capture did not have its exact byte count.';
  }
  const info = sniffImage(bytes);
  if (!info?.width || !info.height || info.width !== image.width || info.height !== image.height) {
    return 'The Browser capture did not have the declared dimensions.';
  }
  if (info.mediaType !== image.mimeType) {
    return 'The Browser capture did not match its image type.';
  }
  if (info.mediaType === 'image/png' ? !pngComplete(bytes) : !jpegComplete(bytes)) {
    return 'The Browser capture was not a complete PNG or JPEG image.';
  }
  return {
    bytes,
    mediaType: info.mediaType as BrowserImageMime,
    width: info.width,
    height: info.height,
    sha: crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 10),
  };
}

function validateRoot(root: string): string | null {
  try {
    const stat = fs.lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    if (process.platform !== 'win32' && (stat.mode & 0o022) !== 0) return null;
    return fs.realpathSync(root);
  } catch {
    return null;
  }
}

function rootPath(store: Pick<ThreadStore, 'mediaDir'>, threadId: string): string | null {
  try {
    if (typeof store.mediaDir !== 'function') return null;
    const root = store.mediaDir(threadId);
    if (typeof root !== 'string' || !path.isAbsolute(root)) return null;
    try {
      fs.lstatSync(root);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return root;
      return null;
    }
    return validateRoot(root);
  } catch {
    return null;
  }
}

function ensureRoot(root: string): string | null {
  try {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  } catch {
    return null;
  }
  return validateRoot(root);
}

function readExactImage(
  file: string,
  root: string,
  expected: Buffer,
  mediaType: BrowserImageMime,
  width: number,
  height: number,
): ImageRef | null {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    if (stat.size !== expected.length) return null;
    const real = fs.realpathSync(file);
    if (path.dirname(real) !== root) return null;

    const fd = fs.openSync(real, fs.constants.O_RDONLY
      | (fs.constants.O_NOFOLLOW ?? 0)
      | (fs.constants.O_NONBLOCK ?? 0));
    let got: Buffer;
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size !== expected.length) return null;
      got = Buffer.alloc(expected.length);
      let at = 0;
      while (at < got.length) {
        const n = fs.readSync(fd, got, at, got.length - at, at);
        if (n <= 0) return null;
        at += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (!got.equals(expected)) return null;
    const info = sniffImage(got);
    if (!info?.width || !info.height || info.width !== width || info.height !== height) return null;
    if (info.mediaType !== mediaType) return null;
    if (mediaType === 'image/png' ? !pngComplete(got) : !jpegComplete(got)) return null;
    return { path: real, mediaType, width, height };
  } catch {
    return null;
  }
}

function cleanupCreated(
  file: string,
  root: string,
  identity: { dev: number; ino: number } | undefined,
): void {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return;
    // The name may have been replaced since we published it. Remove only
    // the inode this call created.
    if (!identity || stat.dev !== identity.dev || stat.ino !== identity.ino) return;
    if (path.dirname(fs.realpathSync(file)) !== root) return;
    fs.rmSync(file, { force: true });
  } catch {
    // A file that is already gone, or not ours, is left alone.
  }
}

const ARTIFACT_ID = /^browser-([0-9a-f]{10})$/;

export type BrowserImageArtifactFacts = {
  id: string;
  mediaType: BrowserImageMime;
  width: number;
  height: number;
  bytes: number;
};

export type BrowserImageArtifactRead =
  | { status: 'done'; artifact: BrowserImageArtifactFacts; image: BrowserCapturedImage }
  | { status: 'not_executed'; reason: string };

/**
 * Read one image artifact back by its opaque ID, from this conversation's
 * existing media root only. The ID is content-addressed: the name is derived
 * here, never supplied, and the bytes must still hash to that ID. This is the
 * scoped reuse path for an artifact a capture already saved; it creates no
 * file and never looks outside the conversation's own media directory.
 */
export function readBrowserImageArtifact(options: {
  store: Pick<ThreadStore, 'mediaDir'>;
  threadId: string;
  id: string;
  signal?: AbortSignal;
}): BrowserImageArtifactRead {
  if (!options || typeof options !== 'object') {
    return { status: 'not_executed', reason: 'The Browser artifact read had no request.' };
  }
  if (options.signal?.aborted) return { status: 'not_executed', reason: 'The Browser artifact read was cancelled.' };
  if (typeof options.threadId !== 'string' || !SAFE_THREAD.test(options.threadId)) {
    return { status: 'not_executed', reason: 'The Browser artifact read has no valid conversation.' };
  }
  const match = typeof options.id === 'string' ? ARTIFACT_ID.exec(options.id) : null;
  if (!match) return { status: 'not_executed', reason: 'That is not a Browser image artifact ID.' };
  const sha = match[1]!;
  const root = rootPath(options.store, options.threadId);
  const realRoot = root ? validateRoot(root) : null;
  if (!realRoot) return { status: 'not_executed', reason: 'The conversation has no private media root.' };

  let found: { file: string; mediaType: BrowserImageMime } | undefined;
  for (const mediaType of ['image/png', 'image/jpeg'] as const) {
    const file = path.join(realRoot, `browser-${sha}.${extForMediaType(mediaType)}`);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      return { status: 'not_executed', reason: 'The Browser image artifact could not be checked.' };
    }
    if (found) return { status: 'not_executed', reason: 'The Browser image artifact ID is ambiguous.' };
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { status: 'not_executed', reason: 'The Browser image artifact is not an ordinary file.' };
    }
    found = { file, mediaType };
  }
  if (!found) return { status: 'not_executed', reason: 'No Browser image artifact with that ID is in this conversation.' };

  try {
    const stat = fs.lstatSync(found.file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { status: 'not_executed', reason: 'The Browser image artifact is not an ordinary file.' };
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      return { status: 'not_executed', reason: 'The Browser image artifact is not owned by this Runner.' };
    }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      return { status: 'not_executed', reason: 'The Browser image artifact is not private.' };
    }
    if (stat.size <= 0 || stat.size > MAX_BROWSER_IMAGE_BYTES) {
      return { status: 'not_executed', reason: 'The Browser image artifact has an invalid size.' };
    }
    const real = fs.realpathSync(found.file);
    if (path.dirname(real) !== realRoot) {
      return { status: 'not_executed', reason: 'The Browser image artifact is outside this conversation.' };
    }
    const fd = fs.openSync(real, fs.constants.O_RDONLY
      | (fs.constants.O_NOFOLLOW ?? 0)
      | (fs.constants.O_NONBLOCK ?? 0));
    let bytes: Buffer;
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size !== stat.size) {
        return { status: 'not_executed', reason: 'The Browser image artifact changed while it was read.' };
      }
      bytes = Buffer.alloc(opened.size);
      let at = 0;
      while (at < bytes.length) {
        const n = fs.readSync(fd, bytes, at, bytes.length - at, at);
        if (n <= 0) return { status: 'not_executed', reason: 'The Browser image artifact was incomplete.' };
        at += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (options.signal?.aborted) return { status: 'not_executed', reason: 'The Browser artifact read was cancelled.' };
    if (crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 10) !== sha) {
      return { status: 'not_executed', reason: 'The Browser image artifact did not match its ID.' };
    }
    const info = sniffImage(bytes);
    if (!info?.width || !info.height || info.mediaType !== found.mediaType
      || info.width > MAX_BROWSER_IMAGE_EDGE || info.height > MAX_BROWSER_IMAGE_EDGE
      || info.width * info.height > MAX_BROWSER_IMAGE_PIXELS) {
      return { status: 'not_executed', reason: 'The Browser image artifact did not have valid dimensions.' };
    }
    if (found.mediaType === 'image/png' ? !pngComplete(bytes) : !jpegComplete(bytes)) {
      return { status: 'not_executed', reason: 'The Browser image artifact was not a complete image.' };
    }
    return {
      status: 'done',
      artifact: {
        id: `browser-${sha}`,
        mediaType: found.mediaType,
        width: info.width,
        height: info.height,
        bytes: bytes.length,
      },
      image: {
        data: bytes.toString('base64'),
        mimeType: found.mediaType,
        width: info.width,
        height: info.height,
      },
    };
  } catch {
    return { status: 'not_executed', reason: 'The Browser image artifact could not be read.' };
  }
}

/**
 * Save one bounded PNG/JPEG from the exact authenticated capture into this
 * conversation's existing media root.
 *
 * The caller never supplies a path. The returned artifact is safe to expose;
 * its `runnerImageRef()` is internal and must not be serialized. A refusal
 * before the write is `not_executed`; any failure once writing may have
 * started is `incomplete`, and no artifact is returned.
 */
export function saveBrowserImageArtifact(options: SaveBrowserImageOptions): BrowserImageSaveResult {
  if (!options || typeof options !== 'object') {
    return { status: 'not_executed', reason: 'The Browser image save had no request.' };
  }
  const initialScope = scopeFailure(options.scope);
  if (!initialScope.ok) return { status: 'not_executed', reason: initialScope.reason };
  const capture = validateCapture(options.image);
  if (typeof capture === 'string') return { status: 'not_executed', reason: capture };

  const root = rootPath(options.store, options.scope.threadId);
  if (!root) return { status: 'not_executed', reason: 'The conversation has no safe media root.' };
  const expectedPath = path.join(
    root,
    `browser-${capture.sha}.${extForMediaType(capture.mediaType)}`,
  );
  const artifactId = `browser-${capture.sha}`;

  // A replay of exactly the same bytes in this conversation is already the
  // completed artifact. Read and re-check it rather than writing or counting
  // the quota again.
  const replayRoot = validateRoot(root);
  if (replayRoot) {
    const replay = readExactImage(
      expectedPath, replayRoot, capture.bytes, capture.mediaType, capture.width, capture.height,
    );
    if (replay) {
      const current = scopeFailure(options.scope);
      if (!current.ok) return { status: 'not_executed', reason: current.reason };
      return {
        status: 'saved',
        artifact: new BrowserImageArtifact(
          artifactId,
          options.scope.threadId,
          capture.mediaType,
          capture.width,
          capture.height,
          capture.bytes.length,
          replay,
        ),
      };
    }
    try {
      if (fs.lstatSync(expectedPath).isSymbolicLink() || !fs.lstatSync(expectedPath).isFile()) {
        return { status: 'not_executed', reason: 'The conversation media name is not an ordinary file.' };
      }
      return { status: 'not_executed', reason: 'The conversation already has different image bytes under this name.' };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        return { status: 'not_executed', reason: 'The conversation media name could not be checked.' };
      }
    }
  }

  const beforeWrite = scopeFailure(options.scope);
  if (!beforeWrite.ok) return { status: 'not_executed', reason: beforeWrite.reason };
  if (typeof options.reserve !== 'function') {
    return { status: 'not_executed', reason: 'The Browser image was not reserved against the media quota.' };
  }

  const realRoot = ensureRoot(root);
  if (!realRoot) return { status: 'not_executed', reason: 'The conversation has no safe media root.' };
  const writePath = path.join(
    realRoot,
    `browser-${capture.sha}.${extForMediaType(capture.mediaType)}`,
  );

  // Re-check after the root exists: another save may have completed the same
  // content-addressed image while this one was reserving.
  const raced = readExactImage(
    writePath, realRoot, capture.bytes, capture.mediaType, capture.width, capture.height,
  );
  if (raced) {
    const current = scopeFailure(options.scope);
    if (!current.ok) return { status: 'not_executed', reason: current.reason };
    return {
      status: 'saved',
      artifact: new BrowserImageArtifact(
        artifactId,
        options.scope.threadId,
        capture.mediaType,
        capture.width,
        capture.height,
        capture.bytes.length,
        raced,
      ),
    };
  }

  const existing = fs.lstatSync(writePath, { throwIfNoEntry: false });
  if (existing) {
    return { status: 'not_executed', reason: 'The conversation media name is already occupied by different bytes.' };
  }

  let adjust: ((actualBytes: number) => void) | undefined;
  let reserved = false;
  let settled = false;
  let cancelledBeforeWrite = false;
  let created = false;
  let identity: { dev: number; ino: number } | undefined;
  const settleQuota = (actualBytes: number): boolean => {
    if (!reserved || settled) return true;
    settled = true;
    try {
      adjust?.(actualBytes);
      return true;
    } catch {
      // The quota adapter owns its own reconciliation; never adjust twice.
      return false;
    }
  };

  try {
    const published = saveBase64ImageNoReplace(realRoot, options.image.data, capture.mediaType, 'browser', {
      maxBytes: MAX_BROWSER_IMAGE_BYTES,
      reserve: (bytes) => {
        const reservedByParent = options.reserve(bytes);
        adjust = typeof reservedByParent === 'function' ? reservedByParent : undefined;
        reserved = true;
        const afterReserve = scopeFailure(options.scope);
        if (!afterReserve.ok) {
          cancelledBeforeWrite = true;
          throw new Error(afterReserve.reason);
        }
        return undefined;
      },
    });
    created = published.created;
    identity = published.identity;
    const written = published.image;
    if (path.resolve(written.path) !== path.resolve(writePath)) {
      if (created) cleanupCreated(written.path, realRoot, identity);
      settleQuota(0);
      return { status: 'incomplete', reason: 'The Browser image was written under an unexpected conversation name.' };
    }
    const checked = readExactImage(
      writePath, realRoot, capture.bytes, capture.mediaType, capture.width, capture.height,
    );
    if (!checked) {
      if (created) cleanupCreated(writePath, realRoot, identity);
      settleQuota(0);
      return { status: 'incomplete', reason: 'The Browser image was not complete after it was written.' };
    }
    const afterWrite = scopeFailure(options.scope);
    if (!afterWrite.ok) {
      if (created) cleanupCreated(writePath, realRoot, identity);
      settleQuota(0);
      return { status: 'incomplete', reason: afterWrite.reason };
    }
    // The final scope check above is the single commit point. Settle quota
    // once, after that point, and only then return success. A raced existing
    // identical file means this call created no new bytes, so release instead
    // of charging a second copy.
    if (!settleQuota(created ? capture.bytes.length : 0)) {
      if (created) cleanupCreated(writePath, realRoot, identity);
      return { status: 'incomplete', reason: 'The Browser image was saved but its quota adjustment failed.' };
    }
    return {
      status: 'saved',
      artifact: new BrowserImageArtifact(
        artifactId,
        options.scope.threadId,
        capture.mediaType,
        capture.width,
        capture.height,
        capture.bytes.length,
        checked,
      ),
    };
  } catch {
    if (created) cleanupCreated(writePath, realRoot, identity);
    settleQuota(0);
    if (cancelledBeforeWrite) {
      return { status: 'not_executed', reason: 'The Browser capture changed before it was saved.' };
    }
    if (!reserved) {
      return { status: 'not_executed', reason: 'The conversation has no room for this Browser image.' };
    }
    return { status: 'incomplete', reason: 'The Browser image was not saved completely.' };
  }
}

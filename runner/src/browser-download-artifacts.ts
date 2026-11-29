// Private Browser download artifacts for one conversation.
//
// The desktop verifies the CEF response and sends only bounded base64 bytes
// through `desktop.browserComplete` on the explicit `download_save` action.
// This module is the Runner-side commit point: it validates the exact byte
// count, media type and digest, writes through the existing atomically staged
// media helper into the conversation's own media root, reads the published
// file back, and returns only an opaque artifact. No path, base64 data or
// user file is exposed to an agent, and a file that cannot be saved produces
// no visible artifact.
//
// It never accepts a filesystem path, URL, caller filename or arbitrary media
// type. The only root is ThreadStore.mediaDir(threadId), the only name is
// `browser-download-<sha10>.<ext>`, and a later read by opaque ID derives that
// same name and re-checks hash, mode, size and media type. No index or second
// store is created.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { base64Bytes } from './base64-stream.ts';
import {
  browserDownloadMediaType, MAX_BROWSER_DOWNLOAD_BASE64, MAX_BROWSER_DOWNLOAD_BYTES,
  type BrowserDownloadMediaType,
} from './browser-direct.ts';
import { saveBase64ImageNoReplace } from './media.ts';
import type { ImageRef } from './protocol.ts';
import type { ThreadStore } from './store.ts';

export { MAX_BROWSER_DOWNLOAD_BYTES } from './browser-direct.ts';

const SAFE_THREAD = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_REQUEST = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_TAB = /^tab-[a-f0-9]+-[0-9]+$/;
const ARTIFACT_ID = /^browser-download-([0-9a-f]{10})$/;

const DOWNLOAD_CODES: Record<BrowserDownloadMediaType, string> = {
  'application/octet-stream': '00',
  'application/pdf': '01',
  'application/zip': '02',
  'application/gzip': '03',
  'application/json': '04',
  'application/xml': '05',
  'text/plain': '06',
  'text/csv': '07',
  'text/xml': '08',
  'image/png': '09',
  'image/jpeg': '0a',
  'image/gif': '0b',
  'image/webp': '0c',
  'application/vnd.ms-excel': '0d',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '0e',
  'application/msword': '0f',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '10',
  'application/vnd.apple.pages': '11',
  'application/vnd.apple.numbers': '12',
  'application/vnd.apple.keynote': '13',
};
const DOWNLOAD_TYPES = new Map(Object.entries(DOWNLOAD_CODES).map(([type, code]) => [code, type as BrowserDownloadMediaType]));


export type BrowserDownloadScope = {
  threadId: string;
  requestId: string;
  tabId: string;
  deadline: number;
  signal?: AbortSignal;
  isCurrent: () => boolean;
};

export type BrowserDownloadReservation = (bytes: number) => ((actualBytes: number) => void) | void;

export type BrowserDownloadSaveResult =
  | { status: 'saved'; artifact: BrowserDownloadArtifact }
  | { status: 'not_executed'; reason: string };

export type BrowserDownloadArtifactFacts = {
  id: string;
  mediaType: BrowserDownloadMediaType;
  bytes: number;
  name: string;
};

export class BrowserDownloadArtifact {
  readonly id: string;
  readonly threadId: string;
  readonly mediaType: BrowserDownloadMediaType;
  readonly bytes: number;
  readonly name: string;
  readonly #file: ImageRef;

  constructor(
    id: string,
    threadId: string,
    mediaType: BrowserDownloadMediaType,
    bytes: number,
    name: string,
    file: ImageRef,
  ) {
    this.id = id;
    this.threadId = threadId;
    this.mediaType = mediaType;
    this.bytes = bytes;
    this.name = name;
    this.#file = file;
  }

  /** Runner-internal only. Never put this on a tool result or the wire. */
  runnerFileRef(): ImageRef {
    return { ...this.#file };
  }
}

export type BrowserDownloadRead =
  | { status: 'done'; artifact: BrowserDownloadArtifactFacts }
  | { status: 'not_executed'; reason: string };

function scopeFailure(scope: BrowserDownloadScope): { ok: true } | { ok: false; reason: string } {
  if (!scope || typeof scope !== 'object') return { ok: false, reason: 'The Browser download has no request scope.' };
  if (typeof scope.threadId !== 'string' || !SAFE_THREAD.test(scope.threadId)) {
    return { ok: false, reason: 'The Browser download has no valid conversation.' };
  }
  if (typeof scope.requestId !== 'string' || !SAFE_REQUEST.test(scope.requestId)) {
    return { ok: false, reason: 'The Browser download has no valid request.' };
  }
  if (typeof scope.tabId !== 'string' || !SAFE_TAB.test(scope.tabId)) {
    return { ok: false, reason: 'The Browser download has no valid tab.' };
  }
  if (!Number.isFinite(scope.deadline)) return { ok: false, reason: 'The Browser download has no valid deadline.' };
  if (Date.now() >= scope.deadline) return { ok: false, reason: 'The Browser download expired before it was saved.' };
  if (scope.signal?.aborted) return { ok: false, reason: 'The Browser download was cancelled.' };
  if (typeof scope.isCurrent !== 'function') {
    return { ok: false, reason: 'The Browser download has no current-page check.' };
  }
  try {
    if (!scope.isCurrent()) {
      return { ok: false, reason: 'The Browser download is no longer the same conversation request.' };
    }
  } catch {
    return { ok: false, reason: 'The Browser download is no longer the same conversation request.' };
  }
  return { ok: true };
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

type FoundDownload = { file: string; mediaType: BrowserDownloadMediaType };

function findDownload(root: string, sha: string): FoundDownload | FoundDownload[] | null {
  let found: FoundDownload | null = null;
  let entries: string[];
  try {
    entries = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const entry of entries) {
    const match = /^browser-download-([0-9a-z]{2})-([0-9a-f]{10})\.[a-z0-9]+$/.exec(entry);
    if (!match || match[2] !== sha) continue;
    const mediaType = DOWNLOAD_TYPES.get(match[1]!);
    if (!mediaType) continue;
    const file = path.join(root, entry);
    if (found) return [found, { file, mediaType }];
    found = { file, mediaType };
  }
  return found;
}

function readExact(file: string, root: string, expected: Buffer): Buffer | null {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) return null;
    if (stat.size <= 0 || stat.size > MAX_BROWSER_DOWNLOAD_BYTES || stat.size !== expected.length) return null;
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
    return got.equals(expected) ? got : null;
  } catch {
    return null;
  }
}

function validateReceipt(input: {
  data: string;
  mediaType: string;
  bytes: number;
}): { bytes: Buffer; sha: string } | string {
  if (!input || typeof input !== 'object') return 'The Browser download had no bytes.';
  if (!browserDownloadMediaType.options.includes(input.mediaType as BrowserDownloadMediaType)) {
    return 'The Browser download had an unsupported media type.';
  }
  if (typeof input.data !== 'string' || input.data.length > MAX_BROWSER_DOWNLOAD_BASE64) {
    return 'The Browser download was too large.';
  }
  if (!Number.isSafeInteger(input.bytes) || input.bytes <= 0 || input.bytes > MAX_BROWSER_DOWNLOAD_BYTES) {
    return 'The Browser download had an invalid byte count.';
  }
  let expected: number;
  try {
    expected = base64Bytes(input.data, MAX_BROWSER_DOWNLOAD_BYTES);
  } catch {
    return 'The Browser download was not valid bounded base64.';
  }
  const bytes = Buffer.from(input.data, 'base64');
  if (bytes.length !== expected || bytes.length !== input.bytes || bytes.length > MAX_BROWSER_DOWNLOAD_BYTES) {
    return 'The Browser download did not have its exact byte count.';
  }
  return { bytes, sha: crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 10) };
}

export function saveBrowserDownloadArtifact(options: {
  store: Pick<ThreadStore, 'mediaDir'>;
  scope: BrowserDownloadScope;
  data: string;
  mediaType: string;
  bytes: number;
  reserve: BrowserDownloadReservation;
}): BrowserDownloadSaveResult {
  if (!options || typeof options !== 'object') {
    return { status: 'not_executed', reason: 'The Browser download has no request.' };
  }
  const initialScope = scopeFailure(options.scope);
  if (!initialScope.ok) return { status: 'not_executed', reason: initialScope.reason };
  const receipt = validateReceipt(options);
  if (typeof receipt === 'string') return { status: 'not_executed', reason: receipt };

  const mediaType = options.mediaType as BrowserDownloadMediaType;
  const root = rootPath(options.store, options.scope.threadId);
  if (!root) return { status: 'not_executed', reason: 'The conversation has no safe media root.' };
  const actualRoot = ensureRoot(root);
  if (!actualRoot) return { status: 'not_executed', reason: 'The conversation media root is unavailable.' };

  const artifactId = `browser-download-${receipt.sha}`;
  const existing = findDownload(actualRoot, receipt.sha);
  if (Array.isArray(existing)) {
    return { status: 'not_executed', reason: 'The Browser download artifact ID is ambiguous.' };
  }
  if (existing) {
    if (existing.mediaType !== mediaType) {
      return { status: 'not_executed', reason: 'The Browser download already has a different media type.' };
    }
    const replay = readExact(existing.file, actualRoot, receipt.bytes);
    if (replay) {
      return {
        status: 'saved',
        artifact: new BrowserDownloadArtifact(
          artifactId,
          options.scope.threadId,
          mediaType,
          replay.length,
          `browser-download${path.extname(existing.file)}`,
          { path: existing.file, mediaType },
        ),
      };
    }
  }

  let adjust: ((actualBytes: number) => void) | undefined;
  try {
    adjust = options.reserve(receipt.bytes.length) || undefined;
  } catch {
    return { status: 'not_executed', reason: 'The Browser download could not reserve its size.' };
  }
  const current = scopeFailure(options.scope);
  if (!current.ok) {
    adjust?.(0);
    return { status: 'not_executed', reason: current.reason };
  }
  let published: ImageRef | undefined;
  let identity: { dev: number; ino: number } | undefined;
  const removeOwned = () => {
    if (!published) return;
    try {
      const stat = fs.lstatSync(published.path);
      if (!identity || stat.dev !== identity.dev || stat.ino !== identity.ino) return;
      fs.rmSync(published.path, { force: true });
    } catch {
      // Already gone, or replaced by another file: not ours to remove.
    }
  };
  try {
    const saved = saveBase64ImageNoReplace(
      actualRoot,
      options.data,
      mediaType,
      `browser-download-${DOWNLOAD_CODES[mediaType]}`,
      { maxBytes: MAX_BROWSER_DOWNLOAD_BYTES },
    );
    published = saved.image;
    identity = saved.identity;
  } catch {
    adjust?.(0);
    return { status: 'not_executed', reason: 'The Browser download could not be saved.' };
  }
  const after = scopeFailure(options.scope);
  if (!after.ok) {
    adjust?.(0);
    removeOwned();
    return { status: 'not_executed', reason: after.reason };
  }
  if (!published) {
    adjust?.(0);
    return { status: 'not_executed', reason: 'The Browser download could not be saved.' };
  }
  const checked = readExact(published.path, actualRoot, receipt.bytes);
  if (!checked) {
    adjust?.(0);
    removeOwned();
    return { status: 'not_executed', reason: 'The Browser download did not read back exactly.' };
  }
  adjust?.(checked.length);
  return {
    status: 'saved',
    artifact: new BrowserDownloadArtifact(
      artifactId,
      options.scope.threadId,
      mediaType,
      checked.length,
      `browser-download${path.extname(published.path)}`,
      { ...published, mediaType },
    ),
  };
}

export function readBrowserDownloadArtifact(options: {
  store: Pick<ThreadStore, 'mediaDir'>;
  threadId: string;
  id: string;
  signal?: AbortSignal;
}): BrowserDownloadRead {
  if (!options || typeof options !== 'object') {
    return { status: 'not_executed', reason: 'The Browser artifact read had no request.' };
  }
  if (options.signal?.aborted) return { status: 'not_executed', reason: 'The Browser artifact read was cancelled.' };
  if (typeof options.threadId !== 'string' || !SAFE_THREAD.test(options.threadId)) {
    return { status: 'not_executed', reason: 'The Browser artifact read has no valid conversation.' };
  }
  const match = typeof options.id === 'string' ? ARTIFACT_ID.exec(options.id) : null;
  if (!match) return { status: 'not_executed', reason: 'That is not a Browser download artifact ID.' };
  const root = rootPath(options.store, options.threadId);
  const realRoot = root ? validateRoot(root) : null;
  if (!realRoot) return { status: 'not_executed', reason: 'The conversation has no private media root.' };

  const found = findDownload(realRoot, match[1]!);
  if (Array.isArray(found)) {
    return { status: 'not_executed', reason: 'The Browser download artifact ID is ambiguous.' };
  }
  if (!found) return { status: 'not_executed', reason: 'No Browser download artifact with that ID is in this conversation.' };

  try {
    const stat = fs.lstatSync(found.file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { status: 'not_executed', reason: 'The Browser download artifact is not an ordinary file.' };
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      return { status: 'not_executed', reason: 'The Browser download artifact is not owned by this Runner.' };
    }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      return { status: 'not_executed', reason: 'The Browser download artifact is not private.' };
    }
    if (stat.size <= 0 || stat.size > MAX_BROWSER_DOWNLOAD_BYTES) {
      return { status: 'not_executed', reason: 'The Browser download artifact has an invalid size.' };
    }
    const real = fs.realpathSync(found.file);
    if (path.dirname(real) !== realRoot) {
      return { status: 'not_executed', reason: 'The Browser download artifact is outside this conversation.' };
    }
    const fd = fs.openSync(real, fs.constants.O_RDONLY
      | (fs.constants.O_NOFOLLOW ?? 0)
      | (fs.constants.O_NONBLOCK ?? 0));
    let bytes: Buffer;
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size !== stat.size) {
        return { status: 'not_executed', reason: 'The Browser download artifact changed while it was read.' };
      }
      bytes = Buffer.alloc(opened.size);
      let at = 0;
      while (at < bytes.length) {
        const n = fs.readSync(fd, bytes, at, bytes.length - at, at);
        if (n <= 0) return { status: 'not_executed', reason: 'The Browser download artifact was incomplete.' };
        at += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (options.signal?.aborted) return { status: 'not_executed', reason: 'The Browser artifact read was cancelled.' };
    if (crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 10) !== match[1]) {
      return { status: 'not_executed', reason: 'The Browser download artifact did not match its ID.' };
    }
    return {
      status: 'done',
      artifact: {
        id: `browser-download-${match[1]}`,
        mediaType: found.mediaType,
        bytes: bytes.length,
        name: `browser-download${path.extname(found.file)}`,
      },
    };
  } catch {
    return { status: 'not_executed', reason: 'The Browser download artifact could not be read.' };
  }
}

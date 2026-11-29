// Private Browser PDF artifacts for one conversation.
//
// The desktop returns a bounded PDF through `desktop.browserComplete`; this
// is the Runner-side commit point. It validates the exact bytes and metadata,
// writes through the existing atomically staged media helper into the
// conversation's own media root, reads the published file back, and returns
// only an opaque artifact. No path, base64 data or user file is exposed to an
// agent, and a PDF that cannot be saved produces no visible artifact.
//
// The only root is `ThreadStore.mediaDir(threadId)`. The only writer is the
// existing `saveBase64ImageNoReplace`, whose exclusive hard-link publication
// never replaces a raced file and whose owner-only temp is removed in a
// finally block. This module never reads an arbitrary media path. A later read
// by opaque ID derives the same content-addressed name and re-checks hash,
// mode, header, ending and page count, returning facts only.
//
// Adapted from Orca 1d0435cbba5ac4665fe71b2db2e3486fb2920005:
// src/main/browser/cdp/commands/cdp-print-to-pdf.ts (bounded PDF lifetime and
// size), src/main/browser/guest-lifecycle/prompts/browser-print-viewers.ts
// (one owner's print, expiry, no partial result), and
// src/main/lib/html-to-pdf.ts (exclusive staging and cleanup in a finally
// path). Copyright (c) 2026 Lovecast Inc. (MIT; see ORCA-LICENSE).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { base64Bytes } from './base64-stream.ts';
import { MAX_BROWSER_PDF_BASE64, MAX_BROWSER_PDF_BYTES, MAX_BROWSER_PDF_PAGES, type BrowserCapturedPdf } from './browser-direct.ts';
import { extForMediaType, saveBase64ImageNoReplace } from './media.ts';
import type { ImageRef } from './protocol.ts';
import type { ThreadStore } from './store.ts';

export { MAX_BROWSER_PDF_BASE64, MAX_BROWSER_PDF_BYTES, MAX_BROWSER_PDF_PAGES };
export type { BrowserCapturedPdf };

const SAFE_THREAD = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_REQUEST = /^[A-Za-z0-9_-]{1,128}$/;
const SAFE_TAB = /^tab-[a-f0-9]+-[0-9]+$/;
const PDF_HEADER = Buffer.from('%PDF-', 'ascii');
const PDF_EOF = Buffer.from('%%EOF', 'ascii');
const PDF_PAGE = Buffer.from('/Page', 'ascii');

export type BrowserPdfScope = {
  threadId: string;
  requestId: string;
  tabId: string;
  deadline: number;
  signal?: AbortSignal;
  isCurrent: () => boolean;
};

export type BrowserPdfReservation = (bytes: number) => ((actualBytes: number) => void) | void;

export type BrowserPdfSaveResult =
  | { status: 'saved'; artifact: BrowserPdfArtifact }
  | { status: 'not_executed'; reason: string }
  | { status: 'incomplete'; reason: string };

/** Opaque public artifact; its file ref is private and non-enumerable. */
export class BrowserPdfArtifact {
  readonly id: string;
  readonly threadId: string;
  readonly mediaType = 'application/pdf' as const;
  readonly bytes: number;
  readonly pages: number;
  readonly #file: ImageRef;

  constructor(id: string, threadId: string, bytes: number, pages: number, file: ImageRef) {
    this.id = id;
    this.threadId = threadId;
    this.bytes = bytes;
    this.pages = pages;
    this.#file = file;
  }

  /** Runner-internal only. Never put this on a tool result or the wire. */
  runnerFileRef(): ImageRef {
    return { ...this.#file };
  }
}

type ValidatedPdf = { bytes: Buffer; pages: number; sha: string };

function scopeFailure(scope: BrowserPdfScope): { ok: true } | { ok: false; reason: string } {
  if (!scope || typeof scope !== 'object') return { ok: false, reason: 'The Browser PDF has no request scope.' };
  if (typeof scope.threadId !== 'string' || !SAFE_THREAD.test(scope.threadId)) {
    return { ok: false, reason: 'The Browser PDF has no valid conversation.' };
  }
  if (typeof scope.requestId !== 'string' || !SAFE_REQUEST.test(scope.requestId)) {
    return { ok: false, reason: 'The Browser PDF has no valid request.' };
  }
  if (typeof scope.tabId !== 'string' || !SAFE_TAB.test(scope.tabId)) {
    return { ok: false, reason: 'The Browser PDF has no valid tab.' };
  }
  if (!Number.isFinite(scope.deadline)) return { ok: false, reason: 'The Browser PDF has no valid deadline.' };
  if (Date.now() >= scope.deadline) {
    return { ok: false, reason: 'The Browser PDF expired before it was saved.' };
  }
  if (scope.signal?.aborted) return { ok: false, reason: 'The Browser PDF was cancelled.' };
  if (typeof scope.isCurrent !== 'function') {
    return { ok: false, reason: 'The Browser PDF has no current-page check.' };
  }
  try {
    if (!scope.isCurrent()) {
      return { ok: false, reason: 'The Browser PDF is no longer the same conversation request.' };
    }
  } catch {
    return { ok: false, reason: 'The Browser PDF is no longer the same conversation request.' };
  }
  return { ok: true };
}

function countPageObjects(data: Buffer): number {
  let count = 0;
  let at = 0;
  while (at < data.length) {
    const found = data.indexOf('/Type', at);
    if (found < 0) break;
    at = found + 5;
    let cursor = at;
    while (cursor < data.length && (data[cursor] === 0x20 || data[cursor] === 0x0a || data[cursor] === 0x0d || data[cursor] === 0x09)) cursor++;
    if (!data.subarray(cursor, cursor + PDF_PAGE.length).equals(PDF_PAGE)) continue;
    cursor += PDF_PAGE.length;
    if (cursor < data.length && /[A-Za-z0-9]/.test(String.fromCharCode(data[cursor]!))) continue;
    count++;
  }
  return count;
}

function maxPdfCount(data: Buffer): number {
  let greatest = 0;
  let at = 0;
  while (at < data.length) {
    const found = data.indexOf('/Count', at);
    if (found < 0) break;
    at = found + 6;
    let cursor = at;
    while (cursor < data.length && (data[cursor] === 0x20 || data[cursor] === 0x0a || data[cursor] === 0x0d || data[cursor] === 0x09)) cursor++;
    let end = cursor;
    while (end < data.length && data[end]! >= 0x30 && data[end]! <= 0x39) end++;
    if (end > cursor) greatest = Math.max(greatest, Number(data.toString('ascii', cursor, end)));
  }
  return greatest;
}

function pdfPages(data: Buffer): number | null {
  if (data.length < 16 || !data.subarray(0, PDF_HEADER.length).equals(PDF_HEADER)) return null;
  if (data[5]! < 0x30 || data[5]! > 0x39 || data[6] !== 0x2e) return null;
  let end = data.length;
  while (end > 0 && (data[end - 1] === 0x20 || data[end - 1] === 0x0a || data[end - 1] === 0x0d || data[end - 1] === 0x09)) end--;
  if (end < PDF_EOF.length || !data.subarray(end - PDF_EOF.length, end).equals(PDF_EOF)) return null;
  const direct = countPageObjects(data);
  const pages = direct > 0 ? direct : maxPdfCount(data);
  return pages >= 1 && pages <= MAX_BROWSER_PDF_PAGES ? pages : null;
}

function validatePdf(pdf: BrowserCapturedPdf): ValidatedPdf | string {
  if (!pdf || typeof pdf !== 'object') return 'The Browser PDF was missing.';
  if (pdf.mimeType !== 'application/pdf') return 'The Browser PDF had the wrong media type.';
  if (typeof pdf.data !== 'string' || pdf.data.length > MAX_BROWSER_PDF_BASE64) {
    return 'The Browser PDF was too large.';
  }
  if (!Number.isSafeInteger(pdf.bytes) || pdf.bytes <= 0 || pdf.bytes > MAX_BROWSER_PDF_BYTES) {
    return 'The Browser PDF had an invalid byte count.';
  }
  if (!Number.isSafeInteger(pdf.pages) || pdf.pages <= 0 || pdf.pages > MAX_BROWSER_PDF_PAGES) {
    return 'The Browser PDF had an invalid page count.';
  }
  let expected: number;
  try {
    expected = base64Bytes(pdf.data, MAX_BROWSER_PDF_BYTES);
  } catch {
    return 'The Browser PDF was not valid bounded base64.';
  }
  const bytes = Buffer.from(pdf.data, 'base64');
  if (bytes.length !== expected || bytes.length !== pdf.bytes || bytes.length > MAX_BROWSER_PDF_BYTES) {
    return 'The Browser PDF did not have its exact byte count.';
  }
  const pages = pdfPages(bytes);
  if (pages === null || pages !== pdf.pages) return 'The Browser PDF did not match its page metadata.';
  return { bytes, pages, sha: crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 10) };
}

function validateRoot(root: string): string | null {
  try {
    const stat = fs.lstatSync(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    // ThreadStore creates older and current media directories with the
    // process umask. Permit traversal of an owner-controlled legacy root;
    // only the owner may replace a name, and every PDF file itself is 0600.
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

function readExactPdf(file: string, root: string, expected: Buffer, pages: number): ImageRef | null {
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) return null;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) return null;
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
    if (!got.equals(expected) || pdfPages(got) !== pages) return null;
    return { path: real, mediaType: 'application/pdf' };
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
    if (!identity || stat.dev !== identity.dev || stat.ino !== identity.ino) return;
    if (path.dirname(fs.realpathSync(file)) !== root) return;
    fs.rmSync(file, { force: true });
  } catch {
    // Already gone or not ours.
  }
}

const ARTIFACT_ID = /^browser-pdf-([0-9a-f]{10})$/;

export type BrowserPdfArtifactFacts = {
  id: string;
  mediaType: 'application/pdf';
  bytes: number;
  pages: number;
};

export type BrowserPdfArtifactRead =
  | { status: 'done'; artifact: BrowserPdfArtifactFacts }
  | { status: 'not_executed'; reason: string };

/**
 * Read a PDF artifact's facts back by its opaque ID, from this conversation's
 * existing media root only. The file is read and validated again: it must hash
 * to the ID, be a private ordinary file, and still have the PDF header, final
 * %%EOF and page count. Its bytes are never returned to a caller.
 */
export function readBrowserPdfArtifact(options: {
  store: Pick<ThreadStore, 'mediaDir'>;
  threadId: string;
  id: string;
  signal?: AbortSignal;
}): BrowserPdfArtifactRead {
  if (!options || typeof options !== 'object') {
    return { status: 'not_executed', reason: 'The Browser PDF artifact read had no request.' };
  }
  if (options.signal?.aborted) return { status: 'not_executed', reason: 'The Browser PDF artifact read was cancelled.' };
  if (typeof options.threadId !== 'string' || !SAFE_THREAD.test(options.threadId)) {
    return { status: 'not_executed', reason: 'The Browser PDF artifact read has no valid conversation.' };
  }
  const match = typeof options.id === 'string' ? ARTIFACT_ID.exec(options.id) : null;
  if (!match) return { status: 'not_executed', reason: 'That is not a Browser PDF artifact ID.' };
  const sha = match[1]!;
  const root = rootPath(options.store, options.threadId);
  const realRoot = root ? validateRoot(root) : null;
  if (!realRoot) return { status: 'not_executed', reason: 'The conversation has no private media root.' };
  const file = path.join(realRoot, `browser-pdf-${sha}.pdf`);
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      return { status: 'not_executed', reason: 'The Browser PDF artifact is not an ordinary file.' };
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      return { status: 'not_executed', reason: 'The Browser PDF artifact is not owned by this Runner.' };
    }
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
      return { status: 'not_executed', reason: 'The Browser PDF artifact is not private.' };
    }
    if (stat.size <= 0 || stat.size > MAX_BROWSER_PDF_BYTES) {
      return { status: 'not_executed', reason: 'The Browser PDF artifact has an invalid size.' };
    }
    const real = fs.realpathSync(file);
    if (path.dirname(real) !== realRoot) {
      return { status: 'not_executed', reason: 'The Browser PDF artifact is outside this conversation.' };
    }
    const fd = fs.openSync(real, fs.constants.O_RDONLY
      | (fs.constants.O_NOFOLLOW ?? 0)
      | (fs.constants.O_NONBLOCK ?? 0));
    let bytes: Buffer;
    try {
      const opened = fs.fstatSync(fd);
      if (!opened.isFile() || opened.size !== stat.size) {
        return { status: 'not_executed', reason: 'The Browser PDF artifact changed while it was read.' };
      }
      bytes = Buffer.alloc(opened.size);
      let at = 0;
      while (at < bytes.length) {
        const n = fs.readSync(fd, bytes, at, bytes.length - at, at);
        if (n <= 0) return { status: 'not_executed', reason: 'The Browser PDF artifact was incomplete.' };
        at += n;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (options.signal?.aborted) return { status: 'not_executed', reason: 'The Browser PDF artifact read was cancelled.' };
    if (crypto.createHash('sha1').update(bytes).digest('hex').slice(0, 10) !== sha) {
      return { status: 'not_executed', reason: 'The Browser PDF artifact did not match its ID.' };
    }
    const pages = pdfPages(bytes);
    if (pages === null) return { status: 'not_executed', reason: 'The Browser PDF artifact was not a complete PDF.' };
    return {
      status: 'done',
      artifact: {
        id: `browser-pdf-${sha}`,
        mediaType: 'application/pdf',
        bytes: bytes.length,
        pages,
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { status: 'not_executed', reason: 'No Browser PDF artifact with that ID is in this conversation.' };
    }
    return { status: 'not_executed', reason: 'The Browser PDF artifact could not be read.' };
  }
}

export function saveBrowserPdfArtifact(options: {
  store: Pick<ThreadStore, 'mediaDir'>;
  scope: BrowserPdfScope;
  pdf: BrowserCapturedPdf;
  reserve: BrowserPdfReservation;
}): BrowserPdfSaveResult {
  if (!options || typeof options !== 'object') {
    return { status: 'not_executed', reason: 'The Browser PDF save had no request.' };
  }
  const initialScope = scopeFailure(options.scope);
  if (!initialScope.ok) return { status: 'not_executed', reason: initialScope.reason };
  const pdf = validatePdf(options.pdf);
  if (typeof pdf === 'string') return { status: 'not_executed', reason: pdf };

  const root = rootPath(options.store, options.scope.threadId);
  if (!root) return { status: 'not_executed', reason: 'The conversation has no safe media root.' };
  const artifactId = `browser-pdf-${pdf.sha}`;
  const expectedName = `browser-pdf-${pdf.sha}.${extForMediaType('application/pdf')}`;
  const expectedPath = path.join(root, expectedName);

  const replayRoot = validateRoot(root);
  if (replayRoot) {
    const replay = readExactPdf(expectedPath, replayRoot, pdf.bytes, pdf.pages);
    if (replay) {
      const current = scopeFailure(options.scope);
      if (!current.ok) return { status: 'not_executed', reason: current.reason };
      return {
        status: 'saved',
        artifact: new BrowserPdfArtifact(artifactId, options.scope.threadId, pdf.bytes.length, pdf.pages, replay),
      };
    }
    if (fs.lstatSync(expectedPath, { throwIfNoEntry: false })) {
      return { status: 'not_executed', reason: 'The conversation already has a different PDF under this name.' };
    }
  }

  const beforeWrite = scopeFailure(options.scope);
  if (!beforeWrite.ok) return { status: 'not_executed', reason: beforeWrite.reason };
  if (typeof options.reserve !== 'function') {
    return { status: 'not_executed', reason: 'The Browser PDF was not reserved against the media quota.' };
  }
  const realRoot = ensureRoot(root);
  if (!realRoot) return { status: 'not_executed', reason: 'The conversation has no safe media root.' };
  const writePath = path.join(realRoot, expectedName);
  const raced = readExactPdf(writePath, realRoot, pdf.bytes, pdf.pages);
  if (raced) {
    const current = scopeFailure(options.scope);
    if (!current.ok) return { status: 'not_executed', reason: current.reason };
    return {
      status: 'saved',
      artifact: new BrowserPdfArtifact(artifactId, options.scope.threadId, pdf.bytes.length, pdf.pages, raced),
    };
  }
  if (fs.lstatSync(writePath, { throwIfNoEntry: false })) {
    return { status: 'not_executed', reason: 'The conversation media name is occupied by different bytes.' };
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
      return false;
    }
  };

  try {
    const published = saveBase64ImageNoReplace(realRoot, options.pdf.data, 'application/pdf', 'browser-pdf', {
      maxBytes: MAX_BROWSER_PDF_BYTES,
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
      return { status: 'incomplete', reason: 'The Browser PDF was written under an unexpected conversation name.' };
    }
    const checked = readExactPdf(writePath, realRoot, pdf.bytes, pdf.pages);
    if (!checked) {
      if (created) cleanupCreated(writePath, realRoot, identity);
      settleQuota(0);
      return { status: 'incomplete', reason: 'The Browser PDF was not complete after it was written.' };
    }
    const afterWrite = scopeFailure(options.scope);
    if (!afterWrite.ok) {
      if (created) cleanupCreated(writePath, realRoot, identity);
      settleQuota(0);
      return { status: 'incomplete', reason: afterWrite.reason };
    }
    if (!settleQuota(created ? pdf.bytes.length : 0)) {
      if (created) cleanupCreated(writePath, realRoot, identity);
      return { status: 'incomplete', reason: 'The Browser PDF was saved but its quota adjustment failed.' };
    }
    return {
      status: 'saved',
      artifact: new BrowserPdfArtifact(artifactId, options.scope.threadId, pdf.bytes.length, pdf.pages, checked),
    };
  } catch {
    if (created) cleanupCreated(writePath, realRoot, identity);
    settleQuota(0);
    if (cancelledBeforeWrite) {
      return { status: 'not_executed', reason: 'The Browser PDF changed before it was saved.' };
    }
    if (!reserved) {
      return { status: 'not_executed', reason: 'The conversation has no room for this Browser PDF.' };
    }
    return { status: 'incomplete', reason: 'The Browser PDF was not saved completely.' };
  }
}

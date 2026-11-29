// The Runner-side private PDF artifact seam: exact bounded PDF bytes from
// the authenticated desktop request, written through the existing media
// helper into one conversation's media root, with an opaque path-free result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../helpers/fakes.ts';
import {
  MAX_BROWSER_PDF_BYTES,
  readBrowserPdfArtifact,
  saveBrowserPdfArtifact,
  type BrowserCapturedPdf,
} from '../../src/browser-pdf-artifacts.ts';
import type { BrowserPdfScope } from '../../src/browser-pdf-artifacts.ts';

const threadId = 't-1';
const tabId = 'tab-abc123-1';

function storeFor(home: string) {
  return { mediaDir: (id: string) => path.join(home, 'threads', id, 'media') };
}

function scope(overrides: Partial<BrowserPdfScope> = {}): BrowserPdfScope {
  return {
    threadId,
    requestId: 'req-1',
    tabId,
    deadline: Date.now() + 60_000,
    isCurrent: () => true,
    ...overrides,
  };
}

function makePdf(pages = 2, padding = 0): Buffer {
  const objects: string[] = [
    '%PDF-1.4',
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj',
    `2 0 obj\n<< /Type /Pages /Kids [] /Count ${pages} >>\nendobj`,
    '3 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj',
  ];
  for (let i = 0; i < pages; i += 1) {
    objects.push(`${4 + i} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj`);
  }
  return Buffer.from(`${objects.join('\n')}\n${' '.repeat(padding)}trailer\n<< /Root 1 0 R >>\n%%EOF\n`);
}

function pdf(bytes = makePdf(), pages = 2): BrowserCapturedPdf {
  return { data: bytes.toString('base64'), mimeType: 'application/pdf', bytes: bytes.length, pages };
}

function reservation(log: { reserved?: number; adjusted: number[] }) {
  return (bytes: number) => {
    log.reserved = bytes;
    return (actualBytes: number) => log.adjusted.push(actualBytes);
  };
}

test('a bounded PDF is saved once under the conversation root and comes back opaque', () => {
  const home = tmpDir('tb-browser-pdf-');
  const bytes = makePdf(2);
  const log: { reserved?: number; adjusted: number[] } = { adjusted: [] };
  const result = saveBrowserPdfArtifact({
    store: storeFor(home), scope: scope(), pdf: pdf(bytes), reserve: reservation(log),
  });
  assert.equal(result.status, 'saved');
  if (result.status !== 'saved') return;
  const root = path.join(home, 'threads', threadId, 'media');
  const internal = result.artifact.runnerFileRef();
  assert.equal(result.artifact.threadId, threadId);
  assert.equal(result.artifact.mediaType, 'application/pdf');
  assert.equal(result.artifact.bytes, bytes.length);
  assert.equal(result.artifact.pages, 2);
  assert.match(result.artifact.id, /^browser-pdf-[0-9a-f]{10}$/);
  assert.equal(path.dirname(internal.path), root);
  assert.ok(fs.readFileSync(internal.path).equals(bytes));
  assert.equal(log.reserved, bytes.length);
  assert.deepEqual(log.adjusted, [bytes.length]);
  assert.deepEqual(fs.readdirSync(root), [path.basename(internal.path)]);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(root).mode & 0o077, 0, 'the conversation root stays private');
    assert.equal(fs.statSync(internal.path).mode & 0o077, 0, 'the PDF stays private');
  }
  const wire = JSON.stringify(result.artifact);
  assert.ok(!wire.includes(home));
  assert.ok(!wire.includes(root));
  assert.ok(!wire.includes('path'));
  assert.ok(!wire.includes('data'));
});

test('the same PDF replayed in the same conversation reuses the file without another reservation', () => {
  const home = tmpDir('tb-browser-pdf-');
  const bytes = makePdf(1);
  const first = saveBrowserPdfArtifact({
    store: storeFor(home), scope: scope(), pdf: pdf(bytes, 1), reserve: reservation({ adjusted: [] }),
  });
  assert.equal(first.status, 'saved');
  if (first.status !== 'saved') return;
  let reservedAgain = false;
  const second = saveBrowserPdfArtifact({
    store: storeFor(home), scope: scope(), pdf: pdf(bytes, 1),
    reserve: () => { reservedAgain = true; return () => {}; },
  });
  assert.equal(second.status, 'saved');
  if (second.status !== 'saved') return;
  assert.equal(second.artifact.id, first.artifact.id);
  assert.equal(second.artifact.runnerFileRef().path, first.artifact.runnerFileRef().path);
  assert.equal(reservedAgain, false);
});

test('a saved PDF is reusable by opaque ID without returning bytes', () => {
  const home = tmpDir('tb-browser-pdf-');
  const bytes = makePdf(2);
  const saved = saveBrowserPdfArtifact({
    store: storeFor(home), scope: scope(), pdf: pdf(bytes), reserve: () => () => {},
  });
  assert.equal(saved.status, 'saved');
  if (saved.status !== 'saved') return;
  const root = path.join(home, 'threads', threadId, 'media');
  const before = fs.readdirSync(root);

  const read = readBrowserPdfArtifact({ store: storeFor(home), threadId, id: saved.artifact.id });
  assert.equal(read.status, 'done');
  if (read.status !== 'done') return;
  assert.deepEqual(read.artifact, {
    id: saved.artifact.id,
    mediaType: 'application/pdf',
    bytes: bytes.length,
    pages: 2,
  });
  assert.deepEqual(fs.readdirSync(root), before, 'reading a PDF artifact writes nothing');

  const other = readBrowserPdfArtifact({ store: storeFor(home), threadId: 't-2', id: saved.artifact.id });
  assert.equal(other.status, 'not_executed', 'another conversation cannot read it');
  const pathId = readBrowserPdfArtifact({ store: storeFor(home), threadId, id: `../${saved.artifact.id}` });
  assert.equal(pathId.status, 'not_executed');

  fs.writeFileSync(path.join(root, path.basename(saved.artifact.runnerFileRef().path)), Buffer.alloc(bytes.length, 7));
  const tampered = readBrowserPdfArtifact({ store: storeFor(home), threadId, id: saved.artifact.id });
  assert.equal(tampered.status, 'not_executed', 'the bytes must still match the ID');
});

test('wrong scope, cancellation and expiry write nothing', () => {
  const home = tmpDir('tb-browser-pdf-');
  const cases = [
    scope({ isCurrent: () => false }),
    scope({ signal: AbortSignal.abort() }),
    scope({ deadline: Date.now() - 1 }),
    scope({ threadId: '../other' }),
    scope({ tabId: 'not-a-tab' }),
    scope({ isCurrent: () => { throw new Error('gone'); } }),
  ];
  for (const current of cases) {
    let reserved = false;
    const result = saveBrowserPdfArtifact({
      store: storeFor(home), scope: current, pdf: pdf(),
      reserve: () => { reserved = true; return () => {}; },
    });
    assert.equal(result.status, 'not_executed');
    assert.equal(reserved, false, 'nothing reserved before a wrong-scope refusal');
    assert.equal(fs.existsSync(path.join(home, 'threads')), false, 'nothing created');
  }
});

test('invalid header, tail, byte count and page metadata write nothing', () => {
  const home = tmpDir('tb-browser-pdf-');
  const bytes = makePdf(2);
  const cases: BrowserCapturedPdf[] = [
    { ...pdf(bytes), data: Buffer.from('not a pdf').toString('base64'), bytes: 9, pages: 1 },
    { ...pdf(bytes), data: bytes.subarray(0, bytes.length - 5).toString('base64'), bytes: bytes.length - 5, pages: 2 },
    { ...pdf(bytes), bytes: bytes.length - 1 },
    { ...pdf(bytes), pages: 3 },
    { ...pdf(bytes), mimeType: 'text/plain' as 'application/pdf' },
    { ...pdf(bytes), data: '!!!!' },
  ];
  for (const candidate of cases) {
    let reserved = false;
    const result = saveBrowserPdfArtifact({
      store: storeFor(home), scope: scope(), pdf: candidate,
      reserve: () => { reserved = true; return () => {}; },
    });
    assert.equal(result.status, 'not_executed', JSON.stringify(candidate).slice(0, 120));
    assert.equal(reserved, false, 'invalid bytes are refused before a reservation');
    assert.deepEqual(fs.existsSync(path.join(home, 'threads')) ? fs.readdirSync(path.join(home, 'threads')) : [], []);
  }
  const tooBig = pdf(Buffer.concat([makePdf(1), Buffer.alloc(MAX_BROWSER_PDF_BYTES)]), 1);
  assert.equal(saveBrowserPdfArtifact({
    store: storeFor(home), scope: scope(), pdf: tooBig, reserve: reservation({ adjusted: [] }),
  }).status, 'not_executed');
});

test('a cancellation while reserving releases the reservation and leaves no file', () => {
  const home = tmpDir('tb-browser-pdf-');
  let current = true;
  const log: { reserved?: number; adjusted: number[] } = { adjusted: [] };
  const result = saveBrowserPdfArtifact({
    store: storeFor(home),
    scope: scope({ isCurrent: () => current }),
    pdf: pdf(),
    reserve: (bytes) => {
      log.reserved = bytes;
      current = false;
      return (actual) => log.adjusted.push(actual);
    },
  });
  assert.equal(result.status, 'not_executed');
  const root = path.join(home, 'threads', threadId, 'media');
  assert.deepEqual(fs.existsSync(root) ? fs.readdirSync(root) : [], []);
  assert.deepEqual(log.adjusted, [0]);
});

test('a deadline crossing after the write rolls back the file and quota once', () => {
  const home = tmpDir('tb-browser-pdf-');
  let checks = 0;
  const log: { reserved?: number; adjusted: number[] } = { adjusted: [] };
  const result = saveBrowserPdfArtifact({
    store: storeFor(home),
    scope: scope({
      isCurrent: () => {
        checks++;
        return checks < 4;
      },
    }),
    pdf: pdf(),
    reserve: (bytes) => {
      log.reserved = bytes;
      return (actual) => log.adjusted.push(actual);
    },
  });
  assert.equal(result.status, 'incomplete');
  const root = path.join(home, 'threads', threadId, 'media');
  assert.deepEqual(fs.readdirSync(root), []);
  assert.deepEqual(log.adjusted, [0]);
  assert.equal(checks, 4);
});

test('a legacy owner-controlled media root still saves PDFs with owner-only file permissions', { skip: process.platform === 'win32' }, () => {
  const home = tmpDir('tb-browser-pdf-');
  const root = path.join(home, 'threads', threadId, 'media');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o755);
  const result = saveBrowserPdfArtifact({
    store: storeFor(home), scope: scope(), pdf: pdf(), reserve: reservation({ adjusted: [] }),
  });
  assert.equal(result.status, 'saved');
  const [name] = fs.readdirSync(root);
  assert.ok(name);
  assert.equal(fs.statSync(path.join(root, name)).mode & 0o777, 0o600);
  assert.equal(fs.statSync(root).mode & 0o777, 0o755);
});

test('a writable-by-others or symlinked conversation root is refused before writing', { skip: process.platform === 'win32' }, () => {
  const home = tmpDir('tb-browser-pdf-');
  const root = path.join(home, 'threads', threadId, 'media');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  fs.chmodSync(root, 0o775);
  const publicResult = saveBrowserPdfArtifact({
    store: storeFor(home), scope: scope(), pdf: pdf(), reserve: reservation({ adjusted: [] }),
  });
  assert.equal(publicResult.status, 'not_executed');
  assert.deepEqual(fs.readdirSync(root), []);

  const real = path.join(home, 'real-media');
  fs.mkdirSync(real, { recursive: true, mode: 0o700 });
  fs.rmSync(root, { recursive: true, force: true });
  fs.symlinkSync(real, root);
  const linkResult = saveBrowserPdfArtifact({
    store: storeFor(home), scope: scope(), pdf: pdf(), reserve: reservation({ adjusted: [] }),
  });
  assert.equal(linkResult.status, 'not_executed');
  assert.deepEqual(fs.readdirSync(real), []);
});

test('a quota refusal writes nothing and returns no artifact', () => {
  const home = tmpDir('tb-browser-pdf-');
  const result = saveBrowserPdfArtifact({
    store: storeFor(home), scope: scope(), pdf: pdf(),
    reserve: () => { throw new Error('This thread has added its pictures for today'); },
  });
  assert.equal(result.status, 'not_executed');
  const root = path.join(home, 'threads', threadId, 'media');
  assert.deepEqual(fs.existsSync(root) ? fs.readdirSync(root) : [], []);
});

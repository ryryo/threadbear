// Direct control belongs to the thread's own runner. This module binds each
// command and response to a single verified desktop WebSocket.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { MAX_BROWSER_IMAGE_EDGE, type BrowserCapturedImage } from './browser-image-artifacts.ts';
import type {
  BrowserActCommand, BrowserCapturedPdf, BrowserCommand, BrowserDownloadMediaType, BrowserDownloadSave,
  BrowserImageSave, BrowserPdfSave, BrowserReadCommand, BrowserResult,
} from './browser-direct-types.ts';

// The wire shapes live in browser-direct-types.ts, written out by hand with no
// package imports so the features typecheck needn't resolve zod; the schemas
// below validate them at runtime, and the checks at the end of the schema
// block pin the two together. Re-exported here so runner files import one place.
export type {
  BrowserActCommand, BrowserCapturedPdf, BrowserCommand, BrowserDownloadMediaType, BrowserDownloadSave,
  BrowserImageSave, BrowserPdfSave, BrowserReadCommand, BrowserResult, BrowserSaved,
} from './browser-direct-types.ts';
export type {
  BrowserCaptureClip, BrowserCaptureFormat, BrowserCapturedImageData, BrowserElementInspection,
  BrowserEnvironmentSetting, BrowserHistoryOperation, BrowserPointerKind, BrowserPointerModifiers,
  BrowserWaitCondition,
} from './browser-direct-types.ts';

const REQUEST_MS = 12_000;
const OPEN_REQUEST_MS = 70_000;
const FULL_CAPTURE_REQUEST_MS = 60_000;
const PDF_REQUEST_MS = 60_000;
export const browserDirectOperations = ['open_wait', 'history', 'observe', 'wait', 'form_input', 'capture', 'capture_full_page', 'capture_pdf', 'diagnostics', 'dialog', 'environment', 'inspect_elements', 'highlight', 'isolated_profile', 'native_pointer', 'insert_text', 'named_profiles', 'file_offer', 'download'] as const;
export type BrowserDirectOperation = typeof browserDirectOperations[number];

export function readBrowserDirectOperations(value: unknown): ReadonlySet<BrowserDirectOperation> {
  const known = new Set<BrowserDirectOperation>();
  if (Array.isArray(value)) {
    for (const operation of browserDirectOperations) {
      if (value.includes(operation)) known.add(operation);
    }
  }
  return known;
}

const IMAGE_LIMIT = 2 * 1024 * 1024;
export const MAX_BROWSER_PDF_BYTES = 16 * 1024 * 1024;
export const MAX_BROWSER_PDF_BASE64 = Math.ceil(MAX_BROWSER_PDF_BYTES / 3) * 4 + 4;
export const MAX_BROWSER_PDF_PAGES = 10_000;
const MAX_IN_FLIGHT = 24;
const tab = z.string().regex(/^tab-[a-f0-9]+-[0-9]+$/).max(80);
const profileId = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).refine(id => id !== '.' && id !== '..');
const profileLabel = z.string().min(1).max(48).refine(
  label => label === label.trim() && Buffer.byteLength(label, 'utf8') <= 48 && !/\p{Cc}/u.test(label),
  'Use a brief profile name without surrounding space or control characters.',
);
const namedProfile = z.strictObject({ id: profileId, label: profileLabel });
const ref = z.string().regex(/^[a-f0-9-]+:[0-9]+$/).max(80);
const frameRef = z.string().regex(/^frame-[0-9]+$/).max(40);
const downloadId = z.string().regex(/^[0-9a-f]{1,16}$/).max(16);
const downloadArtifactId = z.string().regex(/^browser-dl-[0-9a-f]{16}$/);
const savedDownloadArtifactId = z.string().regex(/^browser-download-[0-9a-f]{10}$/);
export const MAX_BROWSER_DOWNLOAD_BYTES = 16 * 1024 * 1024;
export const MAX_BROWSER_DOWNLOAD_BASE64 = Math.ceil(MAX_BROWSER_DOWNLOAD_BYTES / 3) * 4 + 4;
export const browserDownloadMediaType = z.enum([
  'application/octet-stream', 'application/pdf', 'application/zip', 'application/gzip',
  'application/json', 'application/xml', 'text/plain', 'text/csv', 'text/xml',
  'image/png', 'image/jpeg', 'image/gif', 'image/webp',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.apple.pages', 'application/vnd.apple.numbers', 'application/vnd.apple.keynote',
]);
const browserMediaType = z.string().max(128).regex(/^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/i);
const dialogId = z.string().regex(/^dialog-[0-9]+-[0-9]+-[0-9]+$/).max(80);
const devServerId = z.string().regex(/^srv_[a-f0-9]{24}$/);
const scrollDistance = z.number().int().min(-3000).max(3000);
export const browserPointerKind = z.enum(['click', 'hover', 'wheel']);
export const browserPointerModifiers = z.array(z.enum(['alt', 'control', 'meta', 'shift'])).max(4);
const pointerCoordinate = z.number().min(0).max(16384).optional();
const nativePointer = z.strictObject({
  action: z.literal('native_pointer'), tab, kind: browserPointerKind,
  ref: ref.optional(), x: pointerCoordinate, y: pointerCoordinate,
  button: z.literal('left').optional(), count: z.number().int().min(1).max(3).optional(),
  modifiers: browserPointerModifiers.optional(),
  deltaX: z.number().min(-3000).max(3000).optional(),
  deltaY: z.number().min(-3000).max(3000).optional(),
}).refine(pointer => pointer.ref === undefined
  ? pointer.x !== undefined && pointer.y !== undefined
  : pointer.x === undefined && pointer.y === undefined, 'Provide one element reference or both viewport coordinates.')
  .refine(pointer => {
    const wheel = Boolean(pointer.deltaX || pointer.deltaY);
    if (pointer.kind === 'click') return !wheel && !pointer.modifiers?.includes('control');
    return pointer.button === undefined && pointer.count === undefined && wheel === (pointer.kind === 'wheel');
  }, 'Use left click without Control, hover, or a nonzero wheel movement.');
const committedText = z.string().min(1).max(8000).refine(
  text => Array.from(text).length <= 4000 && !/\p{Cc}/u.test(text.replace(/[\r\n]/g, '')),
  'Insert up to 4,000 characters without control characters apart from line breaks.',
);
const insertText = z.strictObject({
  action: z.literal('insert_text'), tab, ref, text: committedText,
});
const fileOffer = z.strictObject({
  action: z.literal('file_offer'), tab, ref,
});
const elementDepth = z.number().int().min(0).max(12).optional();
const openShadow = z.boolean().optional();
export const browserElementInspection = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('tree'), scopeRef: ref.optional(), frameRef: frameRef.optional(), depth: elementDepth, openShadow }),
  z.strictObject({ operation: z.literal('locate'), scopeRef: ref.optional(), depth: elementDepth, openShadow,
    role: z.string().trim().min(1).max(64).optional(), name: z.string().trim().min(1).max(200).optional() })
    .refine(query => query.role !== undefined || query.name !== undefined, 'Specify a role or name.'),
  z.strictObject({ operation: z.literal('get'), ref, openShadow,
    what: z.enum(['role', 'name', 'text', 'value', 'tag', 'type', 'box', 'attr', 'checked', 'selected',
      'expanded', 'enabled', 'visible', 'editable', 'readonly', 'focused', 'inviewport']),
    attribute: z.string().max(40).optional() })
    .refine(query => (query.what === 'attr') === (query.attribute !== undefined), 'Only attribute reads take an attribute.'),
  z.strictObject({ operation: z.literal('is'), ref, openShadow,
    what: z.enum(['attached', 'detached', 'visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked',
      'selected', 'expanded', 'collapsed', 'editable', 'readonly', 'focused', 'inviewport', 'empty', 'private', 'open-shadow']) }),
  z.strictObject({ operation: z.literal('frames') }),
]);
export const browserHistoryOperation = z.enum(['back', 'forward', 'reload', 'reload_without_cache', 'stop']);
export const browserWaitCondition = z.enum(['ready', 'url', 'text', 'element']);
const emulatedDimension = z.number().int().min(240).max(3840);
export const browserEnvironmentSetting = z.discriminatedUnion('setting', [
  z.strictObject({ setting: z.literal('viewport'), width: emulatedDimension, height: emulatedDimension,
    deviceScaleFactor: z.number().min(0.1).max(10).optional(), mobile: z.boolean().optional(), touch: z.boolean().optional() }),
  z.strictObject({ setting: z.literal('reset_viewport') }),
  z.strictObject({ setting: z.literal('preset'), preset: z.enum(['mobile-s', 'mobile-m', 'mobile-l', 'tablet', 'laptop', 'laptop-l', 'desktop']) }),
  z.strictObject({ setting: z.literal('media'), color_scheme: z.enum(['light', 'dark', 'system']).optional(),
    reduced_motion: z.enum(['reduce', 'no-preference', 'system']).optional() }),
  z.strictObject({ setting: z.literal('offline'), offline: z.boolean() }),
  z.strictObject({ setting: z.literal('geolocation'), latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180), accuracy: z.number().min(0).optional() }),
  z.strictObject({ setting: z.literal('reset_geolocation') }),
  z.strictObject({ setting: z.literal('zoom'), factor: z.number().min(0.1).max(10) }),
  z.strictObject({ setting: z.literal('reset_zoom') }),
]);
export const browserCaptureFormat = z.enum(['png', 'jpeg']);
export const browserCaptureClip = z.strictObject({
  x: z.number().min(0).max(8192), y: z.number().min(0).max(8192),
  width: z.number().positive().max(8192), height: z.number().positive().max(8192),
});
const url = z.string().max(3000).refine((value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}, 'Use an HTTP or HTTPS URL without credentials.');
// An opaque Browser artifact already saved in this conversation. The
// id is content-addressed and never a filename or path; the artifact
// readers derive and validate the name under this conversation's own media
// root. A PDF has no image to re-read, so it returns its facts only.
const browserArtifactId = z.string().regex(/^browser(?:-pdf|-download)?-[0-9a-f]{10}$/);

export const browserRead = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('profiles') }),
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('dev_servers') }),
  z.strictObject({ action: z.literal('snapshot'), tab }),
  z.strictObject({ action: z.literal('observe'), tab }),
  z.strictObject({ action: z.literal('inspect_elements'), tab, options: browserElementInspection }),
  z.strictObject({ action: z.literal('diagnostics'), tab }),
  z.strictObject({ action: z.literal('download_status'), tab, download: downloadId }),
  z.strictObject({ action: z.literal('dialog'), tab }),
  z.strictObject({
    action: z.literal('wait'), tab, condition: browserWaitCondition,
    query: z.string().trim().min(1).max(200).optional(),
    timeoutMs: z.number().int().min(100).max(9000).optional(),
  }).refine(command => (command.query === undefined) === (command.condition === 'ready'),
    'Only waits for URL, text, or an element take a query.'),
  z.strictObject({ action: z.literal('screenshot'), tab }),
  z.strictObject({ action: z.literal('capture'), tab, format: browserCaptureFormat, clip: browserCaptureClip.optional() }),
  z.strictObject({ action: z.literal('capture_full_page'), tab }),
  z.strictObject({ action: z.literal('artifact'), id: browserArtifactId }),
]);
export const browserAct = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('open'), url, isolated: z.literal(true).optional(), profileId: profileId.optional() })
    .refine(command => !(command.isolated && command.profileId), 'Choose a named or temporary profile.'),
  z.strictObject({ action: z.literal('create_profile'), label: profileLabel }),
  z.strictObject({ action: z.literal('open_dev_server'), serverId: devServerId }),
  z.strictObject({ action: z.literal('environment'), tab, setting: browserEnvironmentSetting }),
  nativePointer,
  insertText,
  fileOffer,
  z.strictObject({ action: z.literal('download'), tab, ref }),
  z.strictObject({ action: z.literal('download_save'), tab, download: downloadId,
    artifact: downloadArtifactId, save: z.literal(true) }),
  z.strictObject({ action: z.literal('download_cancel'), tab, download: downloadId }),
  // Captures whose bytes are kept are writes, and only exist on the write
  // side: browser_read can observe, but it has no save field at all.
  z.strictObject({ action: z.literal('capture'), tab, format: browserCaptureFormat,
    clip: browserCaptureClip.optional(), save: z.literal(true) }),
  z.strictObject({ action: z.literal('capture_full_page'), tab, save: z.literal(true) }),
  z.strictObject({ action: z.literal('capture_pdf'), tab, save: z.literal(true) }),
  z.strictObject({ action: z.literal('navigate'), tab, url }),
  z.strictObject({ action: z.literal('history'), tab, operation: browserHistoryOperation }),
  z.strictObject({ action: z.literal('click'), tab, ref }),
  z.strictObject({ action: z.literal('fill'), tab, ref, text: z.string().max(8000) }),
  z.strictObject({ action: z.literal('scroll'), tab, pixels: scrollDistance }),
  z.strictObject({ action: z.literal('select'), tab, ref, values: z.array(z.string().max(500)).max(32) }),
  z.strictObject({ action: z.literal('set_checked'), tab, ref, checked: z.boolean() }),
  z.strictObject({ action: z.literal('clear'), tab, ref }),
  z.strictObject({ action: z.literal('scroll_into_view'), tab, ref }),
  z.strictObject({ action: z.literal('scroll_container'), tab, ref, x: scrollDistance, y: scrollDistance }),
  z.strictObject({ action: z.literal('highlight'), tab, ref }),
  z.strictObject({ action: z.literal('clear_highlights'), tab }),
  z.strictObject({ action: z.literal('answer_dialog'), tab, dialogId, accepted: z.boolean(), text: z.string().max(4000).optional() })
    .refine(command => command.text === undefined || command.accepted, 'A dismissed dialog cannot take text.'),
  z.strictObject({ action: z.literal('handoff'), tab }),
]);
// The schemas above are the runtime validators of the hand-written wire
// types in browser-direct-types.ts. These compile-time checks fail the
// typecheck if a schema and its hand-written shape ever drift apart.
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const readMatchesSchema: MutuallyAssignable<z.infer<typeof browserRead>, BrowserReadCommand> = true;
const actMatchesSchema: MutuallyAssignable<z.infer<typeof browserAct>, BrowserActCommand> = true;
void readMatchesSchema;
void actMatchesSchema;

type WithoutSave<C> = C extends BrowserCommand ? Omit<C, 'save'> : never;
export type BrowserRequest = WithoutSave<BrowserCommand> & { id: string; thread: string; deadline: number };
const imageMimeType = z.enum(['image/png', 'image/jpeg']);
function captureImageOf(maxEdge: number, maxPixels: number) {
  return z.strictObject({
    data: z.string().max(IMAGE_LIMIT), mimeType: imageMimeType,
    width: z.number().int().min(1).max(maxEdge), height: z.number().int().min(1).max(maxEdge),
  }).refine(image => image.width * image.height <= maxPixels &&
    (image.mimeType === 'image/png' ? /^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/ : /^\/9j\/[A-Za-z0-9+/]*={0,2}$/).test(image.data));
}
const captureImage = captureImageOf(8192, 16 * 1024 * 1024);
const fullCaptureImage = captureImageOf(16384, 32 * 1024 * 1024).refine(image => image.mimeType === 'image/png');
const capturedPdf = z.strictObject({
  data: z.string().max(MAX_BROWSER_PDF_BASE64).regex(/^JVBERi0[A-Za-z0-9+/]*={0,2}$/),
  mimeType: z.literal('application/pdf'),
  bytes: z.number().int().min(1).max(MAX_BROWSER_PDF_BYTES),
  pages: z.number().int().min(1).max(MAX_BROWSER_PDF_PAGES),
});



export type BrowserDownloadRetention = (
  download: { data: string; mediaType: BrowserDownloadMediaType; bytes: number },
  context: BrowserImageRetentionContext,
) => BrowserDownloadSave;



export type BrowserImageRetentionContext = {
  id: string;
  thread: string;
  tab: string;
  deadline: number;
  signal?: AbortSignal;
};

/** Runner-side only: called with the original result image, never by the desktop. */
export type BrowserImageRetention = (
  image: BrowserCapturedImage,
  context: BrowserImageRetentionContext,
) => BrowserImageSave;

/** Runner-side only: called with the original PDF, never by the desktop. */
export type BrowserPdfRetention = (
  pdf: BrowserCapturedPdf,
  context: BrowserImageRetentionContext,
) => BrowserPdfSave;

export type BrowserControl = (cmd: BrowserCommand, signal?: AbortSignal) => Promise<BrowserResult>;

export function browserDirectSupports(command: BrowserCommand, operations?: ReadonlySet<BrowserDirectOperation>): boolean {
  switch (command.action) {
    case 'open':
      if (command.profileId) return operations?.has('named_profiles') === true;
      return !command.isolated || operations?.has('isolated_profile') === true;
    case 'profiles': case 'create_profile':
      return operations?.has('named_profiles') === true;
    case 'dev_servers': case 'open_dev_server': return false;
    case 'history': case 'observe': case 'wait': case 'capture': case 'capture_full_page': case 'capture_pdf':
    case 'diagnostics': case 'environment': case 'inspect_elements': case 'native_pointer': case 'insert_text':
    case 'file_offer':
      return operations?.has(command.action) === true;
    case 'download': case 'download_status': case 'download_save': case 'download_cancel':
      return operations?.has('download') === true;
    case 'highlight': case 'clear_highlights':
      return operations?.has('highlight') === true;
    case 'dialog': case 'answer_dialog': return operations?.has('dialog') === true;
    case 'select': case 'set_checked': case 'clear': case 'scroll_into_view': case 'scroll_container':
      return operations?.has('form_input') === true;
    case 'artifact': return false;
    default: return true;
  }
}

export const notExecuted = (reason: string): BrowserResult => ({ status: 'not_executed', reason });
const unknownOutcome = (reason: string): BrowserResult => ({ status: 'outcome_unknown', reason });

const finished = z.literal('done');
const failed = z.strictObject({
  status: z.enum(['not_executed', 'outcome_unknown']), reason: z.string().max(500),
});
const element = z.strictObject({
  ref, label: z.string().max(120), click: z.boolean(), fill: z.boolean(),
});
const fileChooserElement = element.extend({
  type: z.literal('file'), multiple: z.boolean(), click: z.literal(false), fill: z.literal(false),
});
const describedElement = element.extend({
  role: z.string().max(40), enabled: z.boolean(), checked: z.boolean().optional(),
  selected: z.boolean().optional(), expanded: z.boolean().optional(), scrollable: z.boolean().optional(),
});
const snapshot = {
  status: finished, text: z.string().max(8000), truncated: z.boolean(),
};
const changedElement = z.strictObject({ status: finished });
const diagnosticCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const diagnosticClass = z.string().max(40);
const diagnosticOrigin = z.string().max(255).nullable();
const diagnostics = z.strictObject({
  console: z.array(z.strictObject({
    level: diagnosticClass, kind: diagnosticClass, source: diagnosticOrigin, line: diagnosticCount,
    column: diagnosticCount, messageBytes: diagnosticCount, atMs: diagnosticCount,
  })).max(200),
  network: z.array(z.strictObject({
    origin: diagnosticOrigin, method: diagnosticClass, status: z.number().int().min(100).max(599).nullable(),
    failed: z.boolean(), failure: diagnosticClass.nullable(), resource: diagnosticClass,
    mime: diagnosticClass.nullable(), atMs: diagnosticCount, durationMs: diagnosticCount.nullable(),
  })).max(200),
  actions: z.array(z.strictObject({
    kind: diagnosticClass, status: diagnosticClass, startedAtMs: diagnosticCount, completedAtMs: diagnosticCount.nullable(),
  })).max(50),
  dropped: z.strictObject({ console: diagnosticCount, network: diagnosticCount, actions: diagnosticCount }),
});
const downloadState = z.enum(['active', 'completed', 'failed', 'cancelled']);
const downloadView = z.strictObject({
  id: downloadId, state: downloadState, artifact: downloadArtifactId,
  name: z.string().min(1).max(255).optional(),
  bytes: z.number().int().min(1).max(MAX_BROWSER_DOWNLOAD_BYTES).optional(),
  reason: z.string().min(1).max(200).optional(),
}).refine(view => view.state === 'completed'
  ? view.bytes !== undefined
  : view.state === 'active' ? true : view.reason !== undefined,
  'Completed downloads carry bytes; failed or cancelled ones carry a reason.');
const downloadSaveReceipt = z.strictObject({
  id: downloadId, state: z.literal('completed'), artifact: downloadArtifactId,
  bytes: z.number().int().min(1).max(MAX_BROWSER_DOWNLOAD_BYTES),
  mediaType: browserMediaType,
  data: z.string().max(MAX_BROWSER_DOWNLOAD_BASE64),
});
const downloadOldSaveReceipt = z.strictObject({
  id: downloadId, state: z.literal('saved'), artifact: downloadArtifactId,
  bytes: z.number().int().min(1).max(MAX_BROWSER_DOWNLOAD_BYTES),
  mediaType: browserMediaType.optional(),
});
// The Runner's final receipt is a different state and id space from the
// desktop's staged `browser-dl-...` receipt. It is produced only after the
// conversation store has the exact bytes; status never reports it.
const downloadFinalSaved = z.strictObject({
  id: downloadId, state: z.literal('saved'), artifact: savedDownloadArtifactId,
  mediaType: browserMediaType,
  bytes: z.number().int().min(1).max(MAX_BROWSER_DOWNLOAD_BYTES),
  name: z.string().min(1).max(255),
});

const success = {
  list: z.strictObject({
    status: finished, visibleTab: tab.nullable(),
    tabs: z.array(z.strictObject({
      id: tab, url: z.string().max(800), title: z.string().max(400).nullable(), human: z.boolean(),
    })).max(12),
  }),
  open: z.strictObject({ status: finished, tab }),
  profiles: z.strictObject({ status: finished, profiles: z.array(namedProfile).max(23) }),
  create_profile: z.strictObject({ status: finished, profile: namedProfile }),
  navigate: z.strictObject({ status: finished, tab, navigating: z.literal(true) }),
  history: z.strictObject({ status: finished, tab }),
  click: changedElement,
  native_pointer: changedElement,
  insert_text: changedElement,
  file_offer: z.strictObject({ status: finished, offered: z.literal(true), offer: z.string().max(80).optional() }),
  download: z.strictObject({ status: finished, download: downloadView }),
  download_status: z.strictObject({ status: finished, download: downloadView }),
  download_save: z.union([
    z.strictObject({ status: finished, download: downloadSaveReceipt }),
    z.strictObject({ status: finished, download: downloadOldSaveReceipt }),
    z.strictObject({ status: finished, download: downloadView }),
  ]),
  download_cancel: z.strictObject({ status: finished, download: downloadView }),
  fill: changedElement,
  scroll: changedElement,
  select: changedElement,
  set_checked: changedElement,
  clear: changedElement,
  scroll_into_view: changedElement,
  scroll_container: changedElement,
  highlight: z.strictObject({
    status: finished, ref, label: z.string().max(120), expiresAt: diagnosticCount,
  }),
  clear_highlights: z.strictObject({ status: finished, cleared: z.number().int().min(0).max(6) }),
  handoff: z.strictObject({ status: finished, tab, human: z.literal(true) }),
  snapshot: z.strictObject({ ...snapshot, elements: z.array(z.union([element, fileChooserElement])).max(120) }),
  observe: z.strictObject({
    ...snapshot, elements: z.array(z.union([describedElement, fileChooserElement])).max(120),
  }),
  inspect_elements: z.union([
    z.strictObject({ ...snapshot }),
    z.strictObject({ status: finished, ref }),
    z.strictObject({ status: finished, ambiguous: z.number().int().min(2).max(4000) }),
    z.strictObject({ status: finished, what: diagnosticClass, matched: z.boolean() }),
    z.strictObject({ status: finished, what: diagnosticClass, attribute: z.string().max(40).optional(),
      value: z.union([z.string().max(8000), z.boolean(), z.null(),
        z.strictObject({ x: z.number(), y: z.number(), width: z.number().min(0), height: z.number().min(0) })]) }),
    z.strictObject({
      status: finished,
      frames: z.array(z.strictObject({
        frameRef, depth: z.number().int().min(1).max(4), text: z.string().max(4000),
        roles: z.array(z.strictObject({
          role: z.string().max(40), name: z.string().max(120), enabled: z.boolean(),
          checked: z.boolean().optional(), selected: z.boolean().optional(), expanded: z.boolean().optional(),
        })).max(40),
        truncated: z.boolean(),
      })).max(8),
      refused: z.strictObject({
        crossOrigin: diagnosticCount, opaqueOrigin: diagnosticCount, invisible: diagnosticCount,
        closedShadow: diagnosticCount, unavailable: diagnosticCount,
        tooDeep: diagnosticCount, tooMany: diagnosticCount,
      }),
      capability: z.literal('same-origin-local'),
    }),
  ]),
  wait: z.strictObject({ status: finished, matched: z.boolean() }),
  screenshot: z.strictObject({
    status: finished,
    png: z.string().max(IMAGE_LIMIT).regex(/^iVBORw0KGgo[a-z0-9+/]*={0,2}$/i),
  }),
  capture: z.strictObject({ status: finished, image: captureImage }),
  capture_full_page: z.strictObject({ status: finished, image: fullCaptureImage }),
  capture_pdf: z.strictObject({ status: finished, pdf: capturedPdf }),
  artifact: z.strictObject({
    status: finished,
    image: z.union([captureImage, fullCaptureImage]).optional(),
    artifact: z.strictObject({
      id: browserArtifactId,
      mediaType: z.union([z.enum(['image/png', 'image/jpeg', 'application/pdf']), browserMediaType]),
      bytes: z.number().int().min(1).max(MAX_BROWSER_PDF_BYTES),
      name: z.string().max(255).optional(),
      width: z.number().int().min(1).max(MAX_BROWSER_IMAGE_EDGE).optional(),
      height: z.number().int().min(1).max(MAX_BROWSER_IMAGE_EDGE).optional(),
      pages: z.number().int().min(1).max(MAX_BROWSER_PDF_PAGES).optional(),
    }),
  }),
  diagnostics: z.strictObject({ status: finished, diagnostics }),
  dialog: z.strictObject({ status: finished, dialog: z.strictObject({
    id: dialogId,
    kind: z.enum(['alert', 'confirm', 'prompt', 'before_unload']),
    origin: z.string().max(2048).nullable(),
  }).nullable() }),
  answer_dialog: changedElement,
  dev_servers: z.never(),
  open_dev_server: z.never(),
  environment: z.strictObject({ status: finished, generation: diagnosticCount, unchanged: z.literal(true).optional() }),
} satisfies Record<BrowserCommand['action'], z.ZodType>;

type Pending<T> = {
  desktop: T;
  mutation: boolean;
  action: BrowserCommand['action'];
  thread: string;
  tab?: string;
  deadline: number;
  signal?: AbortSignal;
  save: boolean;
  retention?: BrowserImageRetention;
  pdfRetention?: BrowserPdfRetention;
  downloadRetention?: BrowserDownloadRetention;
  downloadSave?: { id: string; artifact: string };
  format?: z.infer<typeof browserCaptureFormat>;
  finish: (result: BrowserResult) => void;
};

export class DesktopBrowserBroker<T> {
  private pending = new Map<string, Pending<T>>();

  run(desktop: T, thread: string, cmd: BrowserCommand, signal: AbortSignal | undefined,
    send: (request: BrowserRequest) => void, cancel?: (id: string) => void,
    operations?: ReadonlySet<BrowserDirectOperation>,
    retention?: BrowserImageRetention,
    pdfRetention?: BrowserPdfRetention,
    downloadRetention?: BrowserDownloadRetention): Promise<BrowserResult> {
    if (signal?.aborted) return Promise.resolve(notExecuted('The tool call was cancelled.'));
    if (this.pending.size >= MAX_IN_FLIGHT) return Promise.resolve(notExecuted('The app has too many pending browser commands.'));
    const id = randomUUID();
    const budget = cmd.action === 'open' && operations?.has('open_wait') ? OPEN_REQUEST_MS
      : cmd.action === 'capture_full_page' ? FULL_CAPTURE_REQUEST_MS
      : cmd.action === 'capture_pdf' ? PDF_REQUEST_MS : REQUEST_MS;
    const deadline = Date.now() + budget;
    const mutation = !['list', 'profiles', 'snapshot', 'observe', 'inspect_elements', 'wait', 'screenshot', 'capture', 'capture_full_page', 'capture_pdf', 'artifact', 'diagnostics', 'dialog', 'highlight', 'clear_highlights', 'download_status'].includes(cmd.action);
    const save = (cmd.action === 'capture' || cmd.action === 'capture_full_page' || cmd.action === 'capture_pdf')
      && 'save' in cmd && cmd.save === true;
    const tab = cmd.action === 'capture' || cmd.action === 'capture_full_page'
      || cmd.action === 'capture_pdf' || cmd.action === 'download_save' ? cmd.tab : undefined;
    return new Promise((resolve) => {
      const aborted = () => {
        cancel?.(id);
        finish(mutation ? unknownOutcome('The command was cancelled after dispatch.') : notExecuted('The command was cancelled.'));
      };
      const finish = (result: BrowserResult) => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        resolve(result);
      };
      const timer = setTimeout(() => {
        cancel?.(id);
        finish(mutation ? unknownOutcome('The app did not confirm the result.') : notExecuted('The app did not reply.'));
      }, budget);
      this.pending.set(id, {
        desktop, mutation, action: cmd.action, thread, tab, deadline, signal, save,
        ...(cmd.action === 'download_save'
          ? { downloadSave: { id: cmd.download, artifact: cmd.artifact } }
          : {}),
        ...(save && retention ? { retention } : {}),
        ...(save && pdfRetention ? { pdfRetention } : {}),
        ...(downloadRetention ? { downloadRetention } : {}),
        ...(cmd.action === 'capture' ? { format: cmd.format } : {}),
        finish,
      });
      signal?.addEventListener('abort', aborted, { once: true });
      try {
        // The desktop knows nothing about Runner-side retention. Strip the
        // flag (and any caller fields) before building the typed request.
        const { save: _save, ...desktopCommand } = cmd as BrowserCommand & { save?: boolean };
        send({ ...desktopCommand, id, thread, deadline } as BrowserRequest);
      } catch {
        finish(mutation ? unknownOutcome('The desktop delivery ended without an acknowledgement.') : notExecuted('The desktop is unavailable.'));
      }
    });
  }

  complete(desktop: T, id: string, value: unknown): boolean {
    const pending = this.pending.get(id);
    if (!pending || pending.desktop !== desktop || !value || typeof value !== 'object' || Array.isArray(value)) return false;
    // A desktop may echo or invent `saved`; it is never evidence. Remove it
    // before the strict result schema, then attach only the Runner's answer.
    const { saved: _desktopSaved, ...clean } = value as Record<string, unknown>;
    const { status } = clean;
    const schema = status === 'done' ? success[pending.action] : failed;
    const result = schema.safeParse(clean);
    if (!result.success) return false;
    if (status === 'done' && pending.format) {
      const parsedImage = success.capture.safeParse(result.data);
      if (!parsedImage.success || parsedImage.data.image.mimeType !== `image/${pending.format}`) return false;
    }
    const data = result.data as BrowserResult;
    if (status === 'done' && pending.save
      && (pending.action === 'capture' || pending.action === 'capture_full_page')
      && data.image) {
      let saved: BrowserImageSave;
      if (pending.signal?.aborted) {
        saved = { status: 'not_saved', reason: 'The Browser capture was cancelled.' };
      } else if (Date.now() >= pending.deadline) {
        saved = { status: 'not_saved', reason: 'The Browser capture expired before it could be saved.' };
      } else if (!pending.retention) {
        saved = { status: 'not_saved', reason: 'Saving Browser images is unavailable.' };
      } else {
        try {
          saved = pending.retention(data.image as BrowserCapturedImage, {
            id,
            thread: pending.thread,
            tab: pending.tab ?? '',
            deadline: pending.deadline,
            ...(pending.signal ? { signal: pending.signal } : {}),
          });
        } catch {
          saved = { status: 'not_saved', reason: 'The Browser image could not be saved.' };
        }
      }
      data.saved = saved.status === 'saved'
        ? {
            status: 'saved',
            artifact: {
              id: saved.artifact.id,
              mediaType: saved.artifact.mediaType,
              width: saved.artifact.width,
              height: saved.artifact.height,
              bytes: saved.artifact.bytes,
            },
          }
        : { status: 'not_saved', reason: saved.reason };
    }
    if (pending.action === 'capture_pdf' && status === 'done') {
      const pdf = data.pdf;
      let saved: BrowserPdfSave;
      if (!pdf) {
        saved = { status: 'not_saved', reason: 'The Browser PDF was unavailable.' };
      } else if (!pending.save) {
        saved = { status: 'not_saved', reason: 'A Browser PDF must be saved as a conversation artifact.' };
      } else if (pending.signal?.aborted) {
        saved = { status: 'not_saved', reason: 'The Browser PDF was cancelled.' };
      } else if (Date.now() >= pending.deadline) {
        saved = { status: 'not_saved', reason: 'The Browser PDF expired before it could be saved.' };
      } else if (!pending.pdfRetention) {
        saved = { status: 'not_saved', reason: 'Saving Browser PDFs is unavailable.' };
      } else {
        try {
          saved = pending.pdfRetention(pdf, {
            id,
            thread: pending.thread,
            tab: pending.tab ?? '',
            deadline: pending.deadline,
            ...(pending.signal ? { signal: pending.signal } : {}),
          });
        } catch {
          saved = { status: 'not_saved', reason: 'The Browser PDF could not be saved.' };
        }
      }
      data.saved = saved.status === 'saved'
        ? {
            status: 'saved',
            artifact: {
              id: saved.artifact.id,
              mediaType: saved.artifact.mediaType,
              bytes: saved.artifact.bytes,
              pages: saved.artifact.pages,
            },
          }
        : { status: 'not_saved', reason: saved.reason };
      // The base64 PDF is desktop-to-Runner only. No caller, tool or other
      // client ever sees it, saved or not.
      delete data.pdf;
    }

    if (pending.action === 'download_save' && status === 'done') {
      const receipt = data.download as
        | { id: string; state: string; artifact: string; bytes: number;
            mediaType: BrowserDownloadMediaType; data: string }
        | undefined;
      if (!receipt) {
        pending.finish(notExecuted('The Browser download save receipt was incomplete.'));
        return true;
      }
      if (receipt.id !== pending.downloadSave?.id || receipt.artifact !== pending.downloadSave.artifact) {
        pending.finish(notExecuted('The Browser download receipt did not match this request.'));
        return true;
      }
      if (receipt.state === 'saved') {
        pending.finish(notExecuted(
          'The desktop did not hand back verified bytes for this download; update the desktop app.',
        ));
        return true;
      }
      if (receipt.state !== 'completed') {
        pending.finish(data);
        return true;
      }
      let saved: BrowserDownloadSave;
      if (!receipt.data) {
        saved = { status: 'not_saved', reason: 'The Browser download save receipt was incomplete.' };
      } else if (pending.signal?.aborted) {
        saved = { status: 'not_saved', reason: 'The Browser download was cancelled.' };
      } else if (Date.now() >= pending.deadline) {
        saved = { status: 'not_saved', reason: 'The Browser download expired before it could be saved.' };
      } else if (!pending.downloadRetention) {
        saved = { status: 'not_saved', reason: 'Saving Browser downloads is unavailable.' };
      } else {
        try {
          saved = pending.downloadRetention(
            { data: receipt.data, mediaType: receipt.mediaType, bytes: receipt.bytes },
            {
              id,
              thread: pending.thread,
              tab: pending.tab ?? '',
              deadline: pending.deadline,
              ...(pending.signal ? { signal: pending.signal } : {}),
            },
          );
        } catch {
          saved = { status: 'not_saved', reason: 'The Browser download could not be saved.' };
        }
      }
      if (saved.status !== 'saved') {
        pending.finish(notExecuted(saved.reason));
        return true;
      }
      const final = downloadFinalSaved.safeParse({
        id: receipt.id,
        state: 'saved',
        artifact: saved.artifact.id,
        mediaType: saved.artifact.mediaType,
        bytes: saved.artifact.bytes,
        name: saved.artifact.name,
      });
      if (!final.success) {
        pending.finish(notExecuted('The Browser download produced an invalid final receipt.'));
        return true;
      }
      data.download = final.data;
    }

    pending.finish(data);
    return true;
  }

  disconnected(desktop: T): void {
    for (const pending of this.pending.values()) {
      if (desktop !== pending.desktop) continue;
      pending.finish(pending.mutation ? unknownOutcome('The desktop disconnected after dispatch.') : notExecuted('The desktop disconnected.'));
    }
  }
}

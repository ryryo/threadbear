// Direct control belongs to the thread's own runner. This module binds each
// command and response to a single verified desktop WebSocket.
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { BrowserCapturedImage } from './browser-image-artifacts.ts';

const REQUEST_MS = 12_000;
const OPEN_REQUEST_MS = 70_000;
const FULL_CAPTURE_REQUEST_MS = 60_000;
export const browserDirectOperations = ['open_wait', 'history', 'observe', 'wait', 'form_input', 'capture', 'capture_full_page', 'diagnostics', 'dialog', 'environment', 'inspect_elements', 'isolated_profile', 'native_pointer', 'native_keyboard'] as const;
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
const MAX_IN_FLIGHT = 24;
const tab = z.string().regex(/^tab-[a-f0-9]+-[0-9]+$/).max(80);
const ref = z.string().regex(/^[a-f0-9-]+:[0-9]+$/).max(80);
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
export const browserKeyboardKey = z.enum(['Enter', 'Return']);
const keyboardText = z.string().min(1).max(8000).refine(
  text => Array.from(text).length <= 4000 && !/\p{Cc}/u.test(text.replace(/[\r\n]/g, '')),
  'Type up to 4,000 characters without control characters apart from line breaks.',
);
const nativeKeyboard = z.strictObject({
  action: z.literal('native_keyboard'), tab, ref, text: keyboardText.optional(),
  key: browserKeyboardKey.optional(), modifiers: z.array(z.literal('shift')).max(1).optional(),
}).refine(command => (command.text === undefined) !== (command.key === undefined),
  'Provide committed text or one key.').refine(command => !command.text || !command.modifiers?.length,
  'Committed text takes no modifiers.');
const elementDepth = z.number().int().min(0).max(12).optional();
const openShadow = z.boolean().optional();
export const browserElementInspection = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('tree'), scopeRef: ref.optional(), depth: elementDepth, openShadow }),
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

export const browserRead = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('dev_servers') }),
  z.strictObject({ action: z.literal('snapshot'), tab }),
  z.strictObject({ action: z.literal('observe'), tab }),
  z.strictObject({ action: z.literal('inspect_elements'), tab, options: browserElementInspection }),
  z.strictObject({ action: z.literal('diagnostics'), tab }),
  z.strictObject({ action: z.literal('dialog'), tab }),
  z.strictObject({
    action: z.literal('wait'), tab, condition: browserWaitCondition,
    query: z.string().trim().min(1).max(200).optional(),
    timeoutMs: z.number().int().min(100).max(9000).optional(),
  }).refine(command => (command.query === undefined) === (command.condition === 'ready'),
    'Only waits for URL, text, or an element take a query.'),
  z.strictObject({ action: z.literal('screenshot'), tab }),
  z.strictObject({ action: z.literal('capture'), tab, format: browserCaptureFormat, clip: browserCaptureClip.optional(), save: z.literal(true).optional() }),
  z.strictObject({ action: z.literal('capture_full_page'), tab, save: z.literal(true).optional() }),
]);
export const browserAct = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('open'), url, isolated: z.literal(true).optional() }),
  z.strictObject({ action: z.literal('open_dev_server'), serverId: devServerId }),
  z.strictObject({ action: z.literal('environment'), tab, setting: browserEnvironmentSetting }),
  nativePointer,
  nativeKeyboard,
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
  z.strictObject({ action: z.literal('answer_dialog'), tab, dialogId, accepted: z.boolean(), text: z.string().max(4000).optional() })
    .refine(command => command.text === undefined || command.accepted, 'A dismissed dialog cannot take text.'),
  z.strictObject({ action: z.literal('handoff'), tab }),
]);
export type BrowserCommand = z.infer<typeof browserRead> | z.infer<typeof browserAct>;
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
export type BrowserImageSave =
  | { status: 'saved'; artifact: {
      id: string;
      mediaType: 'image/png' | 'image/jpeg';
      width: number;
      height: number;
      bytes: number;
    } }
  | { status: 'not_saved'; reason: string };

export type BrowserResult = {
  status: 'done' | 'not_executed' | 'outcome_unknown';
  reason?: string;
  png?: string;
  image?: z.infer<typeof captureImage>;
  saved?: BrowserImageSave;
} & Record<string, unknown>;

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

export type BrowserControl = (cmd: BrowserCommand, signal?: AbortSignal) => Promise<BrowserResult>;

export function browserDirectSupports(command: BrowserCommand, operations?: ReadonlySet<BrowserDirectOperation>): boolean {
  switch (command.action) {
    case 'open': return !command.isolated || operations?.has('isolated_profile') === true;
    case 'dev_servers': case 'open_dev_server': return false;
    case 'history': case 'observe': case 'wait': case 'capture': case 'capture_full_page':
    case 'diagnostics': case 'environment': case 'inspect_elements': case 'native_pointer': case 'native_keyboard':
      return operations?.has(command.action) === true;
    case 'dialog': case 'answer_dialog': return operations?.has('dialog') === true;
    case 'select': case 'set_checked': case 'clear': case 'scroll_into_view': case 'scroll_container':
      return operations?.has('form_input') === true;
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
const success = {
  list: z.strictObject({
    status: finished, visibleTab: tab.nullable(),
    tabs: z.array(z.strictObject({
      id: tab, url: z.string().max(800), title: z.string().max(400).nullable(), human: z.boolean(),
    })).max(12),
  }),
  open: z.strictObject({ status: finished, tab }),
  navigate: z.strictObject({ status: finished, tab, navigating: z.literal(true) }),
  history: z.strictObject({ status: finished, tab }),
  click: changedElement,
  native_pointer: changedElement,
  native_keyboard: changedElement,
  fill: changedElement,
  scroll: changedElement,
  select: changedElement,
  set_checked: changedElement,
  clear: changedElement,
  scroll_into_view: changedElement,
  scroll_container: changedElement,
  handoff: z.strictObject({ status: finished, tab, human: z.literal(true) }),
  snapshot: z.strictObject({ ...snapshot, elements: z.array(element).max(120) }),
  observe: z.strictObject({
    ...snapshot,
    elements: z.array(element.extend({
      role: z.string().max(40), enabled: z.boolean(), checked: z.boolean().optional(),
      selected: z.boolean().optional(), expanded: z.boolean().optional(), scrollable: z.boolean().optional(),
    })).max(120),
  }),
  inspect_elements: z.union([
    z.strictObject({ ...snapshot }),
    z.strictObject({ status: finished, ref }),
    z.strictObject({ status: finished, ambiguous: z.number().int().min(2).max(4000) }),
    z.strictObject({ status: finished, what: diagnosticClass, matched: z.boolean() }),
    z.strictObject({ status: finished, what: diagnosticClass, attribute: z.string().max(40).optional(),
      value: z.union([z.string().max(8000), z.boolean(), z.null(),
        z.strictObject({ x: z.number(), y: z.number(), width: z.number().min(0), height: z.number().min(0) })]) }),
  ]),
  wait: z.strictObject({ status: finished, matched: z.boolean() }),
  screenshot: z.strictObject({
    status: finished,
    png: z.string().max(IMAGE_LIMIT).regex(/^iVBORw0KGgo[a-z0-9+/]*={0,2}$/i),
  }),
  capture: z.strictObject({ status: finished, image: captureImage }),
  capture_full_page: z.strictObject({ status: finished, image: fullCaptureImage }),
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
  format?: z.infer<typeof browserCaptureFormat>;
  finish: (result: BrowserResult) => void;
};

export class DesktopBrowserBroker<T> {
  private pending = new Map<string, Pending<T>>();

  run(desktop: T, thread: string, cmd: BrowserCommand, signal: AbortSignal | undefined,
    send: (request: BrowserRequest) => void, cancel?: (id: string) => void,
    operations?: ReadonlySet<BrowserDirectOperation>,
    retention?: BrowserImageRetention): Promise<BrowserResult> {
    if (signal?.aborted) return Promise.resolve(notExecuted('The tool call was cancelled.'));
    if (this.pending.size >= MAX_IN_FLIGHT) return Promise.resolve(notExecuted('The app has too many pending browser commands.'));
    const id = randomUUID();
    const budget = cmd.action === 'open' && operations?.has('open_wait') ? OPEN_REQUEST_MS
      : cmd.action === 'capture_full_page' ? FULL_CAPTURE_REQUEST_MS : REQUEST_MS;
    const deadline = Date.now() + budget;
    const mutation = !['list', 'snapshot', 'observe', 'inspect_elements', 'wait', 'screenshot', 'capture', 'capture_full_page', 'diagnostics', 'dialog'].includes(cmd.action);
    const save = (cmd.action === 'capture' || cmd.action === 'capture_full_page') && cmd.save === true;
    const tab = cmd.action === 'capture' || cmd.action === 'capture_full_page' ? cmd.tab : undefined;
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
        ...(save && retention ? { retention } : {}),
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

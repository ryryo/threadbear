import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import type { BotAppearancePatch } from './repository.ts';
import { copyAppearance, MAX_AVATAR_IMAGE } from './ported/roster-copy.js';
import type { AvatarLibrary } from './ported/avatar-library.js';
import { memoryQuestionMax, type MemoryPanel, type MemoryPanelLanguage } from './memory-panel.ts';
import { EFFORT_LEVELS, ErrorCode, RpcError } from '../protocol.ts';
import { openSchedulePanelInput, SchedulePanelLease, type SchedulePanel } from './profile-panel/schedule-panel.ts';
import { MemoryMoveTargets } from './memory-move-targets.ts';
import type { ExecutionBot, ExecutionRoster } from './profile-panel/settings-port/settings-port.mjs';
import { taskPageRequest, taskPanelTarget, taskSendRequest, taskStopRequest, type TaskView } from './profile-panel/task-view.ts';
import { groupSettingsCommand, type GroupSettingsCommand } from './group-store.ts';
import type { GroupSettingsSnapshot } from './profile-panel/group-settings-port/group-settings.mjs';

type Profile = { id: string; name: string; role: string; instructions: string; revision: number; color?: unknown; avatar?: unknown };
type Patch = Pick<Profile, 'name'> | Pick<Profile, 'role'> | Pick<Profile, 'instructions'>;
type Ports = {
  read: (botId: string) => Profile | undefined;
  countMemory: (botId: string) => number;
  memoryPanel?: (botId: string, language: MemoryPanelLanguage, moves?: MemoryMoveTargets) => MemoryPanel;
  update: (botId: string, revision: number, patch: Patch, current: () => boolean) => Profile | Promise<Profile>;
  updateAppearance?: (botId: string, revision: number, patch: BotAppearancePatch, current: () => boolean) => Profile | Promise<Profile>;
  avatarLibrary?: AvatarLibrary;
  now?: () => number;
};
export type ProfileMemoryRequest = { id: string } & ({ botId: string } | { groupId: string });
type MemorySession = {
  moveTargets: MemoryMoveTargets;
  summary?: { fingerprint: string; result?: { text: string; at: number }; pending?: true; error?: string };
  questions?: Map<string, { hash: string; result: Promise<Awaited<ReturnType<MemoryPanel['ask']>> & { fingerprint: string }> }>;
};
type Lease = MemorySession & {
  id: string; botId: string; expires: number; connected: () => boolean;
  openMemory: (request: { id: string; botId: string }) => void; memoryOpened?: true;
  execution?: ProfileExecutionSettings;
};
type GroupReviewRetryOffer = { generation: string; run: (current: () => boolean) => Promise<boolean> };
type GroupMemoryLease = MemorySession & {
  id: string; groupId: string; owner?: symbol; expires: number; expiry: NodeJS.Timeout; connected: () => boolean;
  name: () => string | undefined; panel: (language: MemoryPanelLanguage, moves: MemoryMoveTargets) => MemoryPanel;
  closed: (request: { id: string; groupId: string }) => void;
  reviewRetry?: () => GroupReviewRetryOffer | undefined;
  retryOffer?: { generation: string; token: string };
  retryPending?: true;
};
type GroupSettingsSave =
  { status: 'saved'; snapshot: GroupSettingsSnapshot; committedRevision: number; recoveryFailed?: true } |
  { status: 'rejected'; message: string; snapshot: GroupSettingsSnapshot };
type GroupSettingsView = {
  view: () => GroupSettingsSnapshot | undefined;
  panel: GroupMemoryLease['panel'];
  countMemory: () => number;
  save: (input: GroupSettingsCommand, current: () => boolean) => GroupSettingsSave | Promise<GroupSettingsSave>;
};
type GroupSettingsSelection = MemorySession & {
  id: string; owner: symbol; connected: () => boolean; expires: number;
  expiry: NodeJS.Timeout; view: GroupSettingsView;
};
const draftAppearance = {
  color: z.string().max(32).nullable().optional(),
  avatar: z.strictObject({
    shape: z.string().regex(/^[a-z][\w-]{0,31}$/).optional(),
    image: z.string().max(MAX_AVATAR_IMAGE).optional(),
  }).refine(avatar => avatar.shape !== undefined || avatar.image !== undefined).nullable().optional(),
};
const createDraft = z.strictObject({
  ...draftAppearance, operationId: z.uuid(), generation: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().trim().min(1).max(40), model: z.string().max(256).optional(), effort: z.enum(EFFORT_LEVELS).nullable().optional(),
  brief: z.string().max(30_000).optional(), kickoffLanguage: z.enum(['en', 'ja']).optional(),
});
export type CreateBotDraft = z.infer<typeof createDraft>;
type CreateBotResult = { botId: string; conversationId: string; threadId: string };
export type ProfileCreationNotice = { id: string; operationId?: string; result?: CreateBotResult };
export class ProfileCreationUnconfirmed extends Error {}
type CreateLease = {
  id: string; expires: number; connected: () => boolean;
  catalog: () => object; create: (draft: CreateBotDraft) => CreateBotResult;
  resume?: (operationId: string) => CreateBotResult;
  acknowledge?: (operationId: string) => void;
  deliveredOperation?: string;
  notify?: (notice: ProfileCreationNotice) => void;
};
const loopback = '127.0.0.1';
const lifetime = 30 * 60_000;
// Sweep inactive entries even if no request checks SchedulePanelLease's own ten-minute deadline.
const scheduleLifetime = 10 * 60_000;
const scheduleDenied = 'Reopen Scheduled Tasks in Threadbear.';
const taskDenied = 'Reopen Background Tasks in Threadbear.';
const taskRoutes = new Set(['/api/task-view', '/api/task-view/read', '/api/task-view/send', '/api/task-view/stop']);
const groupMemoryDenied = 'Reopen this Group memory in Threadbear.';
const groupSettingsDenied = 'Reopen this Group’s settings in Threadbear.';
const groupSettingsRoutes = new Set(['/api/group-settings', '/api/group-settings/save', '/api/group-settings/memory-count']);
type ScheduleSelection = { owner?: symbol; id: string; lease: SchedulePanelLease; expiry: NodeJS.Timeout };
type TaskSelection = { owner: symbol; id: string; connected: () => boolean; view: TaskView; expiry: NodeJS.Timeout; expiresAt: number };
const maxBody = 64 * 1024;
// A 30,000-character Task follow-up can use six JSON bytes per UTF-16 code unit.
const maxTaskFollowupBody = 6 * 30_000 + 1024;
const maxAppearanceBody = MAX_AVATAR_IMAGE + 1024;
const libraryPath = '/api/avatar-library';
const batchSize = 20;
const libraryPage = z.strictObject({ offset: z.coerce.number().int().min(0).max(500).optional(), limit: z.coerce.number().int().min(1).max(48).optional() });
const photos = z.strictObject({ items: z.array(z.strictObject({ name: z.string().max(1024), image: z.string().max(MAX_AVATAR_IMAGE) })).min(1).max(batchSize) });
const photoId = z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/) });
const language = z.enum(['en', 'ja']);
const summaryInput = z.strictObject({ language, summarize: z.boolean().optional(), regenerate: z.boolean().optional() });
const questionInput = z.strictObject({ language, text: z.string().trim().min(1).max(memoryQuestionMax), operationId: z.uuid() });
const memoryHistoryInput = z.strictObject({ language, before: z.string().regex(/^(own|team|group):[0-9a-f-]{36}$/).optional() });
const memoryEntryTarget = z.strictObject({
  file: z.string().min(1).max(128), entryId: z.string().min(1).max(128), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
const memoryChangeInput = z.strictObject({
  language, scope: z.enum(['own', 'team', 'group']), operationId: z.uuid(),
  expectedRevision: z.union([z.literal('empty'), z.uuid()]),
  mutation: z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('pin'), entryId: z.string().min(1).max(128), pinned: z.boolean(), target: memoryEntryTarget.optional() }),
    z.strictObject({ op: z.literal('remove'), entryId: z.string().min(1).max(128), target: memoryEntryTarget.optional() }),
    z.strictObject({ op: z.literal('restore'), changeId: z.uuid() }),
    z.strictObject({ op: z.literal('layer'), always: z.boolean(), target: memoryEntryTarget }),
  ]),
});
const memoryMoveInput = z.strictObject({
  language, scope: z.enum(['own', 'team', 'group']), operationId: z.uuid(),
  expectedRevision: z.union([z.literal('empty'), z.uuid()]), target: memoryEntryTarget,
  destinationKey: z.string().min(1).max(128),
});
const memoryRoutes = new Set(['/api/memory-view', '/api/memory-question', '/api/memory-history', '/api/memory-change', '/api/memory-move']);
export const openProfilePanelInput = z.union([
  z.strictObject({ botId: z.uuid() }), z.strictObject({ create: z.literal(true) }), z.strictObject({ groupId: z.uuid() }), openSchedulePanelInput,
  z.strictObject({ taskTarget: taskPanelTarget }),
  z.strictObject({ groupSettings: z.strictObject({ groupId: z.uuid() }) }),
]);
export const closeProfilePanelInput = z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/), acknowledgedCreation: z.uuid().optional() });
const revision = z.int().positive();
const executionBase = {
  expectedRevision: revision, generation: z.hash('sha256'), operationId: z.uuid(),
};
const modelRef = z.string().min(1).max(160);
const executionEdit = z.union([
  z.strictObject({ ...executionBase, model: modelRef, changeEngine: z.literal(true).optional() }),
  z.strictObject({ ...executionBase, expectedModel: modelRef, effort: z.enum(EFFORT_LEVELS).nullable() }),
]);
type ProfileExecutionView = { bot: ExecutionBot; roster: ExecutionRoster };
export class ProfileExecutionUnconfirmed extends Error {
  override name = 'ProfileExecutionUnconfirmed';
}
export type ProfileExecutionSettings = {
  view(): ProfileExecutionView | undefined;
  save(input: z.output<typeof executionEdit>): ProfileExecutionView & { operationId: string };
};
const edit = z.union([
  z.strictObject({ expectedRevision: revision, name: z.string().trim().min(1).max(40) }),
  z.strictObject({ expectedRevision: revision, role: z.string().max(24) }),
  z.strictObject({ expectedRevision: revision, instructions: z.string() }),
]);
const appearance = z.strictObject({
  expectedRevision: revision,
  ...draftAppearance,
}).refine(patch => patch.color !== undefined || patch.avatar !== undefined);
const source = new URL('./profile-panel/', import.meta.url);
const html = '<!doctype html><meta charset="utf-8"><title>Bot profile</title><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/profile.css"><link rel="stylesheet" href="/avatar.css"><link rel="stylesheet" href="/memory.css"><link rel="stylesheet" href="/tidy.css"><link rel="stylesheet" href="/layout.css"><div id="root"></div><script type="module" src="/profile.js"></script>';
const createHtml = '<!doctype html><meta charset="utf-8"><title>New Bot</title><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/create.css"><div id="root"></div><script type="module" src="/create.js"></script>';
const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

function send(res: ServerResponse, status: number, type: string, body: string | Buffer) {
  res.writeHead(status, { 'Content-Type': type });
  res.end(body);
}

function json(res: ServerResponse, status: number, body: object) {
  send(res, status, 'application/json; charset=utf-8', JSON.stringify(body));
}

function publicProfile({ id, name, role, instructions, revision, color, avatar }: Profile): Profile {
  const fields = { id, name, role, instructions, revision };
  try {
    return { ...fields, ...copyAppearance({ color, avatar }) };
  } catch {
    return { ...fields, ...copyAppearance({ color }) };
  }
}

async function jsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) return undefined;
  const size = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(size) || size < 2 || size > limit) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return undefined;
  }
}

/** Dedicated local origin for the first-party Bot profile view. Its lease
 * belongs to the visible Bot and is never put into Thread or patch metadata. */
export class ProfilePanelServer {
  private server?: Server;
  private binding?: Promise<string>;
  private origin?: string;
  private lease?: Lease;
  private createLease?: CreateLease;
  private readonly groupMemoryOpening = new Map<symbol | undefined, () => void>();
  private readonly groupMemoryLeases = new Map<string, GroupMemoryLease>();
  // Undefined is the separate, replaceable slot for legacy in-process callers.
  private readonly scheduleOpening = new Map<symbol | undefined, () => void>();
  private readonly scheduleSelections = new Map<symbol | undefined, ScheduleSelection>();
  private readonly scheduleById = new Map<string, ScheduleSelection>();
  private readonly taskSelections = new Map<string, TaskSelection>();
  private readonly groupSettingsSelections = new Map<string, GroupSettingsSelection>();
  private readonly ports: Ports;
  private readonly now: () => number;

  constructor(ports: Ports) {
    this.ports = ports;
    this.now = ports.now ?? Date.now;
  }

  async open(botId: string, connected: () => boolean, openMemory: Lease['openMemory'], execution?: ProfileExecutionSettings): Promise<{ id: string; url: string }> {
    if (!connected() || !this.read(botId)) throw new Error('This Bot profile cannot be edited now.');
    const origin = await (this.binding ??= this.listen());
    if (!connected() || !this.read(botId)) throw new Error('This Bot profile cannot be edited now.');
    const id = randomBytes(32).toString('hex');
    this.createLease = undefined;
    this.revokeGroupMemoryFor(undefined);
    this.lease = { id, botId, expires: this.now() + lifetime, connected, openMemory, moveTargets: new MemoryMoveTargets(), execution };
    return { id, url: `${origin}/#${id}` };
  }

  async openGroupMemory(groupId: string, connected: () => boolean, name: GroupMemoryLease['name'], panel: GroupMemoryLease['panel'],
    closed: GroupMemoryLease['closed'], owner?: symbol, reviewRetry?: GroupMemoryLease['reviewRetry']) {
    const denied = 'This Group memory cannot be opened now.';
    if (!connected() || name() === undefined) throw new Error(denied);
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(new Error(denied));
    this.groupMemoryOpening.get(owner)?.();
    this.groupMemoryOpening.set(owner, cancel);
    try {
      const binding = this.binding ??= this.listen();
      const origin = await Promise.race([binding, cancelled.promise]);
      if (this.groupMemoryOpening.get(owner) !== cancel || binding !== this.binding || origin !== this.origin ||
          !connected() || name() === undefined) throw new Error(denied);
      const id = randomBytes(32).toString('hex');
      // Only legacy in-process opens share the Bot profile/creation slot.
      if (owner === undefined) {
        this.lease = undefined;
        this.createLease = undefined;
      }
      this.revokeGroupMemoryFor(owner);
      const lease: GroupMemoryLease = { id, groupId, owner, expires: this.now() + lifetime, connected, name, panel, closed, reviewRetry,
        moveTargets: new MemoryMoveTargets(), expiry: setTimeout(() => this.revokeGroupMemory(lease), lifetime).unref() };
      this.groupMemoryLeases.set(id, lease);
      return { id, url: `${origin}/group-memory#${id}` };
    } finally {
      if (this.groupMemoryOpening.get(owner) === cancel) this.groupMemoryOpening.delete(owner);
    }
  }

  private revokeGroupMemory(lease: GroupMemoryLease) {
    this.groupMemoryLeases.delete(lease.id);
    clearTimeout(lease.expiry);
  }

  private revokeGroupMemoryFor(owner: symbol | undefined) {
    for (const lease of this.groupMemoryLeases.values()) if (lease.owner === owner) this.revokeGroupMemory(lease);
  }

  async openCreation(connected: () => boolean, actions: Pick<CreateLease, 'catalog' | 'create' | 'notify' | 'resume' | 'acknowledge'>): Promise<{ id: string; url: string }> {
    if (!connected()) throw new Error('Open Bot creation from the local Threadbear app.');
    const origin = await (this.binding ??= this.listen());
    if (!connected()) throw new Error('Open Bot creation from the local Threadbear app.');
    const id = randomBytes(32).toString('hex');
    this.lease = undefined;
    this.revokeGroupMemoryFor(undefined);
    this.createLease = { id, expires: this.now() + lifetime, connected, ...actions };
    return { id, url: `${origin}/create#${id}` };
  }

  async openSchedule(panel: SchedulePanel, connected: () => boolean, owner?: symbol) {
    const cancelled = Promise.withResolvers<never>();
    const cancel = () => cancelled.reject(new Error('Scheduled Tasks are unavailable.'));
    this.scheduleOpening.get(owner)?.();
    this.scheduleOpening.set(owner, cancel);
    try {
      const binding = this.binding ??= this.listen();
      const origin = await Promise.race([binding, cancelled.promise]);
      if (this.scheduleOpening.get(owner) !== cancel || binding !== this.binding || origin !== this.origin) {
        throw new Error('Scheduled Tasks are unavailable.');
      }
      const lease = new SchedulePanelLease(this.now);
      const opened = lease.open(origin, panel, connected);
      // A failed open must not revoke the last valid selection.
      this.revokeSchedule(this.scheduleSelections.get(owner));
      const expiry = setTimeout(() => this.revokeSchedule(this.scheduleById.get(opened.id)), scheduleLifetime).unref();
      const selection = { owner, id: opened.id, lease, expiry };
      this.scheduleSelections.set(owner, selection);
      this.scheduleById.set(opened.id, selection);
      return opened;
    } finally {
      if (this.scheduleOpening.get(owner) === cancel) this.scheduleOpening.delete(owner);
    }
  }

  async openTaskView(view: TaskView, connected: () => boolean, owner?: symbol) {
    if (!owner || !connected() || !view.view()) throw new Error(taskDenied);
    const origin = await (this.binding ??= this.listen());
    if (origin !== this.origin || !connected() || !view.view()) throw new Error(taskDenied);
    const id = randomBytes(32).toString('hex');
    for (const row of this.taskSelections.values()) if (row.owner === owner) this.revokeTask(row);
    const selection = { owner, id, connected, view, expiresAt: this.now() + lifetime,
      expiry: setTimeout(() => this.revokeTask(selection), lifetime).unref() };
    this.taskSelections.set(id, selection);
    return { id, url: `${origin}/task-view#${id}` };
  }

  private revokeTask(selection: TaskSelection) {
    this.taskSelections.delete(selection.id);
    clearTimeout(selection.expiry);
  }

  async openGroupSettings(view: GroupSettingsView, connected: () => boolean, owner?: symbol) {
    if (!owner || !connected() || !view.view()) throw new Error(groupSettingsDenied);
    const origin = await (this.binding ??= this.listen());
    if (origin !== this.origin || !connected() || !view.view()) throw new Error(groupSettingsDenied);
    const id = randomBytes(32).toString('hex');
    for (const row of this.groupSettingsSelections.values()) if (row.owner === owner) this.revokeGroupSettings(row);
    const selection = { id, owner, connected, view, expires: this.now() + lifetime, moveTargets: new MemoryMoveTargets(),
      expiry: setTimeout(() => this.revokeGroupSettings(selection), lifetime).unref() };
    this.groupSettingsSelections.set(id, selection);
    return { id, url: `${origin}/group-settings#${id}` };
  }

  private revokeGroupSettings(selection: GroupSettingsSelection) {
    this.groupSettingsSelections.delete(selection.id);
    clearTimeout(selection.expiry);
  }

  groupSettingsOpen(id: string, owner: symbol, groupId: string): boolean {
    const selected = this.groupSettingsSelections.get(id);
    return selected !== undefined && selected.owner === owner && selected.expires > this.now() &&
      selected.connected() && selected.view.view()?.room.id === groupId;
  }

  disconnectSchedule(owner: symbol) {
    this.groupMemoryOpening.get(owner)?.();
    this.groupMemoryOpening.delete(owner);
    this.revokeGroupMemoryFor(owner);
    this.scheduleOpening.get(owner)?.();
    this.scheduleOpening.delete(owner);
    this.revokeSchedule(this.scheduleSelections.get(owner));
    for (const row of this.taskSelections.values()) if (row.owner === owner) this.revokeTask(row);
    for (const row of this.groupSettingsSelections.values()) if (row.owner === owner) this.revokeGroupSettings(row);
  }

  private revokeSchedule(selection: ScheduleSelection | undefined) {
    if (!selection || this.scheduleSelections.get(selection.owner) !== selection) return;
    this.scheduleSelections.delete(selection.owner);
    this.scheduleById.delete(selection.id);
    clearTimeout(selection.expiry);
    selection.lease.close();
  }

  close(id: string, acknowledgedCreation?: string, owner?: symbol) {
    const selection = this.scheduleSelections.get(owner);
    if (selection?.id === id) this.revokeSchedule(selection);
    const task = this.taskSelections.get(id);
    if (task && task.owner === owner) this.revokeTask(task);
    const settings = this.groupSettingsSelections.get(id);
    if (settings && settings.owner === owner) this.revokeGroupSettings(settings);
    if (this.lease?.id === id) this.lease = undefined;
    const group = this.groupMemoryLeases.get(id);
    if (group && group.owner === owner) this.revokeGroupMemory(group);
    const view = this.createLease;
    if (view?.id !== id) return;
    this.createLease = undefined;
    if (acknowledgedCreation && view.deliveredOperation === acknowledgedCreation && view.expires > this.now() && view.connected()) {
      view.acknowledge?.(acknowledgedCreation);
    }
  }

  async dispose() {
    for (const cancel of this.groupMemoryOpening.values()) cancel();
    this.groupMemoryOpening.clear();
    for (const lease of this.groupMemoryLeases.values()) this.revokeGroupMemory(lease);
    for (const cancel of this.scheduleOpening.values()) cancel();
    this.scheduleOpening.clear();
    for (const selection of this.scheduleSelections.values()) this.revokeSchedule(selection);
    for (const selection of this.taskSelections.values()) this.revokeTask(selection);
    for (const selection of this.groupSettingsSelections.values()) this.revokeGroupSettings(selection);
    this.lease = undefined;
    this.createLease = undefined;
    const server = this.server;
    this.server = undefined;
    this.binding = undefined;
    this.origin = undefined;
    if (server) {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  }

  private listen(): Promise<string> {
    return new Promise((resolve, reject) => {
      const server = createServer({ requestTimeout: 6_000, headersTimeout: 5_000, keepAliveTimeout: 1_000 }, (req, res) => {
        this.serve(req, res).catch(() => {
          if (!res.headersSent) json(res, 500, { error: 'Could not open the Bot profile.' });
          else res.end();
        });
      });
      this.server = server;
      server.unref();
      server.once('error', error => {
        if (this.server === server) {
          this.server = undefined;
          this.binding = undefined;
        }
        reject(error);
      });
      server.listen(0, loopback, () => {
        const address = server.address();
        if (!address || typeof address === 'string') { reject(new Error('The Bot profile listener is unavailable.')); return; }
        this.origin = `http://${loopback}:${address.port}`;
        resolve(this.origin);
      });
    });
  }

  private read(botId: string): Profile | undefined {
    try {
      return this.ports.read(botId);
    } catch {
      return undefined;
    }
  }

  private approved(req: IncomingMessage): Lease | undefined {
    const current = this.lease;
    if (current && current.id === req.headers['x-threadbear-profile'] && current.expires > this.now() && current.connected()) return current;
    return undefined;
  }

  private async serveGroupSettings(req: IncomingMessage, res: ServerResponse, selection?: GroupSettingsSelection) {
    const forbidden = () => json(res, 403, { error: groupSettingsDenied });
    if (!selection || req.method !== 'POST' || req.headers.origin !== this.origin) return forbidden();
    const current = () => this.groupSettingsSelections.get(selection.id) === selection &&
      selection.expires > this.now() && selection.connected();
    if (!current()) return forbidden();
    if (memoryRoutes.has(req.url ?? '')) {
      return this.serveMemory(req, res, selection, lang => selection.view.panel(lang, selection.moveTargets), current);
    }
    if (!groupSettingsRoutes.has(req.url ?? '')) return forbidden();
    const raw = await jsonBody(req, maxBody);
    if (!current()) return forbidden();
    if (req.url === '/api/group-settings/save') {
      const input = groupSettingsCommand.safeParse(raw);
      if (!input.success) return json(res, 400, { error: 'Choose one Group setting to save.' });
      try {
        const result = await selection.view.save(input.data, current);
        return current() ? json(res, 200, result) : forbidden();
      } catch {
        return current() ? json(res, 503, { error: 'Retry the same change to confirm it was saved.' }) : forbidden();
      }
    }
    if (!z.strictObject({}).safeParse(raw).success) return json(res, 400, { error: groupSettingsDenied });
    const data = req.url === '/api/group-settings' ? selection.view.view() : { count: selection.view.countMemory() };
    return data && current() ? json(res, 200, data) : forbidden();
  }

  private async serve(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    if (req.socket.remoteAddress !== loopback || `http://${req.headers.host}` !== this.origin) {
      return json(res, 403, { error: 'Open the Bot profile from Threadbear.' });
    }
    if (req.url?.startsWith('/api/schedule-panel/')) {
      const id = req.headers['x-threadbear-schedule'];
      const selection = typeof id === 'string' ? this.scheduleById.get(id) : undefined;
      const origin = this.origin;
      if (!selection || req.method !== 'POST' || req.headers.origin !== origin) return json(res, 403, { error: scheduleDenied });
      return selection.lease.serve(req, res, origin, (reply, status, body) => {
        // Here a 403 means the lease is no longer current, not a foreign Origin or method.
        if (status === 403) this.revokeSchedule(selection);
        json(reply, status, body);
      }, jsonBody);
    }
    if (taskRoutes.has(req.url ?? '')) {
      const key = req.headers['x-threadbear-profile'];
      const selection = typeof key === 'string' ? this.taskSelections.get(key) : undefined;
      if (!selection || req.method !== 'POST' || req.headers.origin !== this.origin) return json(res, 403, { error: taskDenied });
      const current = () => this.taskSelections.get(selection.id) === selection &&
        selection.expiresAt > this.now() && selection.connected();
      try {
        if (!current()) return json(res, 403, { error: taskDenied });
        const input = await jsonBody(req, req.url === '/api/task-view/send' ? maxTaskFollowupBody : 1024);
        if (!current()) return json(res, 403, { error: taskDenied });
        if (req.url === '/api/task-view') {
          if (!z.strictObject({}).safeParse(input).success) return json(res, 400, { error: taskDenied });
          const view = selection.view.view();
          return view && current() ? json(res, 200, view) : json(res, 403, { error: taskDenied });
        }
        const result = req.url === '/api/task-view/send' ? selection.view.send(taskSendRequest.parse(input), current)
          : req.url === '/api/task-view/stop' ? await selection.view.stop(taskStopRequest.parse(input), current)
            : await selection.view.read(taskPageRequest.parse(input), selection.id, current);
        return current() ? json(res, 200, result) : json(res, 403, { error: taskDenied });
      } catch (error) {
        if (current() && error instanceof RpcError && error.code === ErrorCode.busy) return json(res, 409, { error: error.message });
        return json(res, 403, { error: taskDenied });
      }
    }
    const key = req.headers['x-threadbear-profile'];
    const groupSettings = typeof key === 'string' ? this.groupSettingsSelections.get(key) : undefined;
    if (groupSettingsRoutes.has(req.url ?? '') || groupSettings) return this.serveGroupSettings(req, res, groupSettings);
    if (req.method === 'GET') {
      if (/^\/schedule-panel(?:\?lang=(?:en|ja)&theme=(?:light|dark))?$/.test(req.url ?? '')) {
        return send(res, 200, 'text/html; charset=utf-8', '<!doctype html><meta charset="utf-8"><title>Scheduled Tasks</title><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/profile.css"><link rel="stylesheet" href="/schedule-panel.css"><main id="root"></main><script type="module" src="/schedule-panel.js"></script>');
      }
      if (req.url === '/schedule-panel.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('schedule-port/panel.css', source)));
      if (req.url === '/schedule-panel.js') {
        res.setHeader('Content-Encoding', 'gzip');
        return send(res, 200, 'text/javascript; charset=utf-8', readFileSync(new URL('schedule-port/panel.js.gz', source)));
      }
      if (/^\/create(?:\?lang=(?:en|ja)&theme=(?:light|dark))?$/.test(req.url ?? '')) return send(res, 200, 'text/html; charset=utf-8', createHtml);
      if (req.url === '/create.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('create.css', source)));
      if (req.url === '/create.js') {
        res.setHeader('Content-Encoding', 'gzip');
        return send(res, 200, 'text/javascript; charset=utf-8', readFileSync(new URL('create.js.gz', source)));
      }
      if (req.url === '/' || /^\/\?lang=(?:en|ja)&theme=(?:light|dark)$/.test(req.url ?? '')) return send(res, 200, 'text/html; charset=utf-8', html);
      if (/^\/(?:group-memory|group-settings|task-view)(?:\?lang=(?:en|ja)&theme=(?:light|dark))?$/.test(req.url ?? '')) return send(res, 200, 'text/html; charset=utf-8', html);
      if (req.url === '/profile.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('profile-cards.css', source)));
      if (req.url === '/avatar.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('avatar.css', source)));
      if (req.url === '/memory.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('memory-dialog.css', source)));
      if (req.url === '/tidy.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('tidy-card-port/tidy-card.css', source)));
      if (req.url === '/layout.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('profile-layout.css', source)));
      if (req.url === '/profile.js') {
        res.setHeader('Content-Encoding', 'gzip');
        return send(res, 200, 'text/javascript; charset=utf-8', readFileSync(new URL('profile.js.gz', source)));
      }
    }
    const count = req.method === 'GET' && req.url === '/api/memory-count';
    const navigate = req.method === 'POST' && req.url === '/api/open-memory';
    const memory = req.method === 'POST' && memoryRoutes.has(req.url ?? '') ? this.ports.memoryPanel : undefined;
    const profileRequest = req.url === '/api/profile' && (req.method === 'GET' || req.method === 'PATCH');
    const execution = req.url === '/api/execution-settings' && (req.method === 'GET' || req.method === 'PATCH');
    const setAppearance = req.url === '/api/appearance' && req.method === 'PATCH' ? this.ports.updateAppearance : undefined;
    const library = req.url?.split('?')[0] === libraryPath ? this.ports.avatarLibrary : undefined;
    if (req.url?.startsWith('/api/creation/')) {
      return this.serveCreation(req, res);
    }
    const creation = this.createLease;
    if (library && creation && creation.id === req.headers['x-threadbear-profile']) {
      const active = () => this.createLease === creation && creation.expires > this.now() && creation.connected();
      if (!active()) return json(res, 403, { error: 'Reopen Bot creation in Threadbear.' });
      return this.serveLibrary(req, res, library, active);
    }
    const group = typeof key === 'string' ? this.groupMemoryLeases.get(key) : undefined;
    if (group) {
      const current = () => this.groupMemoryLeases.get(group.id) === group && group.expires > this.now() && group.connected() && group.name() !== undefined;
      const forbidden = () => json(res, 403, { error: groupMemoryDenied });
      if (req.headers.origin !== undefined && req.headers.origin !== this.origin) return forbidden();
      if (!current()) return forbidden();
      if (req.method === 'GET' && req.url === '/api/group-memory') {
        const offer = group.reviewRetry?.();
        if (!offer) group.retryOffer = undefined;
        else if (group.retryOffer?.generation !== offer.generation) {
          group.retryOffer = { generation: offer.generation, token: randomBytes(32).toString('hex') };
        }
        return json(res, 200, { id: group.groupId, name: group.name(), group: true, reviewRetry: group.retryOffer?.token });
      }
      if (req.method !== 'POST' || req.headers.origin !== this.origin) return forbidden();
      if (req.url === '/api/group-memory/close') {
        this.revokeGroupMemory(group);
        json(res, 200, {});
        group.closed({ id: group.id, groupId: group.groupId });
        return;
      }
      if (req.url === '/api/group-memory/retry-review') {
        if (!group.reviewRetry) return forbidden();
        const parsed = z.strictObject({ token: z.string().regex(/^[a-f0-9]{64}$/) }).safeParse(await jsonBody(req, 1024));
        if (!current()) return forbidden();
        if (!parsed.success) return json(res, 400, { error: 'Choose the current Group review retry.' });
        const offer = group.reviewRetry();
        const saved = group.retryOffer;
        const accepted = () => current() && group.retryOffer === saved && group.reviewRetry?.()?.generation === offer?.generation;
        const conflict = () => json(res, 409, { error: 'Reload this Group memory and try again.' });
        if (!offer || !saved || saved.generation !== offer.generation || saved.token !== parsed.data.token || group.retryPending) return conflict();
        group.retryPending = true;
        try {
          const complete = await offer.run(accepted);
          if (!current()) return forbidden();
          return complete ? json(res, 200, { saved: true }) : conflict();
        } finally {
          group.retryPending = undefined;
        }
      }
      if (memoryRoutes.has(req.url ?? '')) return this.serveMemory(req, res, group, language => group.panel(language, group.moveTargets), current);
      return forbidden();
    }
    if (!profileRequest && !execution && !count && !navigate && !setAppearance && !library && !memory) {
      return json(res, 404, { error: 'There is no such Bot profile resource.' });
    }
    const lease = this.approved(req);
    const profile = lease && this.read(lease.botId);
    const forbidden = () => json(res, 403, { error: 'Reopen this Bot profile in Threadbear.' });
    if (!lease || !profile) return forbidden();
    if (execution) {
      const settings = lease.execution;
      if (!settings) return json(res, 404, { error: 'Execution settings are unavailable on this Runner.' });
      if (req.method === 'GET') {
        const view = settings.view();
        return view ? json(res, 200, view) : forbidden();
      }
      if (req.headers.origin !== this.origin) return forbidden();
      const raw = await jsonBody(req, 4096);
      if (this.approved(req) !== lease || !this.read(lease.botId)) return forbidden();
      const input = executionEdit.safeParse(raw);
      if (!input.success) return json(res, 400, { error: 'Choose a valid Bot model or thinking level.' });
      try {
        return json(res, 200, settings.save(input.data));
      } catch (error) {
        if (error instanceof ProfileExecutionUnconfirmed) {
          return json(res, 503, { error: 'Retry to confirm the saved Bot settings.' });
        }
        return json(res, 409, { error: error instanceof Error ? error.message : 'Could not save the Bot execution settings.' });
      }
    }
    if (library) return this.serveLibrary(req, res, library, () => this.approved(req) === lease && this.read(lease.botId) !== undefined);
    if (count) {
      const panel = this.ports.memoryPanel?.(lease.botId, 'en');
      return json(res, 200, { count: panel?.entries().entries.length ?? this.ports.countMemory(lease.botId) });
    }
    if (req.method === 'GET') return json(res, 200, publicProfile(profile));
    if (req.headers.origin !== this.origin) return forbidden();
    if (memory) return this.serveMemory(req, res, lease, language => memory(lease.botId, language, lease.moveTargets), () => this.approved(req) === lease && this.read(lease.botId) !== undefined);
    if (navigate) {
      if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? '0') !== 0) {
        return json(res, 400, { error: 'Choose Manage on the selected Bot.' });
      }
      if (!lease.memoryOpened) {
        lease.memoryOpened = true;
        lease.openMemory({ id: lease.id, botId: lease.botId });
      }
      return json(res, 200, {});
    }
    const raw = await jsonBody(req, setAppearance ? maxAppearanceBody : maxBody);
    const current = () => this.approved(req) === lease && this.read(lease.botId) !== undefined;
    if (!current()) return forbidden();
    try {
      if (setAppearance) {
        const fields = appearance.safeParse(raw).data;
        if (!fields) return json(res, 400, { error: 'Choose a valid Bot character, photo, or color.' });
        const { expectedRevision, ...patch } = fields;
        const saved = await setAppearance(lease.botId, expectedRevision, patch, current);
        return current() ? json(res, 200, { bot: publicProfile(saved) }) : forbidden();
      }
      const body = edit.safeParse(raw).data;
      if (!body) return json(res, 400, { error: 'Choose one valid profile field to save.' });
      const { expectedRevision, ...field } = body;
      const saved = await this.ports.update(lease.botId, expectedRevision, field, current);
      return current() ? json(res, 200, { bot: publicProfile(saved) }) : forbidden();
    } catch (error) {
      return current() ? json(res, 409, { error: error instanceof Error ? error.message : 'Could not save that profile.' }) : forbidden();
    }
  }

  private async serveCreation(req: IncomingMessage, res: ServerResponse) {
    const lease = this.createLease;
    const active = () => lease && this.createLease === lease && lease.id === req.headers['x-threadbear-profile'] &&
      lease.expires > this.now() && lease.connected();
    const forbidden = () => json(res, 403, { error: 'Reopen Bot creation in Threadbear.' });
    if (!lease || !active()) return forbidden();
    if (req.method === 'GET' && req.url === '/api/creation/catalog') return json(res, 200, lease.catalog());
    if (req.method === 'POST' && req.url === '/api/creation/cancel') {
      if (req.headers.origin !== this.origin) return forbidden();
      this.close(lease.id);
      json(res, 200, {});
      lease.notify?.({ id: lease.id });
      return;
    }
    const resume = req.url === '/api/creation/resume';
    if (req.method !== 'POST' || (!resume && req.url !== '/api/creation/submit')) return json(res, 404, { error: 'There is no such Bot creation operation.' });
    if (req.headers.origin !== this.origin) return forbidden();
    const raw = await jsonBody(req, resume ? 1024 : maxAppearanceBody + 128 * 1024);
    if (!active()) return forbidden();
    const draft = resume ? undefined : createDraft.safeParse(raw).data;
    const operationId = draft?.operationId ?? (resume ? z.strictObject({ operationId: z.uuid() }).safeParse(raw).data?.operationId : undefined);
    if (!operationId) return json(res, 400, { error: 'Choose valid Bot settings.' });
    let result: CreateBotResult;
    try {
      if (draft) result = lease.create(draft);
      else if (lease.resume) result = lease.resume(operationId);
      else return json(res, 404, { error: 'There is no previous Bot creation to open.' });
    }
    catch (error) {
      return json(res, error instanceof ProfileCreationUnconfirmed ? 503 : 409, {
        error: error instanceof Error ? error.message : 'Could not create the Bot.',
      });
    }
    lease.deliveredOperation = operationId;
    json(res, 200, result);
    lease.notify?.({ id: lease.id, operationId, result });
  }

  private async serveMemory(req: IncomingMessage, res: ServerResponse, lease: MemorySession, panel: (language: MemoryPanelLanguage) => MemoryPanel, isCurrent: () => boolean) {
    const authorize = () => { if (!isCurrent()) throw new Error('Reopen this memory in Threadbear.'); };
    try {
      const body = await jsonBody(req, 16 * 1024);
      authorize();
      if (req.url === '/api/memory-history') {
        const input = memoryHistoryInput.safeParse(body).data;
        if (!input) return json(res, 400, { error: 'Choose a memory history page.' });
        return json(res, 200, panel(input.language).history(input.before));
      }
      if (req.url === '/api/memory-change') {
        const input = memoryChangeInput.safeParse(body).data;
        if (!input) return json(res, 400, { error: 'Choose a change to the selected Bot’s memory.' });
        const { revision } = panel(input.language).change(input);
        return json(res, 200, { revision });
      }
      if (req.url === '/api/memory-move') {
        const input = memoryMoveInput.safeParse(body).data;
        if (!input) return json(res, 400, { error: 'Choose a note and a destination.' });
        return json(res, 200, panel(input.language).move(input));
      }
      if (req.url === '/api/memory-view') {
        const input = summaryInput.safeParse(body).data;
        if (!input) return json(res, 400, { error: 'Choose how to open the selected Bot’s memory.' });
        const service = panel(input.language);
        const { entries, fingerprint } = service.snapshot();
        if (lease.summary?.fingerprint !== fingerprint) lease.summary = undefined;
        if (entries.length && service.canAsk && !lease.summary?.pending && (input.regenerate || (input.summarize && !lease.summary))) {
          const summary: NonNullable<Lease['summary']> = { fingerprint, pending: true };
          lease.summary = summary;
          service.summary(authorize).then(({ text, at }) => { summary.result = { text, at }; }, (error: unknown) => {
            summary.error = error instanceof Error ? error.message : 'The summary could not be written.';
          }).finally(() => { delete summary.pending; }).catch(() => {});
        }
        const summary = lease.summary;
        return json(res, 200, { fingerprint, canAsk: service.canAsk, activeCount: entries.length, ...service.entries(), summary: summary?.result ?? null,
          fresh: entries.length === 0 || Boolean(summary?.result), summarizing: Boolean(summary?.pending), error: summary?.error ?? null });
      }
      const input = questionInput.safeParse(body).data;
      if (!input) return json(res, 400, { error: 'Enter a question or change for the selected Bot.' });
      const service = panel(input.language);
      const questions = lease.questions ??= new Map();
      const hash = createHash('sha256').update(JSON.stringify([input.language, input.text])).digest('hex');
      let previous = questions.get(input.operationId);
      if (previous && previous.hash !== hash) throw new Error('The operation id already belongs to another question.');
      if (!previous) {
        if (questions.size >= 100) throw new Error('Reopen the Bot’s memory to ask another question.');
        previous = { hash, result: service.ask(input.text, input.operationId, authorize).then(result => ({ ...result, fingerprint: service.snapshot().fingerprint })) };
        questions.set(input.operationId, previous);
      }
      const result = await previous.result;
      authorize();
      if (result.fingerprint !== service.snapshot().fingerprint) throw new Error('These notes changed. Ask again with the current notes.');
      return json(res, 200, result);
    } catch (error) {
      if (!isCurrent()) return json(res, 403, { error: 'Reopen this memory in Threadbear.' });
      return json(res, 409, { error: error instanceof Error ? error.message : 'Could not use the selected Bot’s memory.' });
    }
  }

  private async serveLibrary(req: IncomingMessage, res: ServerResponse, library: AvatarLibrary, isCurrent: () => boolean) {
    const forbidden = () => json(res, 403, { error: 'Reopen this Bot profile in Threadbear.' });
    const authorize = () => {
      if (!isCurrent()) throw new Error('Reopen this Bot profile in Threadbear.');
    };
    try {
      if (req.method === 'GET') {
        const search = new URLSearchParams(req.url?.slice(libraryPath.length + 1));
        const query = libraryPage.safeParse(Object.fromEntries(search));
        if (search.size !== new Set(search.keys()).size || !query.success) return json(res, 400, { error: 'Choose a valid page of photos.' });
        const page = await library.avatarLibraryView(query.data, authorize);
        authorize();
        return json(res, 200, page);
      }
      if (req.headers.origin !== this.origin) return forbidden();
      if (req.url !== libraryPath || (req.method !== 'POST' && req.method !== 'DELETE')) {
        return json(res, 404, { error: 'There is no such photo library operation.' });
      }
      const body = await jsonBody(req, req.method === 'POST' ? batchSize * maxAppearanceBody : 1024);
      authorize();
      if (req.method === 'DELETE') {
        const selected = photoId.safeParse(body);
        if (!selected.success) return json(res, 400, { error: 'Choose a photo from the library.' });
        const removed = await library.avatarLibraryDelete(selected.data.id, authorize);
        authorize();
        return json(res, 200, { removed });
      }
      const batch = photos.safeParse(body);
      if (!batch.success) return json(res, 400, { error: 'Choose a valid batch of photos.' });
      const report = await library.avatarLibraryImport(batch.data.items, authorize);
      authorize();
      return json(res, 200, report);
    } catch (error) {
      if (!isCurrent()) return forbidden();
      return json(res, 409, { error: error instanceof Error ? error.message : 'Could not use the Bot photo library.' });
    }
  }
}

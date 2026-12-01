import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { z } from 'zod';
import type { BotAppearancePatch } from './repository.ts';
import type { BotReviews } from './reviews.ts';
import { MEMORY_LIMITS } from './ported/memory-entries.js';
import { copyAppearance, MAX_AVATAR_IMAGE } from './ported/roster-copy.js';
import type { AvatarLibrary } from './ported/avatar-library.js';
import { EFFORT_LEVELS, PERMISSION_MODES } from '../protocol.ts';
import { memoryQuestionMax, type MemoryPanel, type MemoryPanelLanguage } from './memory-panel.ts';
import { groupPanelTarget, groupPanelEdit, groupPanelRevision, groupPanelDestination,
  type GroupPanelConnection, type GroupPanelPorts } from './group-settings-panel.ts';
import { taskPanelTarget, taskPanelAction, type TaskPanel } from './task-conversation-panel.ts';
import { schedulePanelTarget, schedulePanelAction, type conversationSchedulePanel } from './conversation-schedule-panel.ts';

import { chiefGrantsAction, chiefGrantsPanel, chiefGrantsTarget, type ChiefGrantsPorts } from './chief-grants-panel.ts';

type Profile = { id: string; name: string; role: string; instructions: string; revision: number; color?: unknown; avatar?: unknown };
type Patch = Pick<Profile, 'name'> | Pick<Profile, 'role'> | Pick<Profile, 'instructions'>;
type Ports = {
  read: (botId: string) => Profile | undefined;
  countMemory: (botId: string) => number;
  memoryPanel?: (botId: string, language: MemoryPanelLanguage) => MemoryPanel;
  update: (botId: string, revision: number, patch: Patch) => Profile;
  execution?: (botId: string) => object;
  saveExecution?: (botId: string, input: z.infer<typeof executionEdit>) => Profile;
  updateAppearance?: (botId: string, revision: number, patch: BotAppearancePatch) => Profile;
  avatarLibrary?: AvatarLibrary;
  management?: {
    read: (botId: string) => (Record<string, unknown> & { canChooseFolder?: boolean; canMakePrivate?: boolean }) | undefined;
    write: (botId: string, expectedRevision: number, change: z.infer<typeof managementAction>) => Profile | Promise<Profile>;
    picked?: (botId: string, expectedRevision: number, purpose: FolderPurpose, folder: string) => Profile | Promise<Profile>;
  };
  now?: () => number;
};
export type ProfileMemoryRequest = { id: string; botId: string };
type SummaryResult = { text: string; at: number };
type SummaryState = {
  saved?: { key: string; boundary?: string; sources?: readonly string[]; result: SummaryResult };
  attempt?: { key: string; pending: true } | { key: string; pending: false };
};
function summarySnapshot(service: MemoryPanel) {
  const snapshot = service.snapshot();
  const { fingerprint, summaryVisibility: visibility } = snapshot;
  const key = visibility ? JSON.stringify([fingerprint, visibility.boundary, visibility.sources]) : fingerprint;
  return { fingerprint, key, visibility, entries: snapshot.entries, activeCount: snapshot.entries.length, canAsk: service.canSummarize };
}

function pruneSummary(state: SummaryState, current: ReturnType<typeof summarySnapshot>) {
  if (!current.canAsk || !current.activeCount) {
    delete state.saved;
    delete state.attempt;
    return;
  }
  if (state.attempt?.key !== current.key) delete state.attempt;
  const { saved } = state;
  if (!saved) return;
  const { visibility } = current;
  if (visibility && saved.boundary === visibility.boundary && saved.sources && visibility.allowsText(saved.result.text)) {
    const available = new Set(visibility.sources);
    if (saved.sources.every(source => available.delete(source))) return;
  } else if (!visibility && saved.key === current.key) {
    // A panel without the proof keeps its original exact-snapshot cache only.
    return;
  }
  delete state.saved;
}
type MemorySession = {
  id: string;
  summary?: SummaryState;
  questions?: Map<string, { hash: string; result: Promise<Awaited<ReturnType<MemoryPanel['ask']>> & { fingerprint: string }> }>;
};
type PendingFolder = { pendingFolder?: { id: string; finish: (path: string | null) => void } };
type Lease = MemorySession & ProfileMemoryRequest & PendingFolder & {
  expires: number; connected: () => boolean; openMemory: (request: ProfileMemoryRequest) => void; memoryOpened?: true;
  folders?: ProfileFolderConnection;
};
type GroupLease = PendingFolder & {
  id: string; groupId: string; details: boolean; expires: number; connected: () => boolean;
  desktop: GroupPanelConnection; ports: GroupPanelPorts;
};
type FolderPurpose = 'work' | 'private';
export type ProfileFolderRequest = ProfileMemoryRequest & { requestId: string; purpose: FolderPurpose };
export type ProfileFolderConnection = { owner: symbol; request: (prompt: ProfileFolderRequest) => void };
type MemoryOwner = { id: string; name: string; group?: true };
export type ConversationMemoryConnection = { owner: symbol; closed: (notice: { id: string }) => void };
type ReviewDecisions = {
  list: () => ReturnType<BotReviews['pendingProposals']>;
  decide: (input: z.infer<typeof proposalDecision>) => void;
};
type ConversationLease = ConversationMemoryConnection & {
  id: string;
  expires: number;
  connected: () => boolean;
};
type ConversationMemory = MemorySession & ConversationLease & {
  describe: () => MemoryOwner | undefined;
  panel: (language: MemoryPanelLanguage) => MemoryPanel;
  proposals?: ReviewDecisions;
};
type ConversationTasks = ConversationLease & { tasks: TaskPanel };
type SchedulePanel = ReturnType<typeof conversationSchedulePanel>;
type ConversationSchedules = ConversationLease & { schedules: SchedulePanel };
type ChiefGrants = ConversationLease & { chiefGrants: ReturnType<typeof chiefGrantsPanel> };
type PanelEndpoint<Input> = {
  path: string;
  schema: z.ZodType<Input>;
  unavailable: string;
  invalid: string;
  failure: string;
};
const taskEndpoint = {
  path: '/api/conversation-tasks', schema: taskPanelAction,
  unavailable: 'Reopen this conversation’s tasks in Threadbear.',
  invalid: 'Choose an action on a task in this conversation.', failure: 'Could not open this task.',
};
const scheduleEndpoint = {
  path: '/api/conversation-schedules', schema: schedulePanelAction,
  unavailable: 'Reopen this conversation’s scheduled tasks in Threadbear.',
  invalid: 'Choose an action on a scheduled task in this conversation.', failure: 'Could not change this scheduled task.',
};
const chiefGrantsEndpoint = {
  path: '/api/chief-grants', schema: chiefGrantsAction,
  unavailable: 'Reopen Chief grants in Threadbear.',
  invalid: 'Choose an action on this Chief’s grants.', failure: 'Could not save the Chief’s grants.',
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
const maxBody = 64 * 1024;
const maxAppearanceBody = MAX_AVATAR_IMAGE + 1024;
const libraryPath = '/api/avatar-library';
const batchSize = 20;
const libraryPage = z.strictObject({ offset: z.coerce.number().int().min(0).max(500).optional(), limit: z.coerce.number().int().min(1).max(48).optional() });
const photos = z.strictObject({ items: z.array(z.strictObject({ name: z.string().max(1024), image: z.string().max(MAX_AVATAR_IMAGE) })).min(1).max(batchSize) });
const photoId = z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/) });
const language = z.enum(['en', 'ja']);
const summaryInput = z.strictObject({ language, summarize: z.boolean().optional(), regenerate: z.boolean().optional(), entries: z.boolean().optional() });
const historyInput = z.strictObject({ language, pageContext: z.string().regex(/^[a-f0-9]{64}$/),
  before: z.string().max(64).optional(), revision: z.string().regex(/^[a-f0-9]{64}$/).optional() })
  .refine(input => (input.before === undefined) === (input.revision === undefined));
const memoryChangeInput = z.strictObject({
  language, pageContext: z.string().regex(/^[a-f0-9]{64}$/),
  scope: z.enum(['own', 'team', 'group']), operationId: z.uuid(),
  expectedRevision: z.union([z.literal('empty'), z.uuid()]),
  mutation: z.discriminatedUnion('op', [
    z.strictObject({ op: z.literal('pin'), entryId: z.string().min(1).max(128), pinned: z.boolean() }),
    z.strictObject({ op: z.literal('layer'), entryId: z.string().min(1).max(128), always: z.boolean() }),
    z.strictObject({ op: z.literal('move'), entryId: z.string().min(1).max(128), destination: z.hash('sha256'),
      destinationRevision: z.union([z.literal('empty'), z.uuid()]) }),
    z.strictObject({ op: z.literal('remove'), entryId: z.string().min(1).max(128) }),
    z.strictObject({ op: z.literal('restore'), changeId: z.uuid() }),
  ]),
});
const proposalDecision = z.strictObject({
  action: z.literal('decide'), reportId: z.uuid(), index: z.int().nonnegative(), operationId: z.uuid(),
  decision: z.enum(['accept', 'reject']), text: z.string().trim().min(1).max(MEMORY_LIMITS.entry).optional(),
}).refine(input => input.decision === 'accept' || input.text === undefined);
const proposalInput = z.union([z.strictObject({ action: z.literal('list') }), proposalDecision]);
const questionInput = z.strictObject({ language, text: z.string().trim().min(1).max(memoryQuestionMax), operationId: z.uuid() });
export const openProfilePanelInput = z.union([
  z.strictObject({ botId: z.uuid(), management: z.literal(true).optional() }), z.strictObject({ create: z.literal(true), start: z.strictObject({
    name: z.string().trim().max(40), brief: z.string().trim().max(30_000),
  }).optional() }),
  z.strictObject({ botMemory: z.strictObject({ botId: z.uuid(), conversationId: z.uuid(), threadId: z.uuid() }) }),
  z.strictObject({ groupMemory: z.strictObject({ groupId: z.uuid(), memberBotId: z.uuid().optional() }) }),
  z.strictObject({ groupSettings: groupPanelTarget }),
  z.strictObject({ chiefGrants: chiefGrantsTarget }),
  z.strictObject({ conversationTasks: taskPanelTarget }),
  z.strictObject({ conversationSchedules: schedulePanelTarget }),
]);
export const closeProfilePanelInput = z.strictObject({ id: z.string().regex(/^[a-f0-9]{64}$/), acknowledgedCreation: z.uuid().optional() });
const revision = z.int().positive();
const managementAction = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('workFolder'), folder: z.null() }),
  z.strictObject({ op: z.literal('permissionCeiling'), ceiling: z.enum(PERMISSION_MODES) }),
  z.strictObject({ op: z.literal('rosterFlags'), pinned: z.boolean().optional(), hidden: z.boolean().optional() }),
  z.strictObject({ op: z.literal('archive') }),
]).refine(change => change.op !== 'rosterFlags' || change.pinned !== undefined || change.hidden !== undefined);
const managementEdit = z.strictObject({ expectedRevision: revision, change: managementAction });
const folderPick = z.strictObject({ expectedRevision: revision, purpose: z.enum(['work', 'private']) });
const folderChoice = z.strictObject({
  id: z.string().regex(/^[a-f0-9]{64}$/), requestId: z.string().regex(/^[a-f0-9]{32}$/),
  folder: z.string().min(1).max(4096).nullable(),
});
const executionEdit = z.strictObject({
  expectedRevision: revision, generation: z.string().regex(/^[a-f0-9]{64}$/),
  model: z.string().max(256).nullable(), effort: z.enum(EFFORT_LEVELS).nullable().optional(),
});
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
const html = '<!doctype html><meta charset="utf-8"><title>Bot profile</title><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/profile.css"><link rel="stylesheet" href="/avatar.css"><link rel="stylesheet" href="/memory.css"><link rel="stylesheet" href="/layout.css"><div id="root"></div><script type="module" src="/profile.js"></script>';
const settingsHtml = html.replace('<link rel="stylesheet" href="/profile.css">', '<link rel="stylesheet" href="/create.css"><link rel="stylesheet" href="/profile.css">');
const groupSettingsHtml = settingsHtml.replace('<title>Bot profile</title>', '<title>Group</title>')
  .replace('<div id="root">', '<link rel="stylesheet" href="/group-settings.css"><div id="root">');
const chiefGrantsHtml = settingsHtml.replace('<title>Bot profile</title>', '<title>Chief grants</title>')
  .replace('<div id="root">', '<link rel="stylesheet" href="/chief-grants.css"><div id="root">');
const scheduleHtml = settingsHtml.replace('<title>Bot profile</title>', '<title>Scheduled tasks</title>')
  .replace('<div id="root">', '<link rel="stylesheet" href="/schedule.css"><div id="root">');
const taskHtml = html.replace('<title>Bot profile</title>', '<title>Tasks</title>')
  .replace('<div id="root">', '<link rel="stylesheet" href="/task-island.css"><div id="root">');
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
  private groupLease?: GroupLease;
  private createLease?: CreateLease;
  private readonly conversationRequests = new Map<symbol, symbol>();
  private readonly conversations = new Map<string, ConversationMemory | ConversationTasks | ConversationSchedules | ChiefGrants>();
  private readonly ports: Ports;
  private readonly now: () => number;

  constructor(ports: Ports) {
    this.ports = ports;
    this.now = ports.now ?? Date.now;
  }

  async open(botId: string, connected: () => boolean, openMemory: Lease['openMemory'], folders?: ProfileFolderConnection): Promise<{ id: string; url: string }> {
    if (!connected() || !this.read(botId)) throw new Error('This Bot profile cannot be edited now.');
    const origin = await (this.binding ??= this.listen());
    if (!connected() || !this.read(botId)) throw new Error('This Bot profile cannot be edited now.');
    const id = randomBytes(32).toString('hex');
    this.createLease = undefined;
    this.dropGroup();
    this.dropProfile();
    this.lease = { id, botId, expires: this.now() + lifetime, connected, openMemory, folders };
    return { id, url: `${origin}/#${id}` };
  }

  async openCreation(connected: () => boolean, actions: Pick<CreateLease, 'catalog' | 'create' | 'notify' | 'resume' | 'acknowledge'>): Promise<{ id: string; url: string }> {
    if (!connected()) throw new Error('Open Bot creation from the local Threadbear app.');
    const origin = await (this.binding ??= this.listen());
    if (!connected()) throw new Error('Open Bot creation from the local Threadbear app.');
    const id = randomBytes(32).toString('hex');
    this.dropGroup();
    this.dropProfile();
    this.createLease = { id, expires: this.now() + lifetime, connected, ...actions };
    return { id, url: `${origin}/create#${id}` };
  }

  async openGroup(groupId: string, details: boolean, connected: () => boolean, desktop: GroupPanelConnection,
    ports: GroupPanelPorts): Promise<{ id: string; url: string }> {
    const available = () => connected() && ports.read()?.room.id === groupId;
    const unavailable = () => new Error('This Group cannot be opened now.');
    if (!available()) throw unavailable();
    const origin = await (this.binding ??= this.listen());
    if (!available()) throw unavailable();
    this.dropProfile();
    this.dropGroup();
    this.createLease = undefined;
    const id = randomBytes(32).toString('hex');
    this.groupLease = { id, groupId, details, desktop, ports, connected, expires: this.now() + lifetime };
    return { id, url: `${origin}/group-settings#${id}` };
  }

  openConversationMemory(
    path: '/bot-memory' | '/group-memory', connection: ConversationMemoryConnection,
    connected: ConversationMemory['connected'], describe: ConversationMemory['describe'], panel: ConversationMemory['panel'],
    proposals?: ReviewDecisions,
  ): Promise<{ id: string; url: string }> {
    return this.openConversation(path, connection, connected, describe, { describe, panel, proposals });
  }

  openConversationTasks(connection: ConversationMemoryConnection, connected: () => boolean, tasks: TaskPanel) {
    return this.openConversation('/conversation-tasks', connection, connected, tasks.subject, { tasks });
  }

  openConversationSchedules(connection: ConversationMemoryConnection, connected: () => boolean, schedules: SchedulePanel) {
    return this.openConversation('/conversation-schedules', connection, connected, schedules.subject, { schedules });
  }

  openChiefGrants(connection: ConversationMemoryConnection, connected: () => boolean, ports: ChiefGrantsPorts) {
    const chiefGrants = chiefGrantsPanel(ports);
    return this.openConversation('/chief-grants', connection, connected, chiefGrants.subject, { chiefGrants });
  }

  private async openConversation(
    path: string, connection: ConversationMemoryConnection, connected: () => boolean, describe: () => object | undefined,
    contents: Pick<ConversationMemory, 'describe' | 'panel' | 'proposals'> | Pick<ConversationTasks, 'tasks'> | Pick<ConversationSchedules, 'schedules'> | Pick<ChiefGrants, 'chiefGrants'>,
  ): Promise<{ id: string; url: string }> {
    const unavailable = () => new Error('This conversation panel cannot be opened now.');
    if (!connected() || !describe()) throw unavailable();
    const request = Symbol();
    const { owner } = connection;
    this.conversationRequests.set(owner, request);
    try {
      const binding = this.binding ??= this.listen();
      const origin = await binding;
      if (this.conversationRequests.get(owner) !== request || this.binding !== binding || this.origin !== origin ||
          !connected() || !describe()) throw unavailable();
      const id = randomBytes(32).toString('hex');
      const previous = [...this.conversations.values()].find(view => view.owner === owner);
      this.conversations.set(id, { ...connection, id, expires: this.now() + lifetime, connected, ...contents });
      if (previous) {
        this.conversations.delete(previous.id);
        previous.closed({ id: previous.id });
      }
      return { id, url: `${origin}${path}#${id}` };
    } finally {
      if (this.conversationRequests.get(owner) === request) this.conversationRequests.delete(owner);
    }
  }

  closeConversationMemoryFor(owner: symbol) {
    if (this.lease?.folders?.owner === owner) this.dropProfile();
    if (this.groupLease?.desktop.owner === owner) this.dropGroup();
    this.conversationRequests.delete(owner);
    for (const [id, view] of this.conversations) {
      if (owner === view.owner) this.conversations.delete(id);
    }
  }

  close(id: string, acknowledgedCreation?: string, owner?: symbol) {
    const memory = this.conversations.get(id);
    if (memory && memory.owner === owner) this.conversations.delete(id);
    if (this.lease?.id === id && (!this.lease.folders || this.lease.folders.owner === owner)) this.dropProfile();
    if (this.groupLease?.id === id && this.groupLease.desktop.owner === owner) this.dropGroup();
    const view = this.createLease;
    if (view?.id !== id) return;
    this.createLease = undefined;
    if (acknowledgedCreation && view.deliveredOperation === acknowledgedCreation && view.expires > this.now() && view.connected()) {
      view.acknowledge?.(acknowledgedCreation);
    }
  }

  async dispose() {
    this.conversationRequests.clear();
    this.conversations.clear();
    this.dropProfile();
    this.dropGroup();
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

  chooseFolder(params: Record<string, unknown>, owner: symbol) {
    const choice = folderChoice.parse(params);
    const group = this.groupLease;
    if (group?.id === choice.id) {
      if (!group.connected() || group.expires <= this.now() || group.desktop.owner !== owner ||
          group.pendingFolder?.id !== choice.requestId) throw new Error('This Group folder dialog is closed.');
      group.pendingFolder.finish(choice.folder);
      return {};
    }
    const lease = this.lease;
    if (!lease || !lease.connected() || lease.expires <= this.now() || lease.folders?.owner !== owner ||
        lease.id !== choice.id || lease.pendingFolder?.id !== choice.requestId) {
      throw new Error('This Bot folder dialog is closed.');
    }
    lease.pendingFolder.finish(choice.folder);
    return {};
  }

  private dropProfile() {
    const lease = this.lease;
    this.lease = undefined;
    lease?.pendingFolder?.finish(null);
  }

  private dropGroup() {
    const lease = this.groupLease;
    this.groupLease = undefined;
    lease?.pendingFolder?.finish(null);
  }

  private askFolder(lease: PendingFolder, ask: (id: string) => void, res: ServerResponse) {
    return new Promise<string | null>(resolve => {
      const id = randomBytes(16).toString('hex');
      const closed = () => finish(null);
      const timeout = setTimeout(closed, 120_000);
      timeout.unref();
      function finish(path: string | null) {
        clearTimeout(timeout);
        res.off('close', closed);
        if (lease.pendingFolder?.id === id) delete lease.pendingFolder;
        resolve(path);
      }
      lease.pendingFolder = { id, finish };
      res.once('close', closed);
      try { ask(id); }
      catch { finish(null); }
    });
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
    if (!current || current.id !== req.headers['x-threadbear-profile']) return undefined;
    if (current.expires > this.now() && current.connected()) return current;
    current.summary = undefined;
    return undefined;
  }

  private async serveGroupSettings(req: IncomingMessage, res: ServerResponse) {
    const lease = this.groupLease;
    const active = () => !!lease && this.groupLease === lease && lease.expires > this.now() && lease.connected();
    const forbidden = () => json(res, 403, { error: 'Reopen this Group in Threadbear.' });
    if (!lease || req.headers['x-threadbear-profile'] !== lease.id || !active()) return forbidden();
    if (req.method === 'GET' && req.url === '/api/group-settings/view') {
      const snapshot = lease.ports.read();
      return snapshot ? json(res, 200, { snapshot, details: lease.details }) : forbidden();
    }
    if (req.headers.origin !== this.origin) return forbidden();
    const input = await jsonBody(req, maxBody);
    if (!active()) return forbidden();
    const previous = lease.ports.read();
    if (!previous) return forbidden();
    const bad = () => json(res, 400, { error: 'Choose a valid setting for this Group.' });
    const conflict = (message: string) => json(res, 409, {
      status: 'rejected', error: message, message, snapshot: active() ? lease.ports.read() : undefined,
    });
    if (req.method === 'POST' && req.url === '/api/group-settings/navigate') {
      const nav = groupPanelDestination.safeParse(input).data;
      if (!nav) return bad();
      if (nav.action === 'member' && (!previous.room.members.includes(nav.memberId) || !Object.hasOwn(previous.roster.byId, nav.memberId))) return forbidden();
      this.dropGroup();
      lease.desktop.navigate({ ...nav, id: lease.id, groupId: lease.groupId });
      return json(res, 200, {});
    }
    try {
      if (req.method === 'PATCH' && req.url === '/api/group-settings/edit') {
        const edit = groupPanelEdit.safeParse(input).data;
        if (!edit) return bad();
        if (edit.expectedRevision !== previous.room.revision) return conflict('The Group changed. Check its settings and try again.');
        await lease.ports.write(edit.expectedRevision, edit.changes);
      } else if (req.method === 'POST' && req.url === '/api/group-settings/folder') {
        const choice = groupPanelRevision.safeParse(input).data;
        if (!choice) return bad();
        if (choice.expectedRevision !== previous.room.revision || lease.pendingFolder) return conflict('The Group changed or its folder dialog is already open.');
        const folder = await this.askFolder(lease, requestId => lease.desktop.folder({
          id: lease.id, groupId: lease.groupId, requestId, purpose: 'work',
        }), res);
        if (res.destroyed) return;
        if (!active()) return forbidden();
        if (folder === null) return json(res, 200, { status: 'cancelled' });
        if (lease.ports.read()?.room.revision !== choice.expectedRevision) return conflict('The Group changed. Check its settings and try again.');
        await lease.ports.pick(choice.expectedRevision, folder);
      } else if (req.method === 'POST' && req.url === '/api/group-settings/archive') {
        const archive = groupPanelRevision.safeParse(input).data;
        if (!archive) return bad();
        if (archive.expectedRevision !== previous.room.revision) return conflict('The Group changed. Check its settings and try again.');
        await lease.ports.archive(archive.expectedRevision);
        if (!active()) return forbidden();
        this.dropGroup();
        lease.desktop.navigate({ action: 'archived', id: lease.id, groupId: lease.groupId });
        return json(res, 200, { status: 'archived' });
      } else {
        return json(res, 404, { error: 'There is no such Group settings resource.' });
      }
      const snapshot = active() && lease.ports.read();
      return snapshot ? json(res, 200, { status: 'saved', snapshot }) : forbidden();
    } catch (error) {
      return active() ? conflict(error instanceof Error ? error.message : 'Could not save Group settings.') : forbidden();
    }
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
    if (req.method === 'GET') {
      if (/^\/conversation-schedules(?:\?lang=(?:en|ja)&theme=(?:light|dark))?$/.test(req.url ?? '')) {
        return send(res, 200, 'text/html; charset=utf-8', scheduleHtml);
      }
      if (req.url === '/schedule.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('schedule-port/schedule.css', source)));
      if (/^\/(?:bot|group)-memory(?:\?lang=(?:en|ja)&theme=(?:light|dark))?$/.test(req.url ?? '')) {
        return send(res, 200, 'text/html; charset=utf-8', html);
      }
      if (/^\/create(?:\?lang=(?:en|ja)&theme=(?:light|dark))?$/.test(req.url ?? '')) return send(res, 200, 'text/html; charset=utf-8', createHtml);
      if (/^\/chief-grants(?:\?lang=(?:en|ja)&theme=(?:light|dark))?$/.test(req.url ?? '')) return send(res, 200, 'text/html; charset=utf-8', chiefGrantsHtml);
      if (req.url === '/chief-grants.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('chief-grants-port/chief-grants.css', source)));
      if (/^\/group-settings(?:\?lang=(?:en|ja)&theme=(?:light|dark))?$/.test(req.url ?? '')) return send(res, 200, 'text/html; charset=utf-8', groupSettingsHtml);
      if (/^\/conversation-tasks(?:\?lang=(?:en|ja)&theme=(?:light|dark))?$/.test(req.url ?? '')) return send(res, 200, 'text/html; charset=utf-8', taskHtml);
      if (req.url === '/task-island.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('task-island-port/task-island.css', source)));
      if (req.url === '/group-settings.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('group-settings-port/group-settings.css', source)));
      if (req.url === '/create.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('create.css', source)));
      if (req.url === '/create.js') {
        res.setHeader('Content-Encoding', 'gzip');
        return send(res, 200, 'text/javascript; charset=utf-8', readFileSync(new URL('create.js.gz', source)));
      }
      if (req.url === '/' || /^\/\?lang=(?:en|ja)&theme=(?:light|dark)$/.test(req.url ?? '')) return send(res, 200, 'text/html; charset=utf-8', settingsHtml);
      if (req.url === '/profile.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('profile-cards.css', source)));
      if (req.url === '/avatar.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('avatar.css', source)));
      if (req.url === '/memory.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('memory-dialog.css', source)));
      if (req.url === '/layout.css') return send(res, 200, 'text/css; charset=utf-8', readFileSync(new URL('profile-layout.css', source)));
      if (req.url === '/profile.js') {
        res.setHeader('Content-Encoding', 'gzip');
        return send(res, 200, 'text/javascript; charset=utf-8', readFileSync(new URL('profile.js.gz', source)));
      }
    }
    if (req.url?.startsWith('/api/group-settings/')) return this.serveGroupSettings(req, res);
    const count = req.method === 'GET' && req.url === '/api/memory-count';
    const navigate = req.method === 'POST' && req.url === '/api/open-memory';
    const memoryRequest = req.method === 'POST' && (
      req.url === '/api/memory-view' || req.url === '/api/memory-question' ||
      req.url === '/api/memory-history' || req.url === '/api/memory-change'
    );
    const memory = memoryRequest ? this.ports.memoryPanel : undefined;
    const code = req.headers['x-threadbear-profile'];
    const direct = typeof code === 'string' ? this.conversations.get(code) : undefined;
    if ((direct && 'tasks' in direct) || req.url === taskEndpoint.path) {
      const view = direct && 'tasks' in direct ? direct : undefined;
      return this.serveConversationActions(req, res, view, view?.tasks, taskEndpoint);
    }
    if ((direct && 'schedules' in direct) || req.url === scheduleEndpoint.path) {
      const view = direct && 'schedules' in direct ? direct : undefined;
      return this.serveConversationActions(req, res, view, view?.schedules, scheduleEndpoint);
    }
    if ((direct && 'chiefGrants' in direct) || req.url === chiefGrantsEndpoint.path) {
      const view = direct && 'chiefGrants' in direct ? direct : undefined;
      return this.serveConversationActions(req, res, view, view?.chiefGrants, chiefGrantsEndpoint);
    }
    if (direct || req.url === '/api/conversation-memory' || req.url === '/api/conversation-memory/close' || req.url === '/api/memory-proposals') {
      return this.serveConversationMemory(req, res, direct && 'panel' in direct ? direct : undefined, memoryRequest);
    }
    const management = req.url === '/api/management' && (req.method === 'GET' || req.method === 'PATCH') ? this.ports.management : undefined;
    const picker = req.url === '/api/management-folder' && req.method === 'POST' && this.ports.management?.picked
      ? this.ports.management : undefined;
    const profileRequest = req.url === '/api/profile' && (req.method === 'GET' || req.method === 'PATCH');
    const execution = req.url === '/api/execution' && (req.method === 'GET' || req.method === 'PATCH') ? this.ports.execution : undefined;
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
    if (!profileRequest && !count && !navigate && !setAppearance && !library && !memory && !execution && !management && !picker) {
      return json(res, 404, { error: 'There is no such Bot profile resource.' });
    }
    const lease = this.approved(req);
    const profile = lease && this.read(lease.botId);
    const forbidden = () => json(res, 403, { error: 'Reopen this Bot profile in Threadbear.' });
    if (!lease || !profile) return forbidden();
    if ((management || picker) && !lease.folders) return json(res, 404, { error: 'This desktop does not offer Bot settings here.' });
    if (library) return this.serveLibrary(req, res, library, () => this.approved(req) === lease && this.read(lease.botId) !== undefined);
    if (count) return json(res, 200, { count: this.ports.countMemory(lease.botId) });
    if (req.method === 'GET') {
      if (management) {
        const settings = management.read(lease.botId);
        return settings ? json(res, 200, { settings }) : forbidden();
      }
      return json(res, 200, execution ? execution(lease.botId) : publicProfile(profile));
    }
    if (req.headers.origin !== this.origin) return forbidden();
    if (memory) {
      const current = () => this.approved(req) === lease && this.read(lease.botId) !== undefined;
      return this.serveMemory(req, res, lease, lang => memory(lease.botId, lang), current);
    }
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
    if (this.approved(req) !== lease || !this.read(lease.botId)) return forbidden();
    try {
      if (picker?.picked && lease.folders) {
        const input = folderPick.safeParse(raw).data;
        if (!input) return json(res, 400, { error: 'Choose a Bot folder in the desktop app.' });
        const settings = picker.read(lease.botId);
        if (!(input.purpose === 'work' ? settings?.canChooseFolder : settings?.canMakePrivate)) return forbidden();
        if (lease.pendingFolder || this.read(lease.botId)?.revision !== input.expectedRevision) {
          return json(res, 409, { error: 'The Bot changed or its folder dialog is already open.' });
        }
        const folders = lease.folders;
        const path = await this.askFolder(lease, requestId => folders.request({
          id: lease.id, requestId, botId: lease.botId, purpose: input.purpose,
        }), res);
        if (res.destroyed) return;
        if (this.approved(req) !== lease || !this.read(lease.botId)) return forbidden();
        if (path === null) return json(res, 200, {});
        if (this.read(lease.botId)?.revision !== input.expectedRevision) throw new Error('The Bot changed. Reopen its settings.');
        const saved = await picker.picked(lease.botId, input.expectedRevision, input.purpose, path);
        if (this.approved(req) !== lease) return forbidden();
        return json(res, 200, { bot: publicProfile(saved), settings: picker.read(lease.botId) ?? null });
      }
      if (management) {
        const input = managementEdit.safeParse(raw).data;
        if (!input) return json(res, 400, { error: 'Choose one Bot setting to save.' });
        const saved = await management.write(lease.botId, input.expectedRevision, input.change);
        if (this.approved(req) !== lease) return forbidden();
        return json(res, 200, { bot: publicProfile(saved), settings: management.read(lease.botId) ?? null });
      }
      if (execution && this.ports.saveExecution) {
        const input = executionEdit.safeParse(raw).data;
        if (!input) return json(res, 400, { error: 'Choose a valid Bot model and effort.' });
        const bot = this.ports.saveExecution(lease.botId, input);
        return json(res, 200, { bot: publicProfile(bot), execution: execution(lease.botId) });
      }
      if (setAppearance) {
        const fields = appearance.safeParse(raw).data;
        if (!fields) return json(res, 400, { error: 'Choose a valid Bot character, photo, or color.' });
        const { expectedRevision, ...patch } = fields;
        return json(res, 200, { bot: publicProfile(setAppearance(lease.botId, expectedRevision, patch)) });
      }
      const body = edit.safeParse(raw).data;
      if (!body) return json(res, 400, { error: 'Choose one valid profile field to save.' });
      const { expectedRevision, ...field } = body;
      const saved = this.ports.update(lease.botId, expectedRevision, field);
      return json(res, 200, { bot: publicProfile(saved) });
    } catch (error) {
      return json(res, 409, { error: error instanceof Error ? error.message : 'Could not save that profile.' });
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
  private async serveConversationActions<Input>(req: IncomingMessage, res: ServerResponse, view: ConversationLease | undefined,
    panel: { subject: () => object | undefined; run: (input: Input) => Promise<object> } | undefined, endpoint: PanelEndpoint<Input>) {
    const forbidden = () => json(res, 403, { error: endpoint.unavailable });
    if (!view || !panel || req.method !== 'POST' || req.headers.origin !== this.origin || req.url !== endpoint.path) return forbidden();
    const current = () => {
      if (this.conversations.get(view.id) !== view) return false;
      try {
        if (view.connected() && view.expires > this.now() && panel.subject()) return true;
      } catch { /* A conversation that moved or closed no longer offers tasks. */ }
      if (this.conversations.delete(view.id)) view.closed({ id: view.id });
      return false;
    };
    if (!current()) return forbidden();
    const input = endpoint.schema.safeParse(await jsonBody(req, maxBody));
    if (!current()) return forbidden();
    if (!input.success) return json(res, 400, { error: endpoint.invalid });
    try {
      const result = await panel.run(input.data);
      return current() ? json(res, 200, result) : forbidden();
    } catch (error) {
      return current() ? json(res, 409, { error: error instanceof Error ? error.message : endpoint.failure }) : forbidden();
    }
  }

  private async serveConversationMemory(req: IncomingMessage, res: ServerResponse, view: ConversationMemory | undefined,
    memoryRequest: boolean) {
    const forbidden = () => json(res, 403, { error: 'Reopen this conversation’s memory in Threadbear.' });
    if (!view) return forbidden();
    const connected = () => this.conversations.get(view.id) === view && view.connected();
    if (req.method === 'POST' && req.url === '/api/conversation-memory/close') {
      if (req.headers.origin !== this.origin || !connected()) return forbidden();
      this.conversations.delete(view.id);
      json(res, 200, {});
      view.closed({ id: view.id });
      return;
    }
    const describe = () => {
      if (this.conversations.get(view.id) !== view) return undefined;
      let owner: ReturnType<ConversationMemory['describe']> = undefined;
      try {
        if (connected() && view.expires > this.now()) owner = view.describe();
      } catch { /* The conversation no longer has a usable memory view. */ }
      if (!owner && this.conversations.delete(view.id)) view.closed({ id: view.id });
      return owner;
    };
    const owner = describe();
    if (!owner) return forbidden();
    if (req.method === 'GET' && req.url === '/api/conversation-memory') {
      return json(res, 200, { ...owner, ...(view.proposals && { pendingReview: true }) });
    }
    if (req.headers.origin !== this.origin) return forbidden();
    if (req.method === 'POST' && req.url === '/api/memory-proposals') {
      if (!view.proposals) return forbidden();
      try {
        const input = proposalInput.safeParse(await jsonBody(req, 16 * 1024)).data;
        if (!describe()) return forbidden();
        if (!input) return json(res, 400, { error: 'Choose a decision on a pending memory proposal.' });
        if (input.action === 'decide') view.proposals.decide(input);
        return json(res, 200, { proposals: view.proposals.list() });
      } catch (error) {
        return json(res, 409, { error: error instanceof Error ? error.message : 'Could not read memory proposals.' });
      }
    }
    if (!memoryRequest) return forbidden();
    return this.serveMemory(req, res, view, view.panel, () => describe() !== undefined);
  }

  private async serveMemory(req: IncomingMessage, res: ServerResponse, lease: MemorySession,
    panel: (language: MemoryPanelLanguage) => MemoryPanel, isCurrent: () => boolean) {
    const authorize = () => { if (!isCurrent()) throw new Error('Reopen this Bot profile in Threadbear.'); };
    try {
      const body = await jsonBody(req, 16 * 1024);
      authorize();
      if (req.url === '/api/memory-change') {
        const input = memoryChangeInput.safeParse(body).data;
        if (!input) return json(res, 400, { error: 'Choose a change to the selected Bot’s memory.' });
        const result = panel(input.language).change(input, lease.id);
        authorize();
        return json(res, 200, result);
      }
      if (req.url === '/api/memory-history') {
        const input = historyInput.safeParse(body).data;
        if (!input) return json(res, 400, { error: 'Choose how to read the selected Bot’s memory history.' });
        const history = panel(input.language).history(input, lease.id);
        authorize();
        return json(res, 200, history);
      }
      if (req.url === '/api/memory-view') {
        const input = summaryInput.safeParse(body).data;
        if (!input) return json(res, 400, { error: 'Choose how to open the selected Bot’s memory.' });
        try {
          const service = panel(input.language);
          const snapshot = summarySnapshot(service);
          const sections = input.entries ? service.entrySections() : undefined;
          const moveTargets = input.entries ? service.moveTargets(lease.id) : undefined;
          const tidy = input.entries ? service.latestTidy() : undefined;
          authorize();
          const state = lease.summary ??= {};
          pruneSummary(state, snapshot);
          const { key, fingerprint, activeCount, canAsk, visibility, entries } = snapshot;
          const fresh = () => !activeCount || state.saved?.key === key;
          if (activeCount && canAsk && !state.attempt?.pending &&
            (input.regenerate || (input.summarize && !fresh() && !state.attempt))) {
            if (!visibility) delete state.saved;
            const attempt = { key, pending: true } as const;
            state.attempt = attempt;
            const currentAttempt = () => isCurrent() && lease.summary === state && state.attempt === attempt;
            const currentSnapshot = () => {
              if (!currentAttempt()) return undefined;
              try {
                const latest = summarySnapshot(panel(input.language));
                pruneSummary(state, latest);
                if (currentAttempt()) return latest;
              } catch {
                lease.summary = undefined;
              }
              return undefined;
            };
            const authorizeAttempt = () => {
              if (!currentSnapshot()) throw new Error('These notes changed while the model read them.');
            };
            service.summary(authorizeAttempt).then(result => {
              const latest = currentSnapshot();
              if (!latest) return;
              if (result.fingerprint !== fingerprint || (latest.visibility && !latest.visibility.allowsText(result.text))) {
                state.attempt = { key, pending: false };
                return;
              }
              state.saved = { key, boundary: visibility?.boundary, sources: visibility?.sources, result: { text: result.text, at: result.at } };
              delete state.attempt;
            }, () => {
              if (currentSnapshot()) state.attempt = { key, pending: false };
            }).catch(() => { if (currentAttempt()) lease.summary = undefined; });
          }
          return json(res, 200, { fingerprint, entries: entries.map(() => ({})), ...(sections && { sections, moveTargets, tidy }), canSummarize: canAsk,
            pageContext: service.pageContext(lease.id),
            summary: state.saved?.result ?? null,
            fresh: fresh(), summarizing: state.attempt?.pending === true,
            error: state.attempt?.pending === false ? 'The summary could not be written.' : null });
        } catch {
          lease.summary = undefined;
          throw new Error('Could not use the selected Bot’s memory.');
        }
      }
      const input = questionInput.safeParse(body).data;
      if (!input) return json(res, 400, { error: 'Enter a question or change for the selected Bot.' });
      const service = panel(input.language);
      if (!service.canSummarize) return json(res, 409, { error: 'Questions and summary are unavailable for this memory.' });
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
      if (!isCurrent()) return json(res, 403, { error: 'Reopen this Bot profile in Threadbear.' });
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

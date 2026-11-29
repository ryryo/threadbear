import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { atomicWriteFileSync, readJsonSync } from '../fsutil.ts';
import { EFFORT_LEVELS, PERMISSION_MODES, PROVIDERS } from '../protocol.ts';
import { nameProblem } from './ported/mentions.js';
import { setChief } from './chief-rules.ts';
import { teamGrant, teamRecord, validateTeam, type Team, type TeamAudit, type TeamGrant } from './team-state.ts';
import { avatarBytes } from './ported/avatar-image.js';
import { copyAppearance } from './ported/roster-copy.js';
import type { ThreadRecord } from '../store.ts';
import type { GroupHistoryWriteFence } from './group-history-write-fence.ts';

const id = z.uuid();
const revision = z.int().positive();
export const botOperationId = z.string().min(1).max(128);
const modelBinding = z.object({
  accountId: z.string().min(1), provider: z.enum(PROVIDERS), model: z.string().min(1), effort: z.enum(EFFORT_LEVELS).optional(),
  useModelDefaultEffort: z.literal(true).optional(),
  local: z.literal(true).optional(),
});
const bot = z.looseObject({
  id, name: z.string().min(1), role: z.string(), instructions: z.string(), revision,
  currentConversationId: id.optional(),
  archivedAt: z.iso.datetime().optional(),
  copyOf: id.optional(),
  copyOperation: z.object({ id: botOperationId, sourceRevision: revision }).optional(),
  modelBinding: modelBinding.loose().optional(),
  executionSettingsRevision: revision.optional(),
  executionSettingsBindingHash: z.hash('sha256').optional(),
  executionSettingsRetired: z.literal(true).optional(),
  workFolder: z.string().min(1).optional(),
  permissionCeiling: z.enum(PERMISSION_MODES).optional(),
  reviewEnabled: z.boolean().optional(),
  tidyEnabled: z.boolean().optional(),
  privacy: z.looseObject({ folder: z.string().min(1), operationId: botOperationId, moving: z.array(id).optional() }).optional(),
});
// A loose stored row preserves unknown data. A paired device gets the
// declared projection, including from persisted receipts made by older builds.
export const deviceProfile = bot.pick({ id: true, name: true, role: true, instructions: true, revision: true }).strip();
const profileReceipt = z.object({ id: botOperationId, fingerprint: z.string(), bot: deviceProfile });
const executionSettingsResult = z.object({ operationId: id, botId: id, revision });
const executionSettingsReceipt = executionSettingsResult.extend({ fingerprint: z.hash('sha256') });
const executionSettingsRequest = z.object({
  owner: z.object({ workspaceId: id, ownerRunnerId: z.string().min(1), epoch: revision }),
  botId: id, expectedRevision: revision, operationId: id.transform(value => value.toLowerCase()),
  generation: z.hash('sha256'), modelRef: z.string().min(1).max(160).optional(),
  effort: z.enum(EFFORT_LEVELS).nullable().optional(),
  expectedModel: z.string().min(1).max(160).optional(),
  changeEngine: z.literal(true).optional(),
});
export type BotExecutionSettingsRequest = z.input<typeof executionSettingsRequest>;
export type BotExecutionSettingsReceipt = z.output<typeof executionSettingsResult>;
export type ExecutionBindingEdit = (before: Bot, binding: Bot['modelBinding']) => Bot['modelBinding'];

const conversation = z.looseObject({
  id, botId: id, threadId: id, operationId: z.string().min(1).max(128), configRevision: revision,
  attached: z.literal(true).optional(),
  executionSettingsAtCreation: id.nullable().optional(),
});
const bindingHash = (receipt: BotExecutionSettingsReceipt, binding: z.infer<typeof modelBinding>) => createHash('sha256').update(JSON.stringify([
  receipt.botId, receipt.revision, receipt.operationId,
  binding.accountId, binding.provider, binding.model, binding.local, binding.effort, binding.useModelDefaultEffort,
])).digest('hex');

// Every binding writer uses this, including the initial picker's atomic reservation.
function replaceModelBinding(bot: Bot, binding: Bot['modelBinding']): void {
  if (binding) bot.modelBinding = modelBinding.parse(binding);
  else delete bot.modelBinding;
  if (bot.executionSettingsRevision !== undefined || bot.executionSettingsBindingHash !== undefined) {
    bot.executionSettingsRetired = true;
  }
  delete bot.executionSettingsRevision;
  delete bot.executionSettingsBindingHash;
}
const pendingConversation = conversation.extend({ sessionId: z.string().min(1).optional() })
  .refine(link => link.attached || id.safeParse(link.sessionId).success);
const creationFingerprint = z.string().regex(/^[a-f0-9]{64}$/);
export const initialModelTarget = z.object({ botId: id, conversationId: id, threadId: id });
const initialModelRequest = initialModelTarget.extend({ epoch: revision, revision, operationId: botOperationId, fingerprint: creationFingerprint });
const initialModelReceipt = initialModelRequest.extend({ binding: modelBinding, applied: z.boolean() });
export type InitialModelTarget = z.infer<typeof initialModelTarget>;
export type InitialModelRequest = z.infer<typeof initialModelRequest>;
export type InitialModelReceipt = z.infer<typeof initialModelReceipt>;
const reservedCreation = z.object({
  fingerprint: creationFingerprint, bot, conversation: conversation.extend({ sessionId: id }),
  brief: z.string().max(30_000).optional(),
  kickoffLanguage: z.enum(['en', 'ja']).optional(),
  awaitPanelAcknowledgement: z.literal(true).optional(),
  threadDraft: z.custom<ThreadRecord>(value => value !== null && typeof value === 'object' && !Array.isArray(value)).optional(),
}).refine(({ bot, conversation: link, threadDraft: draft }) => !draft ||
  (draft.id === link.threadId && draft.nativeSessionId === link.sessionId && draft.botLink?.botId === bot.id &&
    draft.botLink.conversationId === link.id && draft.status === 'idle' && draft.lastSeq === 0 &&
    Array.isArray(draft.queue) && draft.queue.length === 0 && typeof draft.cwd === 'string'));
const creationReceipt = z.object({
  fingerprint: creationFingerprint, botId: id, threadId: id, conversationId: id,
  brief: z.string().max(30_000).optional(), awaitPanelAcknowledgement: z.literal(true).optional(),
});
const creationOperation = z.discriminatedUnion('status', [
  z.object({ status: z.literal('reserved'), operationId: botOperationId, value: reservedCreation }),
  z.object({ status: z.literal('committed'), operationId: botOperationId, value: creationReceipt }),
]);
const state = z.looseObject({
  workspaceId: id, ownerRunnerId: z.string().min(1), ownerEpoch: revision, formatVersion: z.literal(1),
  bots: z.array(bot), conversations: z.array(conversation), pendingConversations: z.array(pendingConversation),
  teams: z.array(teamRecord).optional(),
  profileReceipts: z.array(profileReceipt).optional(),
  executionSettingsReceipts: z.array(executionSettingsReceipt).optional(),
  creations: z.array(creationOperation).optional(),
  initialModels: z.array(initialModelReceipt).optional(),
  reviewOperations: z.array(z.object({ id: botOperationId, enabled: z.boolean(), setting: z.enum(['reviewEnabled', 'tidyEnabled']).optional(), bot })).optional(),
});
export type Bot = z.infer<typeof bot>;
export type Conversation = z.infer<typeof conversation>;
type PendingConversation = z.infer<typeof pendingConversation>;
type State = z.infer<typeof state>;
export type BotWorkspaceIdentity = { workspaceId: string; ownerRunnerId: string; epoch: number };
type BotSettings = Pick<Bot, 'name' | 'role' | 'instructions'>;
export type BotAppearancePatch = { avatar?: { shape?: string; image?: string } | null; color?: string | null };
export type BotCreationSettings = Partial<BotSettings> & Pick<BotSettings, 'name'> &
  Pick<Bot, 'modelBinding' | 'workFolder'> & BotAppearancePatch & { brief?: string; kickoffLanguage?: 'en' | 'ja'; awaitPanelAcknowledgement?: true };
export type BotCreationRef = { workspaceId: string; operationId: string };
export type ReservedBotCreation = z.infer<typeof reservedCreation>;

// ThreadStore also reads from disk during handover and startup. The roster's
// atomic write is the only publication point, even in another process.
function creationState(home: string) {
  return readJsonSync<Pick<State, 'workspaceId' | 'creations'>>(join(home, 'bots', 'state.json'));
}

export function publishedBotCreation(home: string, ref: BotCreationRef, threadId: string, link: { botId: string; conversationId: string }): boolean {
  const saved = creationState(home);
  return saved?.workspaceId === ref.workspaceId &&
    Array.isArray(saved.creations) && saved.creations.some(row =>
      row?.status === 'committed' && row.operationId === ref.operationId &&
      row.value?.threadId === threadId && row.value.botId === link.botId && row.value.conversationId === link.conversationId);
}

export function botCreationThreadIds(home: string, includeCommitted = false): Set<string> {
  const rows = creationState(home)?.creations;
  return new Set(Array.isArray(rows) ? rows.flatMap(row => {
    const threadId = row?.status === 'reserved' ? row.value?.conversation?.threadId : includeCommitted ? row?.value?.threadId : undefined;
    return typeof threadId === 'string' ? [threadId] : [];
  }) : []);
}

// Name handling from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// src/host/roster.js and src/host/text.js.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
const normalize = (value: string) => value.trim().toLowerCase();
function cleanName(name: string): string {
  const text = name.trim().slice(0, 40).toWellFormed();
  const problem = nameProblem(text);
  if (problem) throw new Error(problem);
  return text;
}

function validatedAppearance({ color, avatar }: BotAppearancePatch) {
  const candidate = copyAppearance({ color, avatar: avatar?.image === undefined ? avatar : { ...avatar, image: avatarBytes(avatar.image).url } });
  if (color != null && candidate.color === undefined) throw new Error('Choose a valid Bot color.');
  if (avatar != null && candidate.avatar === undefined) throw new Error('Choose a valid Bot character or photo.');
  return candidate;
}

function load(file: string, ownerRunnerId: string): State {
  try {
    if (!lstatSync(file).isFile()) throw new Error('Bot state must be a regular file');
    const current = state.parse(JSON.parse(readFileSync(file, 'utf8')));
    if (current.ownerRunnerId !== ownerRunnerId) throw new Error('This Runner does not own the Bot workspace');
    const links = [...current.conversations, ...current.pendingConversations];
    const botIds = new Set(current.bots.map(entry => entry.id));
    if (botIds.size !== current.bots.length || links.some(link => !botIds.has(link.botId)) ||
        [links.map(link => link.id), links.map(link => link.threadId), links.map(link => link.operationId)].some(keys => new Set(keys).size !== keys.length)) {
      throw new Error('Bot state contains inconsistent identities');
    }
    const creations = current.creations ?? [];
    const reserved = creations.flatMap(row => row.status === 'reserved' ? [row.value] : []);
    if (new Set(creations.map(row => row.operationId)).size !== creations.length ||
        new Set([...reserved.map(row => normalize(row.bot.name)), ...current.bots.map(row => normalize(row.name))]).size !==
          reserved.length + new Set(current.bots.map(row => normalize(row.name))).size ||
        new Set(reserved.map(row => row.bot.id)).size !== reserved.length ||
        new Set(reserved.map(row => row.conversation.threadId)).size !== reserved.length ||
        new Set(reserved.map(row => row.conversation.id)).size !== reserved.length ||
        reserved.some(row => row.bot.id !== row.conversation.botId || row.bot.revision !== row.conversation.configRevision ||
          botIds.has(row.bot.id) || links.some(link => link.id === row.conversation.id ||
            link.threadId === row.conversation.threadId || link.operationId === row.conversation.operationId)) ||
        creations.some(row => row.status === 'reserved' && row.operationId !== row.value.conversation.operationId ||
          row.status === 'committed' && !current.conversations.some(link => link.id === row.value.conversationId &&
            link.botId === row.value.botId && link.threadId === row.value.threadId && link.operationId === row.operationId))) {
      throw new Error('Bot state contains inconsistent creation reservations');
    }
    const teams = current.teams ?? [];
    const assigned = teams.flatMap(item => item.memberIds);
    if (new Set(teams.map(team => team.id)).size !== teams.length || new Set(assigned).size !== assigned.length) {
      throw new Error('Bot workspace has duplicate team identities or membership');
    }
    for (const team of teams) validateTeam(team, botIds);
    return current;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { workspaceId: randomUUID(), ownerRunnerId, ownerEpoch: 1, formatVersion: 1, bots: [], conversations: [], pendingConversations: [] };
    }
    throw new Error('Could not read the Bot workspace', { cause: error });
  }
}

function readWorkspaceTransferState(raw: string, from: BotWorkspaceIdentity): State {
  const current = state.parse(JSON.parse(raw));
  if (current.ownerRunnerId !== from.ownerRunnerId || current.workspaceId !== from.workspaceId || current.ownerEpoch !== from.epoch) {
    throw new Error('The saved Bot workspace identity does not match its transfer manifest.');
  }
  return current;
}

export function workspaceTransferConversations(raw: string, from: BotWorkspaceIdentity): Conversation[] {
  const current = readWorkspaceTransferState(raw, from);
  if (current.pendingConversations.length || current.creations?.some(row => row.status === 'reserved') ||
      current.initialModels?.some(row => !row.applied)) {
    throw new Error('Finish the reserved Bot conversations before moving this workspace.');
  }
  return current.conversations;
}

// This is used only on a verified transfer bundle, never the source state.
export function rehomeBotWorkspaceState(raw: string, from: BotWorkspaceIdentity, runnerId: string): string {
  const current = readWorkspaceTransferState(raw, from);
  return JSON.stringify({ ...current, ownerRunnerId: runnerId, ownerEpoch: from.epoch + 1 }) + '\n';
}

export function groupHistoryBadge(bot: Bot) {
  const shape = bot.avatar && typeof bot.avatar === 'object' && 'shape' in bot.avatar ? bot.avatar.shape : undefined;
  const { color, avatar } = copyAppearance({ color: bot.color, avatar: { shape } });
  const cleanShape = avatar && typeof avatar === 'object' && 'shape' in avatar && typeof avatar.shape === 'string' ? avatar.shape : undefined;
  return { ...(typeof color === 'string' && { color }), ...(cleanShape && { shape: cleanShape }) };
}

function groupHistoryProfile(bot?: Bot) {
  if (!bot || bot.archivedAt || bot.privacy) return;
  return { name: bot.name, role: bot.role, ...groupHistoryBadge(bot) };
}

/** The owning Runner holds its normal data lock for this repository's lifetime. */
export class BotRepository {
  private readonly file: string;
  private readonly beforeSave?: () => void;
  private readonly historyWrites?: GroupHistoryWriteFence;
  private current: State;

  constructor(root: string, ownerRunnerId: string, beforeSave?: () => void, historyWrites?: GroupHistoryWriteFence) {
    this.file = join(root, 'state.json');
    this.beforeSave = beforeSave;
    this.historyWrites = historyWrites;
    this.current = load(this.file, ownerRunnerId);
  }

  async writeAfterHistoryRevoked<T>(save: () => T): Promise<T> {
    return this.historyWrites ? this.historyWrites.write(save) : save();
  }

  private save(next: State): void {
    this.beforeSave?.();
    if (this.historyWrites && next.bots !== this.current.bots) {
      const proposed = new Map(next.bots.map(bot => [bot.id, bot]));
      if (this.current.bots.some(bot => !isDeepStrictEqual(groupHistoryProfile(bot), groupHistoryProfile(proposed.get(bot.id))))) {
        this.historyWrites.assertRevoked();
      }
    }
    if (this.historyWrites && next.teams !== this.current.teams) {
      // A new Bot could not have been in any previously visible Group.
      // Reordering a Team or changing its title does not change eligibility.
      const existing = new Set(this.current.bots.map(bot => bot.id));
      const membership = (teams: State['teams']) => new Map(teams?.flatMap(team =>
        team.memberIds.filter(id => existing.has(id)).map(id => [id, team.id] as const)));
      if (!isDeepStrictEqual(membership(this.current.teams), membership(next.teams))) this.historyWrites.assertRevoked();
    }
    atomicWriteFileSync(this.file, JSON.stringify(next) + '\n', 0o600);
    this.current = next;
  }

  list(): Bot[] {
    return structuredClone(this.current.bots);
  }

  workspaceId(): string { return this.current.workspaceId; }

  workspaceIdentity(): BotWorkspaceIdentity {
    const { workspaceId, ownerRunnerId, ownerEpoch } = this.current;
    return { workspaceId, ownerRunnerId, epoch: ownerEpoch };
  }

  get(id: string): Bot {
    const entry = this.current.bots.find(item => item.id === id);
    if (!entry) throw new Error('Unknown Bot');
    return structuredClone(entry);
  }

  teams(): Team[] {
    return structuredClone(this.current.teams ?? []);
  }

  team(id: string): Team {
    const row = this.current.teams?.find(team => team.id === id);
    if (!row) throw new Error('Unknown Bot team');
    return structuredClone(row);
  }

  teamIdForBot(botId: string): string {
    return this.current.teams?.find(team => team.memberIds.includes(botId))?.id ?? this.workspaceId();
  }

  private checkMembership(teamId: string, memberIds: string[]): string[] {
    const members = [...new Set(memberIds)];
    for (const id of members) {
      const bot = this.get(id);
      if (bot.archivedAt) throw new Error('An archived Bot cannot join a team');
      if (this.current.teams?.some(team => team.id !== teamId && team.memberIds.includes(id))) {
        throw new Error('This Bot already belongs to another team');
      }
    }
    return members;
  }

  private checkedTeam(id: string, expectedRevision: number): Team {
    const current = this.team(id);
    if (current.revision !== expectedRevision) throw new Error('The Bot team changed. Read its current settings.');
    return current;
  }

  private saveTeam(next: Team, event: TeamAudit, bots = this.current.bots): Team {
    const stored = teamRecord.parse({ ...next, audit: [...next.audit, event] });
    validateTeam(stored, new Set(bots.map(bot => bot.id)));
    const teams = this.current.teams ?? [];
    const rows = teams.some(item => item.id === next.id) ?
      teams.map(item => item.id === stored.id ? stored : item) : [...teams, stored];
    this.save({ ...this.current, bots, teams: rows });
    return structuredClone(stored);
  }

  createTeam(title: string, memberIds: string[], at: string): Team {
    const id = randomUUID();
    return this.saveTeam({
      id, title: title.trim(), memberIds: this.checkMembership(id, memberIds), chiefIds: [],
      chiefEnabled: false, revision: 1, grantByChief: {}, audit: [],
    }, { at, kind: 'created' });
  }

  updateTeam(id: string, expectedRevision: number, patch: { title?: string; memberIds?: string[]; chiefEnabled?: boolean }, at: string): Team {
    const current = this.checkedTeam(id, expectedRevision);
    const memberIds = patch.memberIds ? this.checkMembership(id, patch.memberIds) : current.memberIds;
    const chiefEnabled = patch.chiefEnabled ?? current.chiefEnabled;
    if (chiefEnabled && !current.chiefIds.length) throw new Error('Choose a Chief when enabling this role');
    const chiefIds = current.chiefIds.filter(chief => memberIds.includes(chief));
    if (chiefEnabled && chiefIds.length !== current.chiefIds.length) {
      throw new Error('Remove the current Chief role before removing a member');
    }
    const grantByChief = Object.fromEntries(Object.entries(current.grantByChief).filter(([chief]) => chiefIds.includes(chief)));
    return this.saveTeam({
      ...current, title: patch.title?.trim() ?? current.title, memberIds,
      chiefIds, chiefEnabled, grantByChief, revision: current.revision + 1,
    }, { at, kind: 'membership' });
  }

  setChief(id: string, expectedRevision: number, botId: string, change: { main: boolean; replace?: string; primary?: boolean }, at: string): Team {
    const current = this.checkedTeam(id, expectedRevision);
    if (!current.memberIds.includes(botId)) throw new Error('Only a Bot on this team can hold its Chief role');
    const bot = this.get(botId);
    const member = bot.archivedAt ? undefined : { id: bot.id, name: bot.name, private: Boolean(bot.privacy) };
    const chiefIds = setChief(current.chiefIds, member, change.main, change);
    const grantByChief = Object.fromEntries(Object.entries(current.grantByChief).filter(([chief]) => chiefIds.includes(chief)));
    return this.saveTeam({
      ...current, chiefIds, chiefEnabled: change.main || current.chiefEnabled,
      grantByChief, revision: current.revision + 1,
    }, { at, kind: 'chief', botId });
  }

  setTeamGrants(id: string, expectedRevision: number, chiefId: string, draft: TeamGrant, at: string): Team {
    const current = this.checkedTeam(id, expectedRevision);
    if (!current.chiefIds.includes(chiefId)) throw new Error('Only a Chief can hold team management grants');
    const grants = teamGrant.parse(draft);
    const targets = [...grants.updateOtherBot?.botIds ?? [], ...grants.stopOtherBot?.botIds ?? [], ...grants.createGroup?.memberBotIds ?? []];
    for (const botId of targets) {
      if (!current.memberIds.includes(botId) || this.get(botId).privacy) throw new Error('Management grants must refer to non-Private Bots on this team');
    }
    return this.saveTeam({ ...current, grantByChief: { ...current.grantByChief, [chiefId]: grants },
      revision: current.revision + 1 }, { at, kind: 'grants', botId: chiefId });
  }

  nameTaken(name: string, except?: string): boolean {
    const normalized = normalize(name);
    return this.current.bots.some(entry => entry.id !== except && normalize(entry.name) === normalized) ||
      this.current.creations?.some(row => row.status === 'reserved' && normalize(row.value.bot.name) === normalized) === true;
  }

  private available(name: string, except?: string): void {
    if (this.nameTaken(name, except)) {
      throw new Error(`A Bot named ${name} already exists`);
    }
  }

  private buildBot({ name, role = '', instructions = '' }: Partial<BotSettings> & Pick<BotSettings, 'name'>): Bot {
    name = cleanName(name);
    this.available(name);
    return { id: randomUUID(), name, role: role.trim().slice(0, 24).toWellFormed(), instructions: instructions.trim(), revision: 1 };
  }

  create(settings: Partial<BotSettings> & Pick<BotSettings, 'name'>): Bot {
    // DS-Bot holds a name while its async session setup runs. This transaction
    // commits the roster synchronously. Thread setup has a separate reservation.
    const entry = this.buildBot(settings);
    this.save({ ...this.current, bots: [...this.current.bots, entry] });
    return structuredClone(entry);
  }

  creation(operationId: string, fingerprint?: string) {
    const prior = this.current.creations?.find(row => row.operationId === operationId);
    if (prior && fingerprint !== undefined && prior.value.fingerprint !== fingerprint) {
      throw new Error('This operation already belongs to a different Bot creation');
    }
    return prior && structuredClone(prior.value);
  }

  unacknowledgedCreation() {
    const row = this.current.creations?.find(entry => entry.value.awaitPanelAcknowledgement);
    if (!row) return undefined;
    const name = row.status === 'reserved' ? row.value.bot.name : this.get(row.value.botId).name;
    return { operationId: row.operationId, fingerprint: row.value.fingerprint, name };
  }

  acknowledgeCreation(operationId: string): void {
    const entry = this.current.creations?.find(row => row.operationId === operationId);
    if (entry?.status !== 'committed' || !entry.value.awaitPanelAcknowledgement) return;
    const { awaitPanelAcknowledgement: _acknowledged, ...receipt } = entry.value;
    this.save({ ...this.current, creations: this.current.creations?.map(row => row === entry ? { ...entry, value: receipt } : row) });
  }

  reservedCreations() {
    return structuredClone((this.current.creations ?? []).flatMap(row => row.status === 'reserved' ? [row.value] : []));
  }

  hasReservedCreations(): boolean {
    return this.current.creations?.some(row => row.status === 'reserved') === true || this.current.initialModels?.some(row => !row.applied) === true;
  }

  pendingInitialModels(): InitialModelReceipt[] {
    return structuredClone(this.current.initialModels?.filter(row => !row.applied) ?? []);
  }

  initialModelPending(threadId: string): boolean {
    return this.current.initialModels?.some(row => row.threadId === threadId && !row.applied) === true;
  }

  initialModelReceipt(target: InitialModelTarget, operationId?: string): InitialModelReceipt | undefined {
    const row = this.current.initialModels?.find(item => item.botId === target.botId &&
      item.threadId === target.threadId && item.conversationId === target.conversationId &&
      (operationId === undefined ? !item.applied : item.operationId === operationId));
    return row && structuredClone(row);
  }

  reserveInitialModel(input: InitialModelRequest, binding: () => NonNullable<Bot['modelBinding']>): InitialModelReceipt {
    const action = initialModelRequest.parse(input);
    if (action.epoch !== this.current.ownerEpoch) throw new Error('The Bot workspace ownership changed.');
    const pending = this.current.initialModels ?? [];
    const previous = pending.find(row => row.operationId === action.operationId);
    if (previous) {
      if (previous.fingerprint !== action.fingerprint || previous.threadId !== action.threadId || previous.botId !== action.botId ||
          previous.conversationId !== action.conversationId || previous.revision !== action.revision || previous.epoch !== action.epoch) {
        throw new Error('This operation already belongs to a different selection.');
      }
      return structuredClone(previous);
    }
    if (pending.some(row => row.operationId.toLowerCase() === action.operationId.toLowerCase()) ||
        this.current.executionSettingsReceipts?.some(row => row.operationId === action.operationId.toLowerCase())) {
      throw new Error('This operation already belongs to a different selection.');
    }
    if (pending.some(row => row.botId === action.botId && !row.applied)) throw new Error('Finish the pending Bot model selection first.');
    const entry = this.editable(action.botId, action.revision);
    const saved = initialModelReceipt.parse({ ...action, binding: binding(), applied: false });
    replaceModelBinding(entry, saved.binding);
    entry.revision++;
    this.save({ ...this.current, bots: this.current.bots.map(bot => bot.id === entry.id ? entry : bot), initialModels: [...pending, saved] });
    return structuredClone(saved);
  }

  confirmInitialModel(operationId: string): void {
    const rows = this.current.initialModels ?? [];
    const pending = rows.find(row => row.operationId === operationId);
    if (!pending || pending.applied) return;
    this.save({ ...this.current, initialModels: rows.map(row => row === pending ? { ...row, applied: true } : row) });
  }

  reserveCreation(operationId: string, fingerprint: string, settings: BotCreationSettings, beforeReserve: (value: ReservedBotCreation) => ThreadRecord | void) {
    const prior = this.creation(operationId, fingerprint);
    if (prior) {
      if ('bot' in prior) return prior;
      throw new Error('This Bot creation is already committed');
    }
    if ([...this.current.conversations, ...this.current.pendingConversations].some(link => link.operationId === operationId)) {
      throw new Error('This operation already belongs to another Bot conversation');
    }
    if (settings.awaitPanelAcknowledgement && this.unacknowledgedCreation()) {
      throw new Error('Open the previous Bot creation before starting another.');
    }
    const entry = this.buildBot(settings);
    const binding = settings.modelBinding && modelBinding.parse(settings.modelBinding);
    const prepared = reservedCreation.parse({
      fingerprint,
      ...(settings.brief && { brief: settings.brief }),
      ...(settings.kickoffLanguage && { kickoffLanguage: settings.kickoffLanguage }),
      ...(settings.awaitPanelAcknowledgement && { awaitPanelAcknowledgement: settings.awaitPanelAcknowledgement }),
      bot: {
        ...entry, ...validatedAppearance(settings),
        ...(binding && { modelBinding: binding }),
        ...(settings.workFolder && { workFolder: settings.workFolder }),
      },
      conversation: {
        operationId, botId: entry.id, configRevision: entry.revision, id: randomUUID(), threadId: randomUUID(), sessionId: randomUUID(),
      },
    });
    botOperationId.parse(operationId);
    const threadDraft = beforeReserve(prepared);
    const value = threadDraft ? reservedCreation.parse({ ...prepared, threadDraft }) : prepared;
    this.save({ ...this.current, creations: [...this.current.creations ?? [], { status: 'reserved', operationId, value }] });
    return structuredClone(value);
  }

  commitCreation(operationId: string, threadId: string) {
    const current = this.creation(operationId);
    if (!current || ('bot' in current ? current.conversation.threadId : current.threadId) !== threadId) {
      throw new Error('The Thread does not match its Bot creation reservation');
    }
    if (!('bot' in current)) return current;
    const { sessionId: _sessionId, ...link } = current.conversation;
    const receipt = {
      fingerprint: current.fingerprint, botId: link.botId, conversationId: link.id, threadId,
      ...(current.brief && { brief: current.brief }),
      ...(current.awaitPanelAcknowledgement && { awaitPanelAcknowledgement: current.awaitPanelAcknowledgement }),
    };
    this.save({
      ...this.current, bots: [...this.current.bots, current.bot], conversations: [...this.current.conversations, link],
      creations: this.current.creations?.map(row => row.operationId === operationId
        ? { status: 'committed', operationId, value: receipt } : row),
    });
    return receipt;
  }

  copiedBot(copyOf: string, sourceRevision: number, operationId: string): Bot | undefined {
    botOperationId.parse(operationId);
    const prior = this.current.bots.find(item => item.copyOperation?.id === operationId);
    if (!prior) return undefined;
    if (prior.copyOf !== copyOf || prior.copyOperation?.sourceRevision !== sourceRevision) {
      throw new Error('This operation already belongs to another Bot copy');
    }
    return structuredClone(prior);
  }

  duplicateBot(copyOf: string, sourceRevision: number, operationId: string, settings: BotSettings &
    Pick<Bot, 'modelBinding' | 'workFolder'> & { color?: unknown; avatar?: unknown; sectionId?: unknown },
    protect?: () => void): Bot {
    const prior = this.copiedBot(copyOf, sourceRevision, operationId);
    if (prior) return prior;
    const source = this.get(copyOf);
    if (source.privacy) throw new Error(`${source.name} is private, so it cannot be copied`);
    this.editable(copyOf, sourceRevision);
    const { modelBinding, workFolder, color, avatar, sectionId } = settings;
    const entry: Bot = {
      ...this.buildBot(settings), copyOf, copyOperation: { id: operationId, sourceRevision },
      ...(modelBinding ? { modelBinding } : {}),
      ...(workFolder ? { workFolder } : {}),
      ...(typeof color === 'string' ? { color } : {}),
      ...(avatar && typeof avatar === 'object' ? { avatar } : {}),
      ...(typeof sectionId === 'string' ? { sectionId } : {}),
    };
    protect?.();
    this.save({ ...this.current, bots: [...this.current.bots, entry] });
    return structuredClone(entry);
  }

  createManagedBot(
    teamId: string, expectedRevision: number, actorId: string, at: string,
    settings: BotSettings & Required<Pick<Bot, 'modelBinding' | 'workFolder' | 'permissionCeiling'>>,
  ): { bot: Bot; team: Team } {
    const team = this.checkedTeam(teamId, expectedRevision);
    const { modelBinding, workFolder, permissionCeiling } = settings;
    const bot = { ...this.buildBot(settings), modelBinding, workFolder, permissionCeiling };
    const next = this.saveTeam({ ...team, memberIds: [...team.memberIds, bot.id], revision: team.revision + 1 },
      { at, kind: 'bot-created', actorId, botId: bot.id }, [...this.current.bots, bot]);
    return { bot: structuredClone(bot), team: next };
  }

  noteManagedStop(teamId: string, expectedRevision: number, actorId: string, botId: string, reason: string, at: string): Team {
    const team = this.checkedTeam(teamId, expectedRevision);
    return this.saveTeam({ ...team, revision: team.revision + 1 }, { at, kind: 'bot-stopped', actorId, botId, reason });
  }

  private editable(id: string, expectedRevision: number): Bot {
    const entry = this.get(id);
    if (entry.revision !== expectedRevision) throw new Error('This Bot changed. Reload its current settings before saving.');
    if (entry.archivedAt) throw new Error('This Bot is archived');
    return entry;
  }

  private saveBot(entry: Bot, extra?: Pick<State, 'executionSettingsReceipts'>): Bot {
    entry.revision++;
    this.save({ ...this.current, ...extra, bots: this.current.bots.map(item => item.id === entry.id ? entry : item) });
    return structuredClone(entry);
  }

  update(id: string, expectedRevision: number, settings: Partial<BotSettings>): Bot {
    return this.saveBot(this.editProfile(id, expectedRevision, settings));
  }

  updateAppearance(id: string, revision: number, changes: BotAppearancePatch): Bot {
    const entry = this.editable(id, revision);
    const candidate = validatedAppearance(changes);
    if (changes.color === null) delete entry.color;
    if (changes.avatar === null) delete entry.avatar;
    return this.saveBot({ ...entry, ...candidate });
  }

  updateWithReceipt(
    id: string, expectedRevision: number, draft: Partial<BotSettings>, operationId: string,
    protect?: () => void,
  ): { outcome: 'saved'; bot: z.output<typeof deviceProfile> } |
     { outcome: 'conflict'; current: z.output<typeof deviceProfile>; draft: Partial<BotSettings> } {
    botOperationId.parse(operationId);
    const current = this.get(id);
    if (current.privacy || current.archivedAt) throw new Error('This Bot is not editable from a connected device.');
    const fingerprint = createHash('sha256').update(JSON.stringify([
      id, expectedRevision, draft.name, draft.role, draft.instructions,
    ])).digest('hex');
    const all = this.current.profileReceipts ?? [];
    const known = all.find(receipt => receipt.id === operationId);
    if (known) {
      if (known.fingerprint !== fingerprint) throw new Error('That operation ID belongs to a different edit.');
      return { outcome: 'saved', bot: structuredClone(known.bot) };
    }
    if (current.revision !== expectedRevision) return { outcome: 'conflict', current: deviceProfile.parse(current), draft };
    const entry = this.editProfile(id, expectedRevision, draft);
    entry.revision++;
    const profile = deviceProfile.parse(entry);
    protect?.();
    this.save({
      ...this.current,
      bots: this.current.bots.map(item => item.id === id ? entry : item),
      profileReceipts: [...all, { id: operationId, fingerprint, bot: profile }],
    });
    return { outcome: 'saved', bot: profile };
  }

  private editProfile(id: string, expectedRevision: number, settings: Partial<BotSettings>): Bot {
    const entry = this.editable(id, expectedRevision);
    if (settings.name !== undefined && settings.name !== entry.name) {
      entry.name = cleanName(settings.name);
      this.available(entry.name, id);
    }
    if (settings.role !== undefined) entry.role = settings.role.trim().slice(0, 24).toWellFormed();
    if (settings.instructions !== undefined) entry.instructions = settings.instructions.trim();
    return entry;
  }

  updateManagedBot(
    teamId: string, expectedTeamRevision: number, actorId: string, botId: string, expectedBotRevision: number,
    settings: Partial<BotSettings>, at: string,
  ): { bot: Bot; team: Team } {
    const team = this.checkedTeam(teamId, expectedTeamRevision);
    const bot = this.editProfile(botId, expectedBotRevision, settings);
    bot.revision++;
    const next = this.saveTeam({ ...team, revision: team.revision + 1 },
      { at, kind: 'bot-updated', actorId, botId }, this.current.bots.map(item => item.id === botId ? bot : item));
    return { bot: structuredClone(bot), team: next };
  }

  setPermissionCeiling(id: string, expectedRevision: number, ceiling: Bot['permissionCeiling']): Bot {
    return this.saveBot({ ...this.editable(id, expectedRevision), permissionCeiling: ceiling });
  }

  archive(id: string, expectedRevision: number, at: string): Bot {
    if (this.current.initialModels?.some(row => row.botId === id && !row.applied)) throw new Error('Finish the pending Bot model selection first.');
    if (this.current.teams?.some(team => team.chiefIds.includes(id))) throw new Error('Remove the Chief role before archiving this Bot');
    return this.saveBot({ ...this.editable(id, expectedRevision), archivedAt: at });
  }

  setModelBinding(id: string, expectedRevision: number, binding: Bot['modelBinding']): Bot {
    return this.saveBot(this.editModelBinding(id, expectedRevision, binding));
  }

  // An exact replay from the original catalog returns its historic revision even
  // if the provider dropped that model after accepting the command.
  setModelBindingWithReceipt(
    input: BotExecutionSettingsRequest, resolve: () => Bot['modelBinding'], protect: () => void,
    edit?: ExecutionBindingEdit, receiptScope?: string,
  ): BotExecutionSettingsReceipt {
    const action = executionSettingsRequest.parse(input);
    const { workspaceId, ownerRunnerId, epoch } = this.workspaceIdentity();
    if (action.owner.workspaceId !== workspaceId || action.owner.ownerRunnerId !== ownerRunnerId || action.owner.epoch !== epoch) {
      throw new Error('The Bot workspace ownership changed.');
    }
    const binding = receiptScope === undefined ? modelBinding.optional().parse(resolve()) : undefined;
    const { botId, expectedRevision, operationId, generation, modelRef, effort } = action;
    const fingerprint = createHash('sha256').update(JSON.stringify([
      workspaceId, ownerRunnerId, epoch, botId, expectedRevision, generation, modelRef, effort === null, effort, action.expectedModel, action.changeEngine,
      receiptScope ?? (binding && [binding.accountId, binding.provider, binding.model, binding.local, binding.useModelDefaultEffort, binding.effort]),
    ])).digest('hex');
    const receipts = this.current.executionSettingsReceipts ?? [];
    const known = receipts.find(item => item.operationId === operationId);
    if (known) {
      if (known.fingerprint !== fingerprint) throw new Error('This operation already belongs to a different Bot settings selection.');
      return executionSettingsResult.parse(known);
    }
    if (this.current.initialModels?.some(row => row.operationId.toLowerCase() === operationId)) {
      throw new Error('This operation already belongs to a different Bot model selection.');
    }

    const desired = receiptScope === undefined ? binding : modelBinding.optional().parse(resolve());
    const entry = this.editModelBinding(botId, expectedRevision, edit ? edit(this.get(botId), desired) : desired);
    const result = executionSettingsResult.parse({ operationId, botId, revision: entry.revision + 1 });
    if (entry.modelBinding) {
      delete entry.executionSettingsRetired;
      entry.executionSettingsRevision = result.revision;
      entry.executionSettingsBindingHash = bindingHash(result, entry.modelBinding);
    }
    protect();
    this.saveBot(entry, { executionSettingsReceipts: [...receipts, { ...result, fingerprint }] });
    return result;
  }

  private editModelBinding(id: string, expectedRevision: number, binding: Bot['modelBinding']): Bot {
    if (this.current.initialModels?.some(row => row.botId === id && !row.applied)) throw new Error('Finish the pending Bot model selection first.');
    const entry = this.editable(id, expectedRevision);
    replaceModelBinding(entry, binding);
    return entry;
  }

  setAutomation(id: string, expectedRevision: number, setting: 'reviewEnabled' | 'tidyEnabled', enabled: boolean, operationId: string, authorize: () => void = () => {}): Bot {
    const prior = this.current.reviewOperations ?? [];
    const previous = prior.find(operation => operation.id === operationId);
    if (previous) {
      if (previous.bot.id !== id || previous.enabled !== enabled || (previous.setting ?? 'reviewEnabled') !== setting) throw new Error('The operation id already belongs to different memory settings');
      return structuredClone(previous.bot);
    }
    const entry = this.editable(id, expectedRevision);
    authorize();
    const updated = { ...entry, [setting]: enabled, revision: entry.revision + 1 };
    this.save({
      ...this.current, bots: this.current.bots.map(item => item.id === id ? updated : item),
      reviewOperations: [...prior, { id: operationId, enabled, setting, bot: updated }],
    });
    return structuredClone(updated);
  }

  setPrivate(id: string, expectedRevision: number, folder: string, operationId: string, moving: string[], authorize: () => void): Bot {
    const current = this.get(id);
    if (current.privacy?.operationId === operationId) {
      if (current.privacy.folder !== folder) throw new Error('The operation id already names a different private folder');
      return current;
    }
    const entry = this.editable(id, expectedRevision);
    if (entry.privacy) throw new Error('This Bot already has a private folder');
    if (this.current.teams?.some(team => team.chiefIds.includes(id))) throw new Error('Remove the Chief role before making this Bot private');
    if (this.current.bots.some(bot => bot.privacy?.operationId === operationId)) throw new Error('The operation id already belongs to another Bot');
    if (this.current.pendingConversations.some(link => link.botId === id)) {
      throw new Error('Finish creating this Bot’s conversation before changing its privacy.');
    }
    authorize();
    return this.saveBot({ ...entry, privacy: { folder, operationId, ...(moving.length ? { moving } : {}) } });
  }

  movingPrivateBot(threadId: string): string | undefined {
    return this.current.bots.find(bot => bot.privacy?.moving?.includes(threadId))?.id;
  }

  confirmPrivate(id: string, operationId: string): Bot {
    const entry = this.get(id);
    if (!entry.privacy || entry.privacy.operationId !== operationId) throw new Error('Unknown Private conversion');
    if (!entry.privacy.moving) return entry;
    const { moving: _moving, ...privacy } = entry.privacy;
    return this.saveBot({ ...entry, privacy });
  }

  conversations(botId: string): Conversation[] {
    return structuredClone(this.current.conversations.filter(link => link.botId === botId));
  }

  hasConversationActivity(botId: string): boolean {
    return this.current.conversations.some(link => link.botId === botId) ||
      this.current.pendingConversations.some(link => link.botId === botId);
  }

  // A Thread owns its conversation across CLI session switches. A Bot's ID
  // cannot stand in for either identity (DS-Bot threads.js used that fallback).
  matchesConversation(botId: string, conversationId: string, threadId: string): boolean {
    return this.current.conversations.some(link => link.botId === botId && link.id === conversationId && link.threadId === threadId);
  }

  executionSettingsForConversation(botId: string, conversationId: string, threadId: string) {
    const state = this.executionSettingsStateForConversation(botId, conversationId, threadId);
    return state === 'wait' ? undefined : state;
  }

  executionSettingsStateForConversation(botId: string, conversationId: string, threadId: string) {
    const conversation = this.current.conversations.find(link => link.botId === botId && link.id === conversationId && link.threadId === threadId);
    const bot = this.current.bots.find(row => row.id === botId);
    if (!conversation || conversation.attached || !bot || conversation.executionSettingsAtCreation === null) return undefined;
    const bornProtected = conversation.executionSettingsAtCreation !== undefined ||
      this.current.executionSettingsReceipts?.some(row => row.botId === botId && row.revision === conversation.configRevision);
    if (!bornProtected) return undefined;
    if (bot.executionSettingsRetired && bot.executionSettingsRevision === undefined && bot.executionSettingsBindingHash === undefined) return undefined;
    return this.activeExecutionSettings(bot) ?? 'wait' as const;
  }

  private activeExecutionSettings(bot: Bot) {
    const { modelBinding: binding, executionSettingsRevision: savedRevision, executionSettingsBindingHash: savedHash } = bot;
    if (!binding || bot.archivedAt || bot.privacy?.moving || savedRevision === undefined) return undefined;
    const receipts = this.current.executionSettingsReceipts;
    const receipt = receipts?.find(row => row.botId === bot.id && row.revision === savedRevision);
    // Format-20 candidates before the hash could leave the pointer behind when
    // R02 overwrote the binding. The R02 journal proves that pointer is stale.
    if (!receipt || receipts?.some(row => row !== receipt && row.operationId === receipt.operationId) ||
        (savedHash !== undefined && savedHash !== bindingHash(receipt, binding)) || this.current.initialModels?.some(row =>
      row.operationId.toLowerCase() === receipt.operationId || (row.botId === bot.id && row.revision >= savedRevision))) return undefined;
    return { operationId: receipt.operationId, binding: { ...binding } };
  }

  rememberConversation(link: Conversation): void {
    const bot = this.get(link.botId);
    if (!this.matchesConversation(link.botId, link.id, link.threadId)) throw new Error('This Bot conversation is no longer available.');
    if (bot.currentConversationId === link.id) return;
    // Opening a chat must not invalidate a settings or appearance editor.
    this.save({ ...this.current, bots: this.current.bots.map(item => item.id === bot.id ? { ...item, currentConversationId: link.id } : item) });
  }

  reserveConversation(botId: string, operationId: string): Conversation | PendingConversation {
    const entry = this.get(botId);
    if (entry.archivedAt) throw new Error('This Bot is archived');
    if (entry.privacy?.moving) throw new Error('Finish moving this Bot to its private folder first');
    const previous = this.current.conversations.find(link => link.operationId === operationId) ??
      this.current.pendingConversations.find(link => link.operationId === operationId);
    if (previous) {
      if (previous.botId !== botId || previous.attached) throw new Error('This operation already belongs to another Bot conversation');
      return structuredClone(previous);
    }
    if (this.creation(operationId)) throw new Error('This operation already belongs to a Bot creation');
    const active = this.activeExecutionSettings(entry);
    if (!active && (entry.executionSettingsRevision !== undefined || entry.executionSettingsBindingHash !== undefined)) {
      throw new Error('The saved Bot settings need recovery before starting a conversation.');
    }
    const pending = pendingConversation.parse({
      operationId, botId, configRevision: entry.revision, id: randomUUID(), threadId: randomUUID(), sessionId: randomUUID(),
      executionSettingsAtCreation: active?.operationId ?? null,
    });
    this.save({ ...this.current, pendingConversations: [...this.current.pendingConversations, pending] });
    return structuredClone(pending);
  }

  attachment(operationId: string, botId: string, threadId: string): Conversation | PendingConversation | undefined {
    botOperationId.parse(operationId);
    const previous = this.current.conversations.find(link => link.operationId === operationId) ??
      this.current.pendingConversations.find(link => link.operationId === operationId);
    if (!previous) return undefined;
    if (!previous.attached || previous.botId !== botId || previous.threadId !== threadId) {
      throw new Error('This operation already belongs to another Bot conversation');
    }
    return structuredClone(previous);
  }

  reserveAttachment(botId: string, expectedRevision: number, threadId: string, sessionId: string | undefined, operationId: string,
    protect?: () => void): PendingConversation {
    const bot = this.editable(botId, expectedRevision);
    if (bot.privacy) throw new Error('A Private Bot cannot attach an existing Thread');
    if (this.creation(operationId)) throw new Error('This operation already belongs to a Bot creation');
    if (this.current.conversations.some(link => link.threadId === threadId) ||
        this.current.pendingConversations.some(link => link.threadId === threadId)) {
      throw new Error('This Thread already belongs to a Bot conversation or has an unfinished attachment');
    }
    const pending = pendingConversation.parse({
      id: randomUUID(), botId, threadId, sessionId, configRevision: bot.revision, operationId, attached: true,
    });
    protect?.();
    this.save({ ...this.current, pendingConversations: [...this.current.pendingConversations, pending] });
    return structuredClone(pending);
  }

  pendingAttachment(threadId: string): PendingConversation | undefined {
    const reservation = this.current.pendingConversations.find(link => link.attached && link.threadId === threadId);
    return reservation && structuredClone(reservation);
  }

  // The caller confirms only after the normal ThreadStore has written the link.
  confirmConversation(operationId: string, threadId: string): Conversation {
    const saved = this.current.conversations.find(link => link.operationId === operationId);
    if (saved?.threadId === threadId) return structuredClone(saved);
    const pending = this.current.pendingConversations.find(link => link.operationId === operationId);
    if (!pending || pending.threadId !== threadId) throw new Error('The Thread does not match the conversation reservation');
    const { sessionId: _sessionId, ...link } = pending;
    // A recovered Thread draft may have been made before or after a settings
    // edit. Do not enroll it if the reservation's choice is no longer current.
    const active = this.activeExecutionSettings(this.get(link.botId));
    if (!link.attached && (link.executionSettingsAtCreation === undefined ||
        (active && link.executionSettingsAtCreation !== active.operationId))) {
      link.executionSettingsAtCreation = null;
    }
    this.save({
      ...this.current,
      conversations: [...this.current.conversations, link],
      pendingConversations: this.current.pendingConversations.filter(item => item.operationId !== operationId),
    });
    return structuredClone(link);
  }
}

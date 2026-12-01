// Adapt DS-Bot's list_bots and its Chief authorization from src/host/tools.js
// at d104d9ca18d69a35460f14e15dff4d553181433a, using authenticated Thread links
// and owner-defined grants. Apache-2.0, see ported/NOTICE.
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { lowerMode, raises } from '../access.ts';
import { EFFORT_LEVELS, ErrorCode, RpcError } from '../protocol.ts';
import type { Runner, Turn } from '../runner.ts';
import { cutOut, type ThreadRecord } from '../store.ts';
import { chiefGrant } from './chief-policy.ts';
import { checkedBotWorkFolder } from './conversations.ts';
import { groupDraft, groupTodoCommand, type Group, type GroupTodoCommand } from './group-store.ts';
import type { BotGroups } from './groups.ts';
import type { Bot, BotRepository } from './repository.ts';
import { chiefCreationOrigin, usesExtendedProfileFields, type ChiefCreationOrigin, type Team, type TeamGrant } from './team-state.ts';

type Template = NonNullable<TeamGrant['createBot']>['templates'][number];

export type ChiefCreationAdmission = Omit<ChiefCreationOrigin, 'turnId' | 'inputSeq'> & { repo: BotRepository };
export const chiefBotInput = z.strictObject({ teamRevision: z.int().positive(), template: z.string().min(1),
  name: z.string().trim().min(1), operationId: z.uuid().toLowerCase() });
export const chiefGroupInput = z.strictObject({ teamRevision: z.int().positive(), title: z.string().trim().min(1).max(120),
  memberBotIds: z.array(z.uuid()).min(2).max(12), operationId: z.uuid().toLowerCase() });
export const teamCatalogInput = z.strictObject({
  bot: z.string().trim().min(1).max(120).optional(),
  group: z.string().trim().min(1).max(120).optional(),
});
export const teamProfileInput = z.strictObject({
  name: z.string().min(1).optional(), role: z.string().optional(), instructions: z.string().optional(),
  model: z.string().trim().min(1).max(256).optional(),
  effort: z.enum(EFFORT_LEVELS).nullable().optional(),
  workFolder: z.string().min(1).max(4096).nullable().optional(),
  color: z.string().max(32).nullable().optional(),
  avatar: z.strictObject({ shape: z.string().regex(/^[a-z][\w-]{0,31}$/) }).nullable().optional(),
});
type Profile = z.infer<typeof teamProfileInput>;
export const teamGroupEdit = groupDraft.pick({ title: true, notice: true, memberIds: true }).extend({
  mode: groupDraft.shape.mode.removeDefault(),
  adminId: groupDraft.shape.adminId.nullable(),
  workFolder: groupDraft.shape.workFolder.unwrap().nullable(),
}).partial().strict();
type GroupEdit = z.infer<typeof teamGroupEdit>;
type GroupEditApproval = {
  title: string;
  workFolder: string | null;
  workFolders: { botId: string; botName: string; folder: string }[];
  broaderAccess: boolean;
};

function catalogMatch<T extends { id: string }>(rows: T[], query: string, name: (row: T) => string, kind: 'Bot' | 'Group'): T {
  const id = rows.find(row => row.id === query);
  if (id) return id;
  const key = query.toLowerCase();
  const matches = rows.filter(row => name(row).toLowerCase() === key);
  if (matches.length !== 1) {
    throw new RpcError(ErrorCode.badParams, `Choose one visible ${kind} by exact name or ID.`);
  }
  return matches[0];
}

function ownerPolicyOrdinal(team: Team): number {
  return team.audit.findLastIndex(event => event.kind === 'membership' || event.kind === 'chief' || event.kind === 'grants') + 1;
}

function creationFingerprint(kind: 'bot' | 'group', fields: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify([kind, ...fields])).digest('hex');
}
export class BotTeams {
  private readonly creationCalls = new WeakMap<Turn, Map<string, { origin: ChiefCreationOrigin; fingerprint: string }>>();
  private readonly ports: {
    repo: BotRepository;
    runner: Runner;
    protect: () => void;
    protectChiefCreation?: () => void;
    protectProfileGrants?: () => void;
    chiefGroups?: () => BotGroups;
    groupsForCatalog?: () => Group[];
    redact?: (text: string) => string;
    tasks: (threadId: string) => Promise<void>;
  };

  constructor(ports: BotTeams['ports']) { this.ports = ports; }

  private actor(threadId: string) {
    const { runner, repo } = this.ports;
    const st = runner.threads.get(threadId);
    const link = st?.rec.botLink;
    if (!st || st.rt.deleted || st.rec.copied || !st.rt.turn || !link || link.taskId ||
        !repo.matchesConversation(link.botId, link.conversationId, threadId)) {
      throw new RpcError(ErrorCode.notAllowed, 'An active Bot conversation is required.');
    }
    const bot = repo.get(link.botId);
    if (bot.archivedAt || bot.privacy) throw new RpcError(ErrorCode.notAllowed, 'This Bot cannot use team management tools.');
    return { bot, team: repo.team(repo.teamIdForBot(bot.id)), ceiling: lowerMode(st.rec.permissionMode, runner.accessOf(threadId)) };
  }

  private nonPrivateMember(team: Team, id: string): Bot {
    const bot = this.ports.repo.get(id);
    if (!team.memberIds.includes(id) || bot.archivedAt || bot.privacy) {
      throw new RpcError(ErrorCode.notAllowed, 'Choose an active, non-Private Bot on this team.');
    }
    return bot;
  }

  private binding(template: Template) {
    const { runner } = this.ports;
    const folder = realpathSync.native(template.folder);
    if (folder !== template.folder || !statSync(folder).isDirectory()) throw new Error('The permitted template folder changed.');
    runner.checkBotFolder(folder);
    const account = runner.accounts.get(template.accountId);
    if (!account) throw new Error('The permitted template login is no longer available.');
    const { model } = runner.checkSettings(account, template.model, undefined);
    if (model !== template.model) throw new Error('The permitted template model is no longer available.');
    return { modelBinding: { accountId: account.id, provider: account.provider, model }, workFolder: folder, permissionCeiling: template.permissionCeiling };
  }

  ownerSetGrants(teamId: string, revision: number, chiefId: string, grants: TeamGrant): Team {
    const { repo, runner, protect } = this.ports;
    const templates = grants.createBot?.templates ?? [];
    if (new Set(templates.map(entry => entry.id)).size !== templates.length) throw new Error('Template names must be unique within one grant.');
    for (const template of templates) this.binding(template);
    protect();
    if (grants.createGroup?.sameRequestTemplateIds !== undefined) this.protectChiefCreation();
    this.checkProfileGrantFormat(grants);
    return repo.setTeamGrants(teamId, revision, chiefId, grants, runner.isoNow());
  }

  private protectChiefCreation(): void {
    if (!this.ports.protectChiefCreation) throw new RpcError(ErrorCode.notAllowed, 'Chief creation needs an updated Runner.');
    this.ports.protectChiefCreation();
  }

  private checkProfileGrantFormat(grant: TeamGrant): void {
    if (!usesExtendedProfileFields(grant)) return;
    if (!this.ports.protectProfileGrants) throw new RpcError(ErrorCode.notAllowed, 'Extended Bot profile grants need an updated Runner.');
    this.ports.protectProfileGrants();
  }

  admitCreation(rec: ThreadRecord): ChiefCreationAdmission | undefined {
    const { repo, protectChiefCreation } = this.ports;
    const link = rec.botLink;
    if (!protectChiefCreation || !link || link.groupId || link.taskId || rec.botWorker || rec.copied || rec.moved || rec.archivedAt) return undefined;
    const teamId = repo.teamIdForBot(link.botId);
    if (teamId === repo.workspaceId() || !repo.matchesConversation(link.botId, link.conversationId, rec.id)) return undefined;
    const bot = repo.get(link.botId);
    const team = repo.team(teamId);
    const grant = team.grantByChief[bot.id];
    if (bot.privacy || bot.archivedAt || !team.chiefEnabled || !team.chiefIds.includes(bot.id) || !grant?.createBot && !grant?.createGroup) return undefined;
    return { ...repo.workspaceIdentity(), repo, teamId, chiefId: bot.id, conversationId: link.conversationId,
      threadId: rec.id, policyOrdinal: ownerPolicyOrdinal(team) };
  }

  private creationOrigin(threadId: string) {
    const { repo, runner } = this.ports;
    const st = runner.threads.get(threadId);
    const turn = st?.rt.turn;
    const admitted = turn?.chiefCreation;
    if (!st || !turn || st.rt.deleted || st.rt.moving || st.rt.closing || !turn.dispatched || turn.interruptRequested || turn.foreignOutput ||
        turn.inputs?.size !== 1 || turn.edited.size || !admitted || admitted.repo !== repo) {
      throw new RpcError(ErrorCode.notAllowed, 'Use this tool in the original Chief request.');
    }
    const current = this.admitCreation(st.rec);
    if (!current || current.repo !== repo) throw new RpcError(ErrorCode.notAllowed, 'The Chief request is no longer authorized.');
    const { repo: _repo, ...origin } = admitted;
    const { repo: _current, ...now } = current;
    const exact = chiefCreationOrigin.parse({ ...origin, turnId: turn.turnId, inputSeq: turn.inputs.get(turn.turnId) });
    if (!isDeepStrictEqual(origin, now)) {
      throw new RpcError(ErrorCode.notAllowed, 'The Chief request or its owner policy changed.');
    }
    return { origin: exact, turn };
  }

  bindCreationCall(threadId: string, tool: 'create_bot' | 'create_group', input: unknown): void {
    const { origin, turn } = this.creationOrigin(threadId);
    let operationId: string;
    let fingerprint: string;
    if (tool === 'create_bot') {
      const value = chiefBotInput.parse(input);
      operationId = value.operationId;
      fingerprint = creationFingerprint('bot', [value.teamRevision, value.template, value.name]);
    } else {
      const value = chiefGroupInput.parse(input);
      operationId = value.operationId;
      fingerprint = creationFingerprint('group', [value.teamRevision, value.title, value.memberBotIds]);
    }
    let calls = this.creationCalls.get(turn);
    if (!calls) this.creationCalls.set(turn, calls = new Map());
    const existing = calls.get(operationId);
    if ((existing && existing.fingerprint !== fingerprint) || (!existing && calls.size >= 64)) {
      throw new RpcError(ErrorCode.notAllowed, 'Use one operation ID for each exact Chief creation.');
    }
    calls.set(operationId, { origin, fingerprint });
  }

  private boundCreation(threadId: string, receiptId: string, fingerprint: string): ChiefCreationOrigin {
    const { origin, turn } = this.creationOrigin(threadId);
    const permitted = this.creationCalls.get(turn)?.get(receiptId);
    if (!permitted || permitted.fingerprint !== fingerprint || !isDeepStrictEqual(origin, permitted.origin)) {
      throw new RpcError(ErrorCode.notAllowed, 'This creation was not selected in the original Chief request.');
    }
    this.creationCalls.get(turn)?.delete(receiptId);
    return origin;
  }

  private publishCreation(origin: Omit<ChiefCreationOrigin, 'policyOrdinal'>, kind: 'bot' | 'group',
    receiptId: string, targetId: string, targetRevision: number): void {
    const { repo, runner } = this.ports;
    const { workspaceId, ownerRunnerId, epoch } = repo.workspaceIdentity();
    if (origin.workspaceId !== workspaceId || origin.ownerRunnerId !== ownerRunnerId || origin.epoch !== epoch) return;
    const st = runner.threads.get(origin.threadId);
    const link = st?.rec.botLink;
    if (!st || st.rt.deleted || st.rt.moving || st.rec.copied || st.rec.moved || st.rec.botWorker ||
        link?.botId !== origin.chiefId || link.conversationId !== origin.conversationId || link.groupId || link.taskId ||
        !repo.matchesConversation(origin.chiefId, origin.conversationId, origin.threadId) ||
        cutOut(st.rec, origin.inputSeq)) return;
    const log = runner.store.log(origin.threadId);
    const [input] = log.read(origin.inputSeq, origin.inputSeq);
    if (input?.type !== 'user.message' || input.turnId !== origin.turnId || input.botInput?.kickoff) return;
    if (!log.read(origin.inputSeq, log.lastSeq).some(event => event.type === 'bot.creation.result' && event.receiptId === receiptId)) {
      runner.emit(st, { type: 'bot.creation.result', kind, receiptId, targetId, targetRevision, inputSeq: origin.inputSeq }, origin.turnId);
    }
  }

  recoverCreationResults(): void {
    for (const team of this.ports.repo.teams()) {
      for (const event of team.audit) {
        const proof = event.chiefCreation;
        if (proof && event.botId) this.publishCreation(proof.origin, 'bot', proof.receiptId, event.botId, proof.botRevision);
      }
    }
    for (const proof of this.ports.chiefGroups?.().store.savedChiefCreations() ?? []) {
      this.publishCreation(proof, 'group', proof.receiptId, proof.groupId, proof.groupRevision);
    }
  }

  read(threadId: string) {
    const { repo } = this.ports;
    const { bot, team } = this.actor(threadId);
    const members = team.memberIds.map(id => repo.get(id)).filter(entry => !entry.archivedAt)
      .map(({ id, name, role, revision }) => ({ id, name, role, revision }));
    return { teamId: team.id, title: team.title, revision: team.revision, members,
      grant: team.chiefEnabled && team.chiefIds.includes(bot.id) ? team.grantByChief[bot.id] : undefined };
  }

  listBots(threadId: string, input: z.infer<typeof teamCatalogInput>) {
    const { repo, runner } = this.ports;
    const { bot, team } = this.actor(threadId);
    const members = team.memberIds.map(id => repo.get(id)).filter(entry => !entry.archivedAt && !entry.privacy);
    const memberIds = new Set(members.map(entry => entry.id));
    const chief = team.chiefEnabled && team.chiefIds.includes(bot.id);
    const visible = (this.ports.groupsForCatalog?.() ?? []).filter(group =>
      group.teamId === team.id && !group.archivedAt && group.memberIds.every(id => memberIds.has(id)) &&
      (chief || group.memberIds.includes(bot.id)));
    const selectedBot = input.bot && catalogMatch(members, input.bot, row => row.name, 'Bot');
    const selectedGroup = input.group && catalogMatch(visible, input.group, row => row.title, 'Group');
    if (selectedBot && selectedGroup && !selectedGroup.memberIds.includes(selectedBot.id)) {
      throw new RpcError(ErrorCode.badParams, 'This Bot is not a member of that Group.');
    }

    const visibleGroups = new Set(visible.map(group => group.id));
    const working = new Set<string>();
    for (const { rec, rt } of runner.threads.values()) {
      const link = rec.botLink;
      if (link && memberIds.has(link.botId) && rt.turn && !rt.deleted && !rec.copied && !rec.archivedAt &&
          (!link.groupId || visibleGroups.has(link.groupId))) working.add(link.botId);
    }
    const bots = members.filter(entry => (!selectedBot || entry.id === selectedBot.id) &&
      (!selectedGroup || selectedGroup.memberIds.includes(entry.id)));
    const groups = visible.filter(group => (!selectedGroup || group.id === selectedGroup.id) &&
      (!selectedBot || group.memberIds.includes(selectedBot.id)));
    return {
      team: { id: team.id, title: team.title, revision: team.revision },
      bots: bots.map(({ id, name, role, revision }) => ({ id, name, role, revision, working: working.has(id) })),
      groups: groups.map(({ id, title, revision, memberIds, adminId }) => ({ id, title, revision, memberIds, adminId })),
    };
  }

  createBot(threadId: string, revision: number, templateId: string, name: string) {
    const { repo, runner, protect } = this.ports;
    const { bot, team, ceiling } = this.actor(threadId);
    const grant = chiefGrant(team, bot, 'createBot', revision);
    const template = grant.templates.find(entry => entry.id === templateId);
    if (!template || raises(template.permissionCeiling, ceiling)) {
      throw new RpcError(ErrorCode.notAllowed, 'Use one permitted Bot template within your current permission.');
    }
    if (team.audit.filter(event => event.kind === 'bot-created' && event.actorId === bot.id).length >= grant.maxCreated) {
      throw new RpcError(ErrorCode.notAllowed, 'This Chief has reached its permitted number of created Bots.');
    }
    const binding = this.binding(template);
    protect();
    return repo.createManagedBot(team.id, revision, bot.id, runner.isoNow(), {
      name, role: template.role, instructions: template.instructions, ...binding,
    });
  }

  createBotForRequest(threadId: string, revision: number, templateId: string, name: string, receiptId: string) {
    const { repo } = this.ports;
    const { bot, team, ceiling } = this.actor(threadId);
    const fingerprint = creationFingerprint('bot', [revision, templateId, name.trim()]);
    const origin = this.boundCreation(threadId, receiptId, fingerprint);
    if (this.ports.chiefGroups?.().store.findChiefGroupCreation(receiptId)) {
      throw new RpcError(ErrorCode.notAllowed, 'This operation ID already belongs to a Chief Group.');
    }
    const currentGrant = chiefGrant(team, bot, 'createBot', team.revision);
    const template = currentGrant.templates.find(entry => entry.id === templateId);
    if (!template || raises(template.permissionCeiling, ceiling)) {
      throw new RpcError(ErrorCode.notAllowed, 'Use one permitted Bot template within your current permission.');
    }
    const previous = repo.teams().flatMap(row => row.audit).find(event => event.chiefCreation?.receiptId.toLowerCase() === receiptId);
    if (previous?.chiefCreation && previous.botId) {
      const proof = previous.chiefCreation;
      if (!isDeepStrictEqual(proof.origin, origin) || proof.fingerprint !== fingerprint) {
        throw new RpcError(ErrorCode.notAllowed, 'This operation ID already belongs to another Chief creation.');
      }
      this.publishCreation(origin, 'bot', receiptId, previous.botId, proof.botRevision);
      return { receiptId, botId: previous.botId, botRevision: proof.botRevision, teamRevision: proof.teamRevision };
    }
    chiefGrant(team, bot, 'createBot', revision);
    if (team.audit.filter(event => event.kind === 'bot-created' && event.actorId === bot.id).length >= currentGrant.maxCreated) {
      throw new RpcError(ErrorCode.notAllowed, 'This Chief has reached its permitted number of created Bots.');
    }
    const settings = { name, role: template.role, instructions: template.instructions, ...this.binding(template) };
    this.protectChiefCreation();
    const saved = repo.createManagedBot(team.id, revision, bot.id, this.ports.runner.isoNow(), settings, { origin, receiptId, fingerprint, templateId });
    this.publishCreation(origin, 'bot', receiptId, saved.bot.id, saved.bot.revision);
    return { receiptId, botId: saved.bot.id, botRevision: saved.bot.revision, teamRevision: saved.team.revision };
  }

  createGroupForRequest(threadId: string, input: z.infer<typeof chiefGroupInput>) {
    const { repo, chiefGroups } = this.ports;
    if (!chiefGroups) throw new RpcError(ErrorCode.notAllowed, 'Chief Group creation needs an updated Runner.');
    const { teamRevision, title, memberBotIds, operationId } = chiefGroupInput.parse(input);
    const fingerprint = creationFingerprint('group', [teamRevision, title, memberBotIds]);
    const origin = this.boundCreation(threadId, operationId, fingerprint);
    const { bot, team, ceiling } = this.actor(threadId);
    const groups = chiefGroups();
    const saved = groups.store.findChiefGroupCreation(operationId);
    const grant = chiefGrant(team, bot, 'createGroup', saved ? team.revision : teamRevision);
    if (!memberBotIds.includes(bot.id) || !grant.memberBotIds.includes(bot.id)) {
      throw new RpcError(ErrorCode.notAllowed, 'The Chief must be an explicitly permitted member of this Group.');
    }
    if (repo.teams().some(other => other.audit.some(event => event.chiefCreation?.receiptId.toLowerCase() === operationId))) {
      throw new RpcError(ErrorCode.notAllowed, 'This operation ID already belongs to a Bot creation.');
    }
    for (const id of memberBotIds) {
      const member = this.nonPrivateMember(team, id);
      if (grant.memberBotIds.includes(id)) continue;
      const birth = team.audit.find(event => event.botId === id && event.kind === 'bot-created')?.chiefCreation;
      if (!birth || !isDeepStrictEqual(birth.origin, origin) || birth.botRevision !== member.revision ||
          !grant.sameRequestTemplateIds?.includes(birth.templateId) ||
          !team.grantByChief[bot.id]?.createBot?.templates.some(template => template.id === birth.templateId)) {
        throw new RpcError(ErrorCode.notAllowed, 'A requested Bot is outside this Chief’s Group creation grant.');
      }
    }
    const { policyOrdinal: _policyOrdinal, ...scope } = origin;
    const result = groups.createChiefGroup({ teamId: team.id, title, memberIds: memberBotIds, adminId: bot.id,
      mode: 'admin', ceiling: ceiling === 'plan' ? 'plan' : 'ask' }, { ...scope, receiptId: operationId, fingerprint },
    grant.maxCreated, () => this.protectChiefCreation());
    this.publishCreation(origin, 'group', result.receiptId, result.groupId, result.groupRevision);
    return result;
  }

  private editableBot(threadId: string, revision: number, botId: string, botRevision: number, update: Profile) {
    const { bot, team } = this.actor(threadId);
    const grant = chiefGrant(team, bot, 'updateOtherBot', revision);
    if (!grant.botIds.includes(botId) || Object.keys(update).some(field => !grant.fields.some(allowed => allowed === field))) {
      throw new RpcError(ErrorCode.notAllowed, 'This Chief cannot update those settings on that Bot.');
    }
    const target = this.nonPrivateMember(team, botId);
    if (target.revision !== botRevision) throw new RpcError(ErrorCode.busy, 'The Bot changed. Read its current settings.');
    return { actor: bot, team, target };
  }

  private updatedModel(target: Bot, model: Profile['model'], effort: Profile['effort']): Bot['modelBinding'] {
    if (model === undefined && effort === undefined) return undefined;
    const { runner } = this.ports;
    const binding = target.modelBinding;
    const account = binding && runner.usableAccounts().find(row => row.id === binding.accountId && row.provider === binding.provider);
    if (!binding || !account || account.signedOut || account.planEnded) {
      throw new Error('Set the Bot’s available login and model in Settings first.');
    }
    const selected = model ?? binding.model;
    const level = effort === undefined ? binding.effort : effort ?? undefined;
    const checked = runner.checkSettings(account, selected, level);
    if (!account.models?.some(choice => choice.id === selected) || checked.model !== selected || checked.effort !== level) {
      throw new Error('That model or thinking level is not available on the Bot’s login.');
    }
    const { effort: _effort, useModelDefaultEffort: defaultEffort, ...unchanged } = binding;
    return {
      ...unchanged, model: selected,
      ...(level !== undefined ? { effort: level } : effort === null || defaultEffort ? { useModelDefaultEffort: true as const } : {}),
    };
  }

  async editBot(threadId: string, revision: number, botId: string, botRevision: number, update: Profile,
    approveFolder?: (name: string, folder: string | null) => Promise<void>) {
    const { repo, runner, protect } = this.ports;
    const { actor, team, target } = this.editableBot(threadId, revision, botId, botRevision, update);
    const { model, effort, workFolder: requestedFolder, ...settings } = update;
    const workFolder = requestedFolder === undefined ? undefined : checkedBotWorkFolder(runner, requestedFolder) ?? null;
    if (requestedFolder !== undefined && (workFolder ?? undefined) !== target.workFolder) {
      if (!approveFolder) throw new Error('The owner must confirm this Bot’s work folder.');
      await approveFolder(target.name, workFolder ?? null);
      this.editableBot(threadId, revision, botId, botRevision, update);
      if ((checkedBotWorkFolder(runner, requestedFolder) ?? null) !== workFolder) {
        throw new Error('The work folder changed during approval. Nothing was saved.');
      }
    }
    const modelBinding = this.updatedModel(target, model, effort);
    protect();
    this.checkProfileGrantFormat(team.grantByChief[actor.id] ?? {});
    return repo.updateManagedBot(team.id, revision, actor.id, botId, botRevision, { ...settings, modelBinding, workFolder }, runner.isoNow());
  }

  private grantedGroup(threadId: string, revision: number, groupId: string, groupRevision: number) {
    const { bot, team, ceiling } = this.actor(threadId);
    const { groupIds } = chiefGrant(team, bot, 'updateGroup', revision);
    if (!groupIds.includes(groupId)) throw new RpcError(ErrorCode.notAllowed, 'The owner has not allowed this Chief to manage this Group.');
    const service = this.ports.chiefGroups?.();
    if (!service) throw new RpcError(ErrorCode.notAllowed, 'Group management needs an updated Runner.');
    const group = service.store.get(groupId).group;
    if (group.teamId !== team.id || group.archivedAt) {
      throw new RpcError(ErrorCode.notAllowed, 'Choose an active Group on this team.');
    }
    if (group.revision !== groupRevision) throw new RpcError(ErrorCode.busy, 'The Group changed. Read its current settings.');
    return { bot, team, ceiling, service, group };
  }

  async editGroup(threadId: string, revision: number, groupId: string, groupRevision: number, input: GroupEdit,
    approve?: (approval: GroupEditApproval) => Promise<void>) {
    const { runner } = this.ports;
    const changes = teamGroupEdit.parse(input);
    const inspect = () => {
      const { team, ceiling, service, group } = this.grantedGroup(threadId, revision, groupId, groupRevision);
      const ids = changes.memberIds ?? group.memberIds;
      const members = ids.map(id => this.nonPrivateMember(team, id));
      if (new Set(ids).size !== ids.length || (changes.adminId && !ids.includes(changes.adminId))) {
        throw new RpcError(ErrorCode.badParams, 'Choose distinct members and an admin from those members.');
      }
      const workFolder = changes.workFolder === undefined ? group.workFolder : service.resolveWorkFolder(changes.workFolder);
      const folderChanged = workFolder !== group.workFolder;
      const working = members.filter(member => folderChanged || !group.memberIds.includes(member.id));
      if (working.length && workFolder && service.resolveWorkFolder(workFolder) !== workFolder) {
        throw new Error('Choose the Group working folder again.');
      }
      const workFolders = working.map(member => ({
        botId: member.id,
        botName: member.name,
        folder: service.resolveWorkFolder(workFolder ?? member.workFolder ?? runner.cfg.defaults.cwd)!,
      }));
      const broaderAccess = raises(group.ceiling, ceiling);
      const approval: GroupEditApproval | undefined = folderChanged || workFolders.length > 0 || broaderAccess
        ? { title: group.title, workFolder: workFolder ?? null, workFolders, broaderAccess }
        : undefined;
      return { service, workFolder, approval };
    };
    const plan = inspect();
    if (plan.approval) {
      if (!approve) throw new Error('The owner must confirm this Group change.');
      await approve(plan.approval);
      const current = inspect();
      if (current.service !== plan.service || !isDeepStrictEqual(current.approval, plan.approval)) {
        throw new Error('The Group or its working folders changed during approval. Nothing was saved.');
      }
    }
    return plan.service.update(groupId, groupRevision, {
      ...changes, ...(changes.workFolder !== undefined && { workFolder: plan.workFolder ?? null }),
    });
  }

  async postToGroup(threadId: string, revision: number, groupId: string, groupRevision: number, operationId: string, text: string,
    approve: (title: string, groupCeiling: Group['ceiling']) => Promise<void>) {
    const { group } = this.grantedGroup(threadId, revision, groupId, groupRevision);
    await approve(group.title, group.ceiling);
    const { bot, service } = this.grantedGroup(threadId, revision, groupId, groupRevision);
    return service.post(groupId, operationId, text, undefined, bot);
  }

  async archiveGroup(threadId: string, revision: number, groupId: string, groupRevision: number, approve: (title: string) => Promise<void>) {
    const { group, service } = this.grantedGroup(threadId, revision, groupId, groupRevision);
    service.assertIdleForArchive(groupId);
    await approve(group.title);
    const current = this.grantedGroup(threadId, revision, groupId, groupRevision);
    current.service.assertIdleForArchive(groupId);
    return current.service.archive(groupId, groupRevision);
  }

  async groupTodo(threadId: string, revision: number, groupId: string, groupRevision: number, input: GroupTodoCommand,
    approve: (title: string, command: Exclude<GroupTodoCommand, { action: 'list' }>) => Promise<void>) {
    const command = groupTodoCommand.parse(input);
    const { group, service } = this.grantedGroup(threadId, revision, groupId, groupRevision);
    if (command.action === 'list') return service.store.todos(groupId);
    await approve(group.title, command);
    const current = this.grantedGroup(threadId, revision, groupId, groupRevision);
    const { runner } = this.ports;
    const result = current.service.store.changeTodos(groupId, command, current.bot.id, runner.isoNow());
    runner.notify({ method: 'bots.groups.updated', params: {} });
    return result;
  }

  async stopBot(threadId: string, revision: number, botId: string, reason: string) {
    const { bot, team } = this.actor(threadId);
    const { repo, runner, protect, tasks } = this.ports;
    const grant = chiefGrant(team, bot, 'stopOtherBot', revision);
    if (botId === bot.id || !grant.botIds.includes(botId)) {
      throw new RpcError(ErrorCode.notAllowed, 'This Chief cannot stop that Bot.');
    }
    this.nonPrivateMember(team, botId);
    const affected = [...runner.threads.values()].filter(st => st.rec.botLink?.botId === botId && !st.rec.copied && !st.rt.deleted);
    protect();
    const safeReason = this.ports.redact?.(reason) ?? 'Team management request';
    const next = repo.noteManagedStop(team.id, revision, bot.id, botId, safeReason, runner.isoNow());
    for (const st of affected) {
      const current = this.actor(threadId);
      if (current.team.id !== next.id || current.team.revision !== next.revision) {
        throw new Error('The Bot team changed before every requested Thread could be stopped.');
      }
      const taskId = st.rec.botLink?.taskId;
      if (taskId) await tasks(taskId);
      else runner.interrupt(st.rec.id);
      runner.emit(st, { type: 'system.note', text: `Stopped by ${bot.name}: ${safeReason}` });
    }
    return { team: next, stoppedThreads: affected.map(st => st.rec.id) };
  }
}

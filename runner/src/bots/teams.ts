// Adapt DS-Bot's list_bots and its Chief authorization from src/host/tools.js
// at d104d9ca18d69a35460f14e15dff4d553181433a, using authenticated Thread links
// and owner-defined grants. Apache-2.0, see ported/NOTICE.
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { lowerMode, raises } from '../access.ts';
import { ErrorCode, RpcError } from '../protocol.ts';
import type { Runner, Turn } from '../runner.ts';
import { cutOut, type ThreadRecord } from '../store.ts';
import { chiefGrant } from './chief-policy.ts';
import type { Group } from './group-store.ts';
import type { BotGroups } from './groups.ts';
import type { Bot, BotRepository } from './repository.ts';
import { chiefCreationOrigin, type ChiefCreationOrigin, type Team, type TeamGrant } from './team-state.ts';

type Profile = Partial<Pick<Bot, 'name' | 'role' | 'instructions'>>;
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
    return repo.setTeamGrants(teamId, revision, chiefId, grants, runner.isoNow());
  }

  private protectChiefCreation(): void {
    if (!this.ports.protectChiefCreation) throw new RpcError(ErrorCode.notAllowed, 'Chief creation needs an updated Runner.');
    this.ports.protectChiefCreation();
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

  editBot(threadId: string, revision: number, botId: string, botRevision: number, update: Profile) {
    const { repo, runner, protect } = this.ports;
    const { bot, team } = this.actor(threadId);
    const grant = chiefGrant(team, bot, 'updateOtherBot', revision);
    if (!grant.botIds.includes(botId) || Object.keys(update).some(field => !grant.fields.some(allowed => allowed === field))) {
      throw new RpcError(ErrorCode.notAllowed, 'This Chief cannot update those settings on that Bot.');
    }
    this.nonPrivateMember(team, botId);
    protect();
    return repo.updateManagedBot(team.id, revision, bot.id, botId, botRevision, update, runner.isoNow());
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

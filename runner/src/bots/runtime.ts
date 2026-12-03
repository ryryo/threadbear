import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { z } from 'zod';
import type { Clock } from '../clock.ts';
import { ErrorCode, RpcError, type PermissionMode } from '../protocol.ts';
import { lowerMode, raises } from '../access.ts';
import { PermissionChanges } from './permission-changes.ts';
import type { Runner } from '../runner.ts';
import type { ThreadRecord } from '../store.ts';
import { BotConversations } from './conversations.ts';
import { BotCreationCatalog } from './create-catalog.ts';
import { BOT_ABANDON_FORMAT, BOT_CHIEF_CREATION_FORMAT, BOT_CHIEF_PROFILE_FORMAT, BOT_CREATION_FORMAT, BOT_DEVICE_FORMAT, BOT_ELAPSED_SCHEDULE_FORMAT, BOT_ERASE_FORMAT, BOT_GROUP_FORMAT, BOT_MEMORY_MOVE_FORMAT, BOT_OPTIONAL_GROUP_ADMIN_FORMAT, BOT_REQUEST_FORMAT, BOT_ROSTER_FLAGS_FORMAT, BOT_SCHEDULE_FORMAT, BOT_TASK_FORMAT, BOT_TEAM_FORMAT, BOT_TRANSFER_FORMAT, hasChiefCreationData, hasPrivateBotData, PRIVATE_BOT_FORMAT, protectBotData, supervisorGuardsBotData } from './format.ts';
import { ReviewQueue } from './memory-review.ts';
import { foldersOverlap } from './privacy-folders.ts';
import { BotRepository, botOperationId, initialModelTarget, type BotWorkspaceIdentity, type InitialModelTarget } from './repository.ts';
import { rosterMark } from './roster-mark.mjs';
import { modelRow } from '../runner/models.ts';
import { BotReviews, type BotReviewOptions } from './reviews.ts';
import { ReviewCheckpoints } from './review-checkpoints.ts';
import { botMethods, botRequestMethods, method } from './rpc.ts';
import { closeProfilePanelInput, openProfilePanelInput, ProfileCreationUnconfirmed, ProfilePanelServer, type ConversationMemoryConnection, type ProfileCreationNotice, type ProfileFolderConnection, type ProfileMemoryRequest } from './profile-panel.ts';
import { taskConversationPanel } from './task-conversation-panel.ts';
import { MemoryPanel, type MemoryMovePlace, type MemoryPanelLanguage } from './memory-panel.ts';
import { install as installAvatarLibrary } from './ported/avatar-library.js';
import { BotRequests } from './request-service.ts';
import { atomicWriteFileSync } from '../fsutil.ts';
import { BotTeams } from './teams.ts';
import { teamMethods } from './team-rpc.ts';
import { TaskJournal } from './task-journal.ts';
import { BotTaskThreads } from './task-threads.ts';
import { botTaskMethods } from './task-rpc.ts';
import type { BotInputRef } from '../protocol.ts';
import { GroupStore } from './group-store.ts';
import { BotGroups } from './groups.ts';
import { groupMethods } from './group-rpc.ts';
import type { GroupPanelConnection, GroupPanelPorts, GroupPanelSnapshot } from './group-settings-panel.ts';
import { DeviceBotWorkspace, type BotNoteErasure, type BotNoteErasureReply } from './device-workspace.ts';
import { BotNoteErasureQueue, noteErasureInput, noteErasureStatusInput, type ConfirmedNoteErasure, type NoteErasureIntent } from './memory-erasure-queue.ts';
import { deviceAction } from './device-actions.ts';
import type { BotScheduleScope } from './schedule-rpc.ts';
import { conversationSchedulePanel } from './conversation-schedule-panel.ts';
import type { Scheduler } from '../schedules.ts';
import { BotScheduleTargets } from './schedule-target.ts';
import type { ForgetInput, RecallInput, RememberInput } from './memory-tool.ts';
import type { MemoryActor } from './memory-policy.ts';
import { MAIN, MEMORY_LIMITS, TEAM_SHARED, cleanTopic } from './ported/memory-entries.js';
import { memoryRecall, memoryRecallSource } from './ported/memory-recall.js';
import { activeBotInput } from './turn-proof.ts';
import { reviewGroupMemory } from './group-auto-memory.ts';
import type { GroupBook } from './group-store.ts';

import { BotWorkspaceTransfer } from './workspace-transfer.ts';
import { captureManagedMemoryBackup, listManagedMemoryBackups, openManagedMemoryBackup, saveManagedMemoryBackup, savedManagedMemoryBackup, scopedBackupNotes, scrubManagedMemoryBackups, selectBackupMemoryNote, type BackupMemoryCreateInput, type BackupMemoryPreviewInput, type BackupMemoryRestoreInput } from './managed-memory-restore.ts';
import type { PersonalMemory } from './ported/personal-memory.js';
import type { PackEntry } from '../move-pack.ts';

type BotMemoryActor = Extract<MemoryActor, { kind: 'bot' }>;
function memberGroupName(bots: { id: string; name: string }[], members: string[]) {
  return members.flatMap(id => bots.find(bot => bot.id === id)?.name ?? []).join(', ').slice(0, 120).trimEnd() || 'Group';
}

type BackupPreflight<T> = (files: readonly PackEntry[], identity: BotWorkspaceIdentity, apply: () => T) => Promise<T>;
type BackupPreview = { checksum: string; revision: string; notes: { id: string; text: string }[] };

type Options = {
  home: string;
  runner: () => Runner;
  owner: () => string;
  guarded: () => boolean;
  owns: () => boolean;
  canChangePrivacy?: () => boolean;
  protectPrivacy?: () => void;
  withdrawShared?: (threadIds: readonly string[]) => Promise<void>;
  withdrawDeviceProfile?: (botId: string) => Promise<() => void>;
  eraseNoteFromMirror?: (input: BotNoteErasure) => Promise<BotNoteErasureReply>;
  readyForNoteErasure?: () => boolean;
  archiveExporting?: () => boolean;
  peerOwns?: (threadId: string) => boolean;
  threadUnavailableForAttachment?: (threadId: string) => boolean;
};
type ReviewDeps = Pick<BotReviewOptions, 'redact' | 'askers' | 'privateFolder'> & { clock: Clock; onError: (id: string) => void };

export class BotRuntime {
  private readonly options: Options;
  private repository?: BotRepository;
  private transferService?: BotWorkspaceTransfer;
  private privateData?: boolean;
  private readonly privacyChange = new Map<string, Promise<unknown>>();
  private workspace?: { repo: BotRepository; conversations: BotConversations };
  private reviewService?: BotReviews;
  private requestService?: BotRequests;
  private taskService?: BotTaskThreads;
  private teamService?: BotTeams;
  private groupService?: BotGroups;
  private scheduleTargets?: BotScheduleTargets;
  private deviceWorkspace?: DeviceBotWorkspace;
  private noteErasureQueue?: BotNoteErasureQueue;
  private profilePanel?: ProfilePanelServer;
  private groupWake = false;
  private permissionChanges?: PermissionChanges;
  private readonly taskWake = new Set<string>();
  private requestListener?: () => void;
  private readonly requestWake = new Set<string>();
  private reviewQueue?: ReviewQueue;
  private reviewDeps?: ReviewDeps;
  private stopListening?: () => void;
  private initialModelCatalog?: BotCreationCatalog;

  readonly methods = Object.assign(botMethods(() => this.getWorkspace(), () => this.reviews(), p => this.makePrivate(p), () => this.protectNewFormat(), () => this.requestsAvailable()), botRequestMethods(() => this.requests()), botTaskMethods(() => this.tasks()),
    teamMethods(() => ({
      repo: this.getWorkspace().repo, teams: this.teams(), now: () => this.options.runner().isoNow(),
      protect: () => this.protectTeamData(), setCeiling: (bot, rev, cap) => this.setBotCeiling(bot, rev, cap),
    })), groupMethods(() => this.groups(), (groupId, seq, operationId, text) => this.approveGroupNote(groupId, seq, operationId, text),
      () => this.optionalGroupAdminAvailable()), {
    'bots.status': (_params: Record<string, unknown>) => this.status(),
    'bots.roster.flags': method(z.strictObject({
      target: z.strictObject({ kind: z.enum(['bot', 'group']), id: z.uuid() }),
      expectedRevision: z.int().positive(),
      flags: z.strictObject({ pinned: z.boolean().optional(), hidden: z.boolean().optional() })
        .refine(flags => flags.pinned !== undefined || flags.hidden !== undefined),
    }), ({ target, expectedRevision, flags }) => {
      if (!this.rosterFlagsAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Wait for the owning Runner to be ready to save list preferences.');
      const protect = () => protectBotData(this.options.home, BOT_ROSTER_FLAGS_FORMAT);
      return target.kind === 'bot'
        ? { bot: this.repo().setRosterFlags(target.id, expectedRevision, flags, protect) }
        : { group: this.groups().store.setRosterFlags(target.id, expectedRevision, flags, protect) };
    }),
    'bots.conversations.retryKickoff': method(z.object({ botId: z.uuid(), conversationId: z.uuid(), threadId: z.uuid(), failedTurnId: z.uuid() }), input => {
      if (!this.creationAvailable()) throw new RpcError(ErrorCode.notAllowed, 'This Runner cannot repair an initial Bot conversation.');
      return this.options.runner().retryBotKickoff(input);
    }),
    'bots.conversations.initialModel': method(initialModelTarget, target => this.initialModelView(target)),
    'bots.conversations.resumeInitialModel': method(initialModelTarget.extend({ epoch: z.int().positive(), operationId: botOperationId }), target => {
      if (!this.creationAvailable()) throw new RpcError(ErrorCode.notAllowed, 'This Runner cannot finish a Bot model selection now.');
      return this.getWorkspace().conversations.resumeInitialModel(target);
    }),
    'bots.conversations.chooseInitialModel': method(initialModelTarget.extend({ epoch: z.int().positive(), revision: z.int().positive(),
      generation: z.string().regex(/^[a-f0-9]{64}$/), modelRef: z.string().min(1).max(160), operationId: botOperationId }), input => {
      if (!this.creationAvailable()) throw new RpcError(ErrorCode.notAllowed, 'This Runner cannot choose an initial Bot model now.');
      const { generation, modelRef, ...target } = input;
      const fingerprint = createHash('sha256').update(JSON.stringify([generation, modelRef])).digest('hex');
      return this.getWorkspace().conversations.chooseInitialModel({ ...target, fingerprint }, () => {
        const view = this.initialModelView(target);
        if (!view.card || (view.card.state !== 'unselected' && view.card.state !== 'lost') ||
            !view.card.models.some(row => row.ref === modelRef)) throw new Error('Refresh the available Bot models before choosing one.');
        const binding = this.modelCatalog().binding(generation, modelRef, undefined);
        if (!binding) throw new Error('Choose an available Bot model.');
        return binding;
      });
    }),
    'bots.memory.erasureStatus': method(noteErasureStatusInput, ({ scope }) => this.noteErasureStatus(scope)),
    'bots.memory.erase': method(noteErasureInput, input => this.eraseConfirmedNote(input)),
  });

  constructor(options: Options) {
    this.options = options;
  }

  private modelCatalog(): BotCreationCatalog {
    return this.initialModelCatalog ??= new BotCreationCatalog(this.options.runner(), true);
  }

  private initialModelView(target: InitialModelTarget) {
    if (!this.creationAvailable()) return { card: null };
    const { repo, conversations } = this.getWorkspace();
    const { rec } = conversations.initialModelThread(target);
    const bot = repo.get(target.botId);
    if (bot.archivedAt) return { card: null };
    const account = this.options.runner().usableAccounts().find(item => item.id === rec.accountId && item.provider === rec.provider);
    const local = rec.botInitialLocalModel?.accountId === rec.accountId && rec.botInitialLocalModel.model === rec.model;
    const { generation, models, defaultModel } = this.modelCatalog().view();
    const available = models.filter(row => !row.ref.startsWith('local-acp-'));
    const lost = account?.models !== undefined ? !modelRow(account, rec.model, rec.explicitModel)
      : !account && available.length > 0;
    const pending = repo.initialModelReceipt(target);
    const state = pending ? 'pending' : !rec.model ? 'unselected'
      : local && (!account || account.signedOut || account.planEnded || lost) ? 'localUnavailable'
        : !local && lost ? 'lost' : undefined;
    if (!state) return { card: null };
    return { card: { state, model: rec.model, epoch: repo.workspaceIdentity().epoch, generation, defaultModel, pendingOperationId: pending?.operationId,
      loginToRepair: account?.signedOut ? account.id : undefined,
      bot: { name: bot.name, revision: bot.revision, avatar: bot.avatar, rosterMark: rosterMark(bot) },
      models: available } };
  }

  status() {
    const reason = this.unavailable();
    const groups = this.groupsAvailable();
    const tasks = this.tasksAvailable();
    return { enabled: this.options.owns(), available: reason === undefined,
      requests: this.requestsAvailable(), requestAbandonment: this.requestAbandonmentAvailable(), tasks, teams: this.teamsAvailable(),
      groups, groupSettings: groups, groupSettingsPanel: groups, schedules: this.botSchedulesAvailable(), profilePanel: reason === undefined, profileManagement: reason === undefined,
      chiefGrantPanel: this.teamsAvailable(), conversationTasks: tasks, conversationSchedules: this.botSchedulesAvailable(),
      workspaceSchedulesPanel: this.botSchedulesAvailable(), workspaceScheduleEditPanel: this.botSchedulesAvailable(),
      memoryPanel: reason === undefined, groupMemoryPanel: groups,
      createPanel: this.creationAvailable(), createPanelStart: this.creationAvailable(), rosterFlags: this.rosterFlagsAvailable(), reason };
  }

  private rosterFlagsAvailable(): boolean {
    return this.unavailable() === undefined && this.options.canChangePrivacy?.() === true &&
      supervisorGuardsBotData(this.options.home, BOT_ROSTER_FLAGS_FORMAT);
  }

  profilePanelControl(scheduler?: Scheduler) {
    return {
      open: (params: Record<string, unknown>, connected: () => boolean, openMemory: (request: ProfileMemoryRequest) => void,
        notify?: (notice: ProfileCreationNotice) => void, connection?: ConversationMemoryConnection, folders?: ProfileFolderConnection,
        groupDesktop?: GroupPanelConnection) => {
        const input = openProfilePanelInput.safeParse(params);
        if (!input.success) throw new RpcError(ErrorCode.badParams, 'Choose the Bot whose profile to open.');
        const isCreation = 'create' in input.data;
        if (isCreation && !this.creationAvailable()) {
          throw new RpcError(ErrorCode.notAllowed, 'Bot creation needs the current owning Runner and its updated supervisor.');
        }
        const identity = this.getWorkspace().repo.workspaceIdentity();
        this.profilePanel ??= new ProfilePanelServer({
          read: id => {
            const bot = this.getWorkspace().repo.get(id);
            return bot.archivedAt ? undefined : bot;
          },
          countMemory: id => this.getWorkspace().conversations.scopedMemory.open({ kind: 'bot', id }, { kind: 'owner' }, 'read')
            .list(this.options.runner().isoNow().slice(0, 10)).length,
          memoryPanel: (id, language) => this.originalMemoryPanel(id, language),
          update: (id, revision, changes) => this.getWorkspace().repo.update(id, revision, changes),
          execution: id => this.modelCatalog().executionView(this.getWorkspace().repo.get(id).modelBinding),
          saveExecution: (id, { expectedRevision, generation, model, effort }) =>
            this.getWorkspace().repo.setModelBinding(id, expectedRevision, this.modelCatalog().binding(generation, model ?? undefined, effort)),
          updateAppearance: (id, revision, changes) => this.getWorkspace().repo.updateAppearance(id, revision, changes),
          management: {
            read: id => {
              const { repo } = this.getWorkspace();
              const bot = repo.get(id);
              if (bot.archivedAt) return undefined;
              const chief = repo.teams().some(team => team.chiefIds.includes(id));
              return {
                name: bot.name, workFolder: bot.workFolder ?? null, privateFolder: bot.privacy?.folder,
                isPrivate: Boolean(bot.privacy), permissionCeiling: bot.permissionCeiling ?? 'full',
                pinned: bot.pinned === true, hidden: bot.hidden === true,
                canChooseFolder: !bot.privacy,
                canMakePrivate: !chief && !bot.privacy && this.options.canChangePrivacy?.() === true,
                canSetPermission: this.teamsAvailable() && this.options.canChangePrivacy?.() === true,
                canSetFlags: !chief && this.rosterFlagsAvailable(), canHide: !chief,
                canArchive: !chief,
              };
            },
            write: async (id, revision, change) => {
              const { repo, conversations } = this.getWorkspace();
              switch (change.op) {
                case 'workFolder': return conversations.workFolder(id, revision, change.folder);
                case 'permissionCeiling': return (await this.setBotCeiling(id, revision, change.ceiling)).bot;
                case 'rosterFlags': {
                  const { op: _op, ...flags } = change;
                  this.methods['bots.roster.flags']({ target: { kind: 'bot', id }, expectedRevision: revision, flags });
                  return repo.get(id);
                }
                case 'archive': return conversations.archive(id, revision);
              }
            },
            picked: async (id, revision, purpose, folder) => {
              if (purpose === 'work') return this.getWorkspace().conversations.workFolder(id, revision, folder);
              await this.makePrivate({ botId: id, expectedRevision: revision, folder, operationId: randomUUID() });
              return this.getWorkspace().repo.get(id);
            },
          },
          avatarLibrary: installAvatarLibrary({ home: this.options.home }),
        });
        const authorized = () => {
          if (!connected()) return false;
          try {
            const current = this.getWorkspace().repo.workspaceIdentity();
            return current.workspaceId === identity.workspaceId && current.ownerRunnerId === identity.ownerRunnerId && current.epoch === identity.epoch;
          } catch {
            return false;
          }
        };
        if ('chiefGrants' in input.data) {
          if (!connection || !this.teamsAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Open Chief grants from the local desktop.');
          const { teamId, chiefId } = input.data.chiefGrants;
          const subject = () => {
            if (!authorized() || !this.teamsAvailable()) return undefined;
            const { repo } = this.getWorkspace();
            const team = repo.team(teamId);
            const chief = repo.get(chiefId);
            if (!team.chiefIds.includes(chiefId) || chief.privacy || chief.archivedAt) return undefined;
            const bots = team.memberIds.map(id => repo.get(id))
              .filter(bot => !bot.privacy && !bot.archivedAt).map(({ id, name }) => ({ id, name }));
            const groups = (this.groupsAvailable() ? this.groups().store.list() : [])
              .filter(group => group.teamId === teamId && !group.archivedAt).map(({ id, title }) => ({ id, title }));
            return { team: { id: team.id, title: team.title, revision: team.revision, memberIds: team.memberIds,
              chiefIds: team.chiefIds, grantByChief: { [chiefId]: team.grantByChief[chiefId] ?? {} } },
            chiefId, chiefName: chief.name, bots, groups };
          };
          return this.profilePanel.openChiefGrants(connection, authorized, { subject, save: (revision, grant) => {
            const snapshot = subject();
            if (!snapshot) throw new RpcError(ErrorCode.notAllowed, 'Reopen Chief grants from the local desktop.');
            const allowedGroups = new Set([...snapshot.groups.map(group => group.id),
              ...snapshot.team.grantByChief[chiefId]?.updateGroup?.groupIds ?? []]);
            if (grant.updateGroup?.groupIds.some(id => !allowedGroups.has(id))) {
              throw new RpcError(ErrorCode.notAllowed, 'Choose a Group on this team.');
            }
            this.teams().ownerSetGrants(teamId, revision, chiefId, grant);
          } });
        }
        if ('groupSettings' in input.data) {
          const { groupId, details = false } = input.data.groupSettings;
          if (!groupDesktop || !this.groupsAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Open Group settings from the local desktop.');
          const initial = this.groups().store.get(groupId).group;
          const read = () => this.groupPanelView(groupId, initial.teamId);
          return this.profilePanel.openGroup(groupId, details, () => authorized() && this.groupsAvailable(), groupDesktop,
            this.groupPanelPorts(groupId, read));
        }
        if ('conversationSchedules' in input.data) {
          if (!connection || !scheduler) throw new RpcError(ErrorCode.notAllowed, 'Open conversation schedules from the local Threadbear app.');
          const target = input.data.conversationSchedules;
          const available = () => authorized() && this.botSchedulesAvailable();
          if (target.kind === 'workspace') {
            if (target.editSchedule) {
              if (!available()) throw new RpcError(ErrorCode.notAllowed, 'Open Bot schedules from the local owner desktop.');
              const { botId, conversationId, threadId } = target.editSchedule;
              this.scheduledTargets().verify({ kind: 'conversation', botId, conversationId, threadId });
            }
            return this.profilePanel.openConversationSchedules(connection, available,
              conversationSchedulePanel(scheduler, target, () => available() ? { name: 'Bot schedules' } : undefined, {
                catalog: () => {
                  const bots = this.repo().list();
                  const groups = this.groupsAvailable() ? this.groups().store.list() : [];
                  return {
                    bots: bots.map(({ id, name }) => ({ id, name })),
                    rooms: groups.map(({ id, title }) => ({ id, name: title })),
                    targets: [
                      ...bots.filter(bot => !bot.archivedAt && !bot.privacy?.moving).map(({ id, name }) =>
                        ({ id, name, botTarget: { kind: 'newConversation' as const, botId: id } })),
                      ...groups.filter(group => !group.archivedAt).map(({ id, title }) =>
                        ({ id, name: title, botTarget: { kind: 'group' as const, groupId: id } })),
                    ],
                  };
                },
                label: destination => this.scheduledTargets().label(destination),
              }));
          }
          const selected = target.kind === 'conversation' ? this.conversationBotPanelSubject(target, available) : undefined;
          const groupTeam = target.kind === 'group' ? this.groups().store.get(target.groupId).group.teamId : undefined;
          const subject = () => {
            if (!available()) return undefined;
            if (target.kind === 'group') {
              if (!this.groupsAvailable()) return undefined;
              const { group } = this.groups().store.get(target.groupId);
              if (group.archivedAt || group.teamId !== groupTeam) return undefined;
              return { name: group.title };
            }
            const bot = selected?.();
            return bot ? { name: this.scheduledTargets().label(target) } : undefined;
          };
          return this.profilePanel.openConversationSchedules(connection, available, conversationSchedulePanel(scheduler, target, subject));
        }
        if ('conversationTasks' in input.data) {
          if (!connection) throw new RpcError(ErrorCode.notAllowed, 'Open conversation tasks from the local Threadbear app.');
          const target = input.data.conversationTasks;
          const service = this.tasks();
          const available = () => authorized() && this.tasksAvailable();
          const profile = (id: string) => {
            const { name, color } = this.repo().get(id);
            return { id, name, color };
          };
          if ('groupId' in target) {
            const { groupId } = target;
            const initial = this.groups().store.get(groupId).group;
            const subject = () => {
              if (!available() || !this.groupsAvailable()) return undefined;
              const { group } = this.groups().store.get(groupId);
              return !group.archivedAt && group.revision === initial.revision && group.teamId === initial.teamId
                ? { id: groupId, name: group.title, members: group.memberIds } : undefined;
            };
            return this.profilePanel.openConversationTasks(connection, available, taskConversationPanel(service, target, subject, profile));
          }
          const subject = this.conversationBotPanelSubject(target, available);
          return this.profilePanel.openConversationTasks(connection, available, taskConversationPanel(service, target, subject, profile));
        }
        if ('create' in input.data) {
          const start = input.data.start;
          const catalog = new BotCreationCatalog(this.options.runner());
          const publish = (operationId: string, fingerprint: string, draft: Parameters<BotConversations['createWithConversation']>[2]) => {
            const { repo, conversations } = this.getWorkspace();
            try {
              const result = conversations.createWithConversation(operationId, fingerprint, draft);
              return { botId: result.bot.id, threadId: result.thread.id, conversationId: result.conversation.id };
            } catch (error) {
              if (repo.creation(operationId)?.fingerprint === fingerprint) {
                throw new ProfileCreationUnconfirmed('The Runner saved this Bot creation. Retry to open the same Bot.', { cause: error });
              }
              throw error;
            }
          };
          return this.profilePanel.openCreation(() => authorized() && this.creationAvailable(), {
            catalog: () => {
              const { repo } = this.getWorkspace();
              const previous = repo.unacknowledgedCreation();
              return { ...catalog.view(), bots: repo.list().map(({ name }) => ({ name })),
                ...(start && { start }),
                ...(previous && { previousCreation: { operationId: previous.operationId, name: previous.name } }) };
            },
            notify,
            resume: operationId => {
              const previous = this.getWorkspace().repo.unacknowledgedCreation();
              if (previous?.operationId !== operationId) throw new Error('This Bot creation is no longer waiting to be opened.');
              return publish(operationId, previous.fingerprint, () => { throw new Error('The Bot creation reservation is gone.'); });
            },
            acknowledge: operationId => this.getWorkspace().repo.acknowledgeCreation(operationId),
            create: ({ operationId, generation, model, effort, ...draft }) => {
              const fingerprint = createHash('sha256').update(JSON.stringify({ generation, model, effort, draft })).digest('hex');
              return publish(operationId, fingerprint, () => ({ ...draft, kickoffLanguage: draft.kickoffLanguage ?? 'en', awaitPanelAcknowledgement: true,
                modelBinding: catalog.binding(generation, model, effort) }));
            },
          });
        }
        if ('botMemory' in input.data || 'groupMemory' in input.data) {
          if (!connection) throw new RpcError(ErrorCode.notAllowed, 'Open conversation memory from the local Threadbear app.');
          if ('botMemory' in input.data) {
            const { botId, threadId } = input.data.botMemory;
            const describe = this.conversationBotPanelSubject(input.data.botMemory, authorized);
            return this.profilePanel.openConversationMemory('/bot-memory', connection, authorized, describe,
              language => this.originalMemoryPanel(botId, language), this.reviewDeps && {
                list: () => this.reviews().pendingProposals(botId, threadId),
                decide: ({ reportId, index, operationId, decision, text }) => {
                  const service = this.reviews();
                  if (decision === 'reject') service.reject(botId, threadId, reportId, index, operationId);
                  else service.approve(botId, threadId, reportId, index, operationId, text);
                },
              });
          }
          const { groupId, memberBotId } = input.data.groupMemory;
          const initial = this.groups().store.get(groupId).group;
          const memberGeneration = memberBotId && this.repo().teamMembershipGeneration(memberBotId);
          const current = () => {
            if (!authorized() || !this.groupsAvailable()) return undefined;
            const store = this.groups().store;
            const { group } = store.get(groupId);
            if (group.archivedAt || group.revision !== initial.revision || group.teamId !== initial.teamId) return undefined;
            return { group, store };
          };
          const describe = () => {
            const selection = current();
            if (!selection) return undefined;
            if (!memberBotId) return { id: groupId, name: selection.group.title, group: true as const };
            const bot = selection.store.member(selection.group, memberBotId);
            return bot && this.repo().teamMembershipGeneration(memberBotId) === memberGeneration
              ? { id: bot.id, name: bot.name } : undefined;
          };
          return this.profilePanel.openConversationMemory('/group-memory', connection, authorized, describe,
            language => memberBotId ? this.originalMemoryPanel(memberBotId, language) : this.originalGroupMemoryPanel(initial, language));
        }
        return this.profilePanel.open(input.data.botId, authorized, openMemory, input.data.management ? folders : undefined);
      },
      close: (params: Record<string, unknown>, owner?: symbol) => {
        const close = method(closeProfilePanelInput, ({ id, acknowledgedCreation }) => {
          this.profilePanel?.close(id, acknowledgedCreation, owner);
          return {};
        });
        return close(params);
      },
      disconnect: (owner: symbol) => this.profilePanel?.closeConversationMemoryFor(owner),
      chooseFolder: (params: Record<string, unknown>, owner: symbol) => {
        if (!this.profilePanel) throw new RpcError(ErrorCode.notAllowed, 'This Bot folder dialog is closed.');
        return this.profilePanel.chooseFolder(params, owner);
      },
    };
  }

  private conversationBotPanelSubject({ botId, conversationId, threadId }: { botId: string; conversationId: string; threadId: string },
    authorized: () => boolean) {
    const privacyOperation = this.repo().get(botId).privacy?.operationId;
    return () => {
      if (!authorized() || this.options.peerOwns?.(threadId) || this.options.threadUnavailableForAttachment?.(threadId)) return undefined;
      const runner = this.options.runner();
      const state = runner.threads.get(threadId);
      const link = state?.rec.botLink;
      if (runner.stopping || runner.draining || !state || state.rt.deleted || state.rt.moving ||
          state.rec.archivedAt || state.rec.copied || state.rec.moved || state.rec.botWorker ||
          link?.botId !== botId || link?.conversationId !== conversationId || link?.groupId || link?.taskId) return undefined;
      const repo = this.repo();
      if (!repo.matchesConversation(botId, conversationId, threadId)) return undefined;
      const bot = repo.get(botId);
      return !bot.archivedAt && !bot.privacy?.moving && bot.privacy?.operationId === privacyOperation &&
        state.rec.privateBotId === (bot.privacy ? botId : undefined)
        ? { id: botId, name: bot.name } : undefined;
    };
  }

  private groupPanelView(groupId: string, teamId: string): GroupPanelSnapshot | undefined {
    const groups = this.groups();
    const detail = groups.read(groupId);
    const { group } = detail;
    if (group.archivedAt || group.teamId !== teamId) return undefined;
    const repo = this.repo();
    const team = groups.store.teams().find(candidate => candidate.id === teamId);
    if (!team) return undefined;
    const bots = repo.list()
      .filter(bot => team.memberIds.includes(bot.id) && !bot.archivedAt && !bot.privacy)
      .map(({ id, name, color, avatar }) => ({ id, name, color, avatar }));
    return {
      room: { id: group.id, revision: group.revision, name: group.title, named: group.title !== memberGroupName(bots, group.memberIds),
        notice: group.notice ?? '', members: group.memberIds, admin: group.adminId, mode: group.mode, workFolder: group.workFolder ?? null,
        pinned: group.pinned === true, hidden: group.hidden === true, ceiling: group.ceiling, autoMemory: group.autoMemory === true },
      roster: { bots, byId: Object.fromEntries(bots.map(bot => [bot.id, bot])) },
      adminOptional: this.optionalGroupAdminAvailable(), canSetFlags: this.rosterFlagsAvailable(),
      detail: {
        todos: detail.todos.map(({ id, text, done }) => ({ id, text, done })),
        activity: detail.round?.slots.map(({ id, status }) => ({ memberId: id, state: status })) ?? [],
        tasks: detail.tasks.map(({ id, title, status }) => ({ id, title, status })),
      },
    };
  }

  private groupPanelPorts(groupId: string, read: GroupPanelPorts['read']): GroupPanelPorts {
    const update = async (expectedRevision: number, changes: Record<string, unknown>) => {
      const result = await this.methods['bots.groups.update']({ groupId, expectedRevision, optionalAdmin: true, changes }) as
        Awaited<ReturnType<BotGroups['update']>>;
      if (result.stopped.failed.length || !result.tasksStopped) throw new Error('The Group settings were saved. Some previous work could not stop.');
    };
    return {
      read,
      write: async (expectedRevision, delta) => {
        const snapshot = read();
        if (!snapshot || snapshot.room.revision !== expectedRevision) throw new Error('The Group changed.');
        const { room, roster } = snapshot;
        if ('pinned' in delta || 'hidden' in delta) {
          this.methods['bots.roster.flags']({ target: { kind: 'group', id: groupId }, expectedRevision, flags: delta });
        } else if ('name' in delta) {
          await update(expectedRevision, { title: delta.name || memberGroupName(roster.bots, room.members) });
        } else if ('add' in delta || 'remove' in delta) {
          const memberIds = 'add' in delta ? [...new Set([...room.members, ...delta.add])] : room.members.filter(id => !delta.remove.includes(id));
          await update(expectedRevision, { memberIds, ...(!room.named && { title: memberGroupName(roster.bots, memberIds) }) });
        } else if ('admin' in delta) {
          await update(expectedRevision, { adminId: delta.admin });
        } else {
          await update(expectedRevision, delta);
        }
      },
      pick: (expectedRevision, workFolder) => update(expectedRevision, { workFolder }),
      archive: async expectedRevision => {
        await this.methods['bots.groups.archive']({ groupId, expectedRevision, optionalAdmin: true });
      },
    };
  }

  private originalMemoryPanel(id: string, language: MemoryPanelLanguage): MemoryPanel {
    const { repo } = this.getWorkspace();
    const bot = repo.get(id);
    const own = { kind: 'bot', id } as const;
    const teamId = repo.teamIdForBot(id);
    const team = bot.privacy ? undefined : { kind: 'team' as const, id: teamId };
    const membershipGeneration = team && repo.teamMembershipGeneration(id);
    const reviewDeps = this.reviewDeps;
    const open = (access: 'read' | 'write') => {
      const current = this.getWorkspace();
      const row = current.repo.get(id);
      if (current.repo !== repo || this.reviewDeps !== reviewDeps || row.archivedAt || row.revision !== bot.revision ||
        (team && (current.repo.teamIdForBot(id) !== team.id || current.repo.teamMembershipGeneration(id) !== membershipGeneration))) {
        throw new Error('The Bot changed. Reopen its memory.');
      }
      const actor = { kind: 'owner' as const };
      return {
        own: current.conversations.scopedMemory.open(own, actor, access),
        ...(team && { team: current.conversations.scopedMemory.open(team, actor, access) }),
      };
    };
    return new MemoryPanel({ name: bot.name, language, open, now: () => this.options.runner().isoNow(),
      moves: team ? this.memoryMoves(team.id) : undefined,
      redact: text => reviewDeps?.redact(text) ?? text, canSummarize: reviewDeps !== undefined,
      summaryAuthority: { workspace: repo.workspaceIdentity(), scopeIds: { own: own.id, team: team?.id },
        membershipGeneration, keeperIdentity: `${bot.id}:${bot.revision}` },
      ask: (system, prompt, authorize) => this.reviews().memoryPanelReply(id, system, prompt, authorize),
    });
  }

  private originalGroupMemoryPanel(group: import('./group-store.ts').Group, language: MemoryPanelLanguage): MemoryPanel {
    const { repo } = this.getWorkspace();
    const store = this.groups().store;
    const keeper = store.keeper(group);
    const membershipGeneration = keeper && repo.teamMembershipGeneration(keeper.id);
    const reviewDeps = this.reviewDeps;
    const target = { kind: 'group', id: group.id } as const;
    const open = (access: 'read' | 'write') => {
      const current = this.getWorkspace();
      const latest = store.get(group.id).group;
      if (current.repo !== repo || latest.archivedAt || latest.revision !== group.revision || latest.teamId !== group.teamId ||
          this.reviewDeps !== reviewDeps || (keeper && (store.member(latest, keeper.id)?.revision !== keeper.revision ||
          repo.teamMembershipGeneration(keeper.id) !== membershipGeneration))) {
        throw new Error('The Group changed. Reopen its memory.');
      }
      return { group: current.conversations.scopedMemory.open(target, { kind: 'owner' }, access) };
    };
    return new MemoryPanel({ name: group.title, language, group: true, open, now: () => this.options.runner().isoNow(),
      moves: this.memoryMoves(group.teamId),
      redact: text => reviewDeps?.redact(text) ?? text, canSummarize: keeper !== undefined && reviewDeps !== undefined,
      summaryAuthority: { workspace: repo.workspaceIdentity(), scopeIds: { group: group.id }, membershipGeneration,
        keeperIdentity: keeper ? `${keeper.id}:${keeper.revision}` : 'none' },
      ask: (system, prompt, authorize) => {
        if (!keeper) throw new Error('No active Bot can answer for this Group.');
        return this.reviews().memoryPanelReply(keeper.id, system, prompt, authorize);
      },
    });
  }

  private memoryMovesAvailable(): boolean {
    return this.unavailable() === undefined && this.options.canChangePrivacy?.() === true &&
      supervisorGuardsBotData(this.options.home, BOT_MEMORY_MOVE_FORMAT);
  }

  private memoryMoves(teamId: string) {
    const { repo, conversations: { scopedMemory } } = this.getWorkspace();
    return {
      places: (): MemoryMovePlace[] => {
        if (!this.memoryMovesAvailable()) return [];
        const teamName = teamId === repo.workspaceId() ? 'Team memory' : repo.team(teamId).title;
        const places = [
          { ref: { kind: 'team' as const, id: teamId }, name: teamName },
          ...repo.list().filter(bot => !bot.archivedAt && !bot.privacy && repo.teamIdForBot(bot.id) === teamId)
            .map(bot => ({ ref: { kind: 'bot' as const, id: bot.id }, name: bot.name })),
          ...(this.groupsAvailable() ? this.groups().store.list() : []).filter(group => !group.archivedAt && group.teamId === teamId)
            .map(group => ({ ref: { kind: 'group' as const, id: group.id }, name: group.title })),
        ];
        return places.map(place => ({ ...place, revision: scopedMemory.open(place.ref, { kind: 'owner' }, 'read').revision() }));
      },
      apply: (input: Parameters<typeof scopedMemory.move>[0], time: string) => scopedMemory.move(input, time),
    };
  }

  recoverMemoryMoves(onError: (error: unknown) => void): void {
    try {
      if (this.memoryMovesAvailable()) this.getWorkspace().conversations.scopedMemory.recoverMoves(onError);
    } catch (error) { onError(error); }
  }

  requestsAvailable(): boolean {
    return this.unavailable() === undefined && supervisorGuardsBotData(this.options.home, BOT_REQUEST_FORMAT);
  }

  private requestAbandonmentAvailable(): boolean {
    const { home, canChangePrivacy } = this.options;
    return this.requestsAvailable() && canChangePrivacy?.() === true && supervisorGuardsBotData(home, BOT_ABANDON_FORMAT);
  }

  rememberFromTurn(threadId: string, turnId: string, input: RememberInput, kept = false) {
    const { actor, conversations, runner, source, groupAdmin } = this.memoryTurn(threadId, turnId, kept);
    const scope = this.memoryScope(actor, input.scope ?? (actor.groupId ? 'group' : 'own'));
    const repo = this.repo();
    // The owner appoints the Team Chief or the admin of the current Group.
    // Reading Team memory does not grant other members a write.
    if (!actor.private && scope.kind === 'team') {
      const team = scope.id === repo.workspaceId() ? undefined : repo.team(scope.id);
      if (groupAdmin || (team?.chiefEnabled && team.chiefIds[0] === actor.id)) actor.grants = [{ kind: 'team', id: scope.id, write: true }];
    }
    const memory = conversations.scopedMemory.open(scope, actor, 'write', input.scope !== undefined);
    const topic = input.topic && cleanTopic(input.topic);
    if (input.topic !== undefined && !topic) throw new RpcError(ErrorCode.badParams, 'Choose a valid memory topic.');
    const addTopic = scope.kind === 'team' ? input.always ? undefined : (topic ?? TEAM_SHARED) : topic;
    const change = input.replace === undefined
      ? { op: 'add' as const, text: input.text, until: input.until, topic: addTopic }
      : { op: 'remember-replace' as const, text: input.text, match: input.replace, topic,
        topicsOnly: scope.kind === 'team' && !input.always };
    protectBotData(this.options.home);
    return memory.change(change, `bot:${threadId}:${input.operationId}`, memory.revision(), runner.isoNow(), {
      actor: actor.id, sourceThreadId: threadId, sourceTurnId: turnId, sourceSeq: source.seq, pin: input.pin,
    }, () => {
      if (scope.kind !== 'team') runner.notify({ method: 'bots.memory.updated', params: { target: { kind: scope.kind, id: scope.id }, at: Date.parse(runner.isoNow()) } });
    });
  }

  recallFromTurn(threadId: string, turnId: string, input: RecallInput): string {
    const { actor, conversations } = this.memoryTurn(threadId, turnId, false);
    const names = input.scope ? [input.scope] : ['own', ...(actor.groupId ? ['group'] : []), ...(!actor.private && actor.teamId ? ['team'] : [])];
    const snapshots = names.map(name => {
      const scope = this.memoryScope(actor, name);
      const memory = conversations.scopedMemory.open(scope, actor, 'read', input.scope !== undefined);
      const files = memory.files();
      const display = scope.kind === 'bot' ? (scope.id === actor.id ? memoryRecallSource('own') : memoryRecallSource('bot', this.repo().get(scope.id).name))
        : memoryRecallSource(scope.kind === 'group' ? 'group' : 'team');
      return {
        ...display, mainLimit: MEMORY_LIMITS[scope.kind],
        main: files.find(file => file.file === MAIN)?.content ?? '',
        topics: files.flatMap(file => file.file === MAIN ? [] : [{ topic: file.file.slice(0, -3), content: file.content }]),
      };
    });
    return memoryRecall(snapshots, input);
  }

  forgetFromTurn(threadId: string, turnId: string, input: ForgetInput): string {
    const { actor, conversations, runner, source } = this.memoryTurn(threadId, turnId, false);
    const scope = this.memoryScope(actor, input.scope ?? (actor.groupId ? 'group' : 'own'));
    const memory = conversations.scopedMemory.open(scope, actor, 'write', input.scope !== undefined);
    const now = runner.isoNow();
    const topic = input.topic && cleanTopic(input.topic);
    if (input.topic !== undefined && !topic) throw new RpcError(ErrorCode.badParams, 'Choose a valid memory topic.');
    const entries = memory.panelEntries(now.slice(0, 10)).entries.filter(note => input.topic === undefined || note.topic === topic);
    const query = input.entry.toLowerCase();
    const exact = entries.filter(note => note.id === input.entry || note.text.toLowerCase() === query);
    const matches = exact.length ? exact : entries.filter(note => note.text.toLowerCase().includes(query));
    if (matches.length !== 1) throw new RpcError(ErrorCode.badParams, 'Choose one matching note using bot_recall.');
    protectBotData(this.options.home);
    memory.change({ op: 'remove', entryId: matches[0].id }, `bot-forget:${threadId}:${input.operationId}`, memory.revision(), now, {
      actor: actor.id, sourceThreadId: threadId, sourceTurnId: turnId, sourceSeq: source.seq, pin: false,
    });
    return 'Removed the note. It remains in the change history.';
  }

  private memoryScope(actor: BotMemoryActor, name: string): { kind: 'bot' | 'group' | 'team'; id: string } {
    const key = name.toLowerCase();
    if (key === 'own') return { kind: 'bot', id: actor.id };
    if (key === 'group' && actor.groupId) return { kind: 'group', id: actor.groupId };
    if (key === 'team' && !actor.private && actor.teamId) return { kind: 'team', id: actor.teamId };
    if (!actor.private && key !== 'group' && key !== 'team') {
      const repo = this.repo();
      const matches = repo.list().filter(bot => !bot.archivedAt && !bot.privacy && repo.teamIdForBot(bot.id) === actor.teamId && bot.name.toLowerCase() === key);
      if (matches.length === 1) return { kind: 'bot', id: matches[0].id };
    }
    throw new RpcError(ErrorCode.notAllowed, 'This Bot cannot use that memory scope.');
  }

  private memoryTurn(threadId: string, turnId: string, kept: boolean) {
    const { repo, conversations } = this.getWorkspace();
    const runner = this.options.runner();
    const state = runner.threads.get(threadId);
    const current = kept
      ? !state && this.options.peerOwns?.(threadId)
      : state && !state.rt.deleted && state.rt.turn?.turnId === turnId;
    if (!current) throw new RpcError(ErrorCode.moved, 'The Bot no longer has that active turn.');
    const rec = kept ? runner.store.load(threadId) : state?.rec;
    const link = rec?.botLink;
    if (!rec || rec.copied || rec.archivedAt || rec.botWorker || !link || link.taskId) throw new RpcError(ErrorCode.notAllowed, 'A linked Bot or Group conversation is required.');
    const source = activeBotInput(kept ? runner.store.peerLog(threadId) : runner.store.log(threadId), turnId);
    const bot = repo.get(link.botId);
    if (bot.archivedAt || bot.privacy?.moving || rec.privateBotId !== (bot.privacy ? bot.id : undefined)) {
      throw new RpcError(ErrorCode.notAllowed, 'This Bot cannot save notes now.');
    }
    let groupAdmin = false;
    if (link.groupId) {
      const { group, round, frozen } = this.groups().threads.check(rec);
      groupAdmin = group.adminId === bot.id && group.teamId === repo.teamIdForBot(bot.id);
      if (frozen || round?.status !== 'running' || !round.slots.some(slot =>
        slot.status === 'speaking' && slot.threadId === threadId && slot.turnId === turnId)) {
        throw new RpcError(ErrorCode.notAllowed, 'Only a speaking member can save Group notes.');
      }
    } else if (!repo.matchesConversation(bot.id, link.conversationId, threadId)) {
      throw new RpcError(ErrorCode.notAllowed, 'This Thread does not belong to this Bot.');
    }
    const actor: BotMemoryActor = {
      kind: 'bot', id: bot.id, private: Boolean(bot.privacy), groupId: link.groupId, teamId: repo.teamIdForBot(bot.id), grants: [],
    };
    return { actor, conversations, runner, source, groupAdmin };
  }

  requests(): BotRequests {
    if (!this.requestsAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Bot requests need an updated Runner supervisor.');
    const { home, runner, owns } = this.options;
    return this.requestService ??= new BotRequests({
      root: join(home, 'bots'), runner: runner(), repo: this.getWorkspace().repo, owns, peerOwns: this.options.peerOwns,
      task: id => this.tasksAvailable() ? this.tasks().get(id) : undefined,
      childTasks: id => this.tasksAvailable() ? this.tasks().children(id) : [],
      onCancel: row => {
        this.reconcileTasks(row.targetThreadId);
        this.reconcileTasks(row.sourceThreadId);
      },
      protect: () => {
        // Only the primary changes the journal. A peer can still own an
        // execution Thread while this primary settles its saved result.
        if (!owns()) throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
        protectBotData(home, BOT_REQUEST_FORMAT);
      },
      protectAbandonment: () => {
        if (!this.requestAbandonmentAvailable()) throw new RpcError(ErrorCode.busy, 'Wait for the updated Runner supervisor to finish handing over.');
        protectBotData(home, BOT_ABANDON_FORMAT);
      },
      warn: () => runner().notice('error', 'A Bot request could not be reconciled.'),
    });
  }

  permissionCeiling(rec: ThreadRecord): PermissionMode | undefined {
    if (!rec.botLink || rec.copied) return undefined;
    if (this.blocksWorkspaceThread(rec)) throw new RpcError(ErrorCode.busy, 'The Bot workspace is frozen for a move.');
    const limit = this.repo().get(rec.botLink.botId).permissionCeiling;
    if (rec.botLink.groupId) return lowerMode(limit ?? 'full', this.groups().threads.check(rec).group.ceiling);
    if (rec.botLink.taskId && this.tasksAvailable()) {
      const task = this.tasks().check(rec);
      if (task.group) {
        if (!this.groupsAvailable() || !this.groups().taskActive(task)) return 'plan';
        return lowerMode(limit ?? 'full', this.groups().store.get(task.group.groupId).group.ceiling);
      }
    }
    return limit;
  }

  blocksWorkspaceThread(rec: ThreadRecord): boolean {
    return Boolean(rec.botLink && !rec.copied && !rec.botWorker && this.workspaceIsMoving());
  }

  initialModelPending(rec: ThreadRecord): boolean {
    return Boolean(rec.botCreation && !rec.copied && this.repo().initialModelPending(rec.id));
  }

  recoverInitialModels(onError: (error: unknown) => void): void {
    try {
      if (this.creationAvailable()) this.getWorkspace().conversations.recoverInitialModels(onError);
    } catch (error) {
      onError(error);
    }
  }

  workspaceIsMoving(): boolean {
    return this.transferBlocked() !== false;
  }

  workspaceMovesAvailable(): boolean {
    const { home, owns, canChangePrivacy } = this.options;
    return owns() && !!canChangePrivacy?.() && supervisorGuardsBotData(home, BOT_TRANSFER_FORMAT)
      && this.transferBlocked() !== 'corrupt';
  }

  workspaceMoveStore(): BotWorkspaceTransfer {
    if (this.transferBlocked() === 'corrupt') throw new RpcError(ErrorCode.notAllowed, 'The Bot workspace transfer record could not be read.');
    if (!this.workspaceMovesAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Bot workspace moves need the primary Runner and its updated supervisor.');
    return this.transfer();
  }

  workspaceMoveIdentity(moveId: string, target: string) {
    const current = this.workspaceMoveStore().progress();
    if ((current?.state === 'preparing' || current?.state === 'frozen') &&
        current.moveId === moveId && current.target === target) return current.identity;
    const { repo } = this.getWorkspace();
    const bots = repo.list();
    if (bots.length === 0) throw new RpcError(ErrorCode.badParams, 'This Runner has no Bot workspace to move.');
    if (bots.some(bot => bot.privacy)) throw new RpcError(ErrorCode.notAllowed, 'Private Bots need their original work folders on this Runner.');
    return repo.workspaceIdentity();
  }

  workspaceIdleForMove(): boolean {
    if (this.repo().hasReservedCreations()) return false;
    if (this.noteErasures().pending() || this.privacyChange.size || (this.tasksAvailable() && this.tasks().activeCount())) return false;
    if (this.groupsAvailable()) {
      const { store } = this.groups();
      if (store.list().some(group => ['running', 'finalizing'].includes(store.get(group.id).round?.status ?? ''))) return false;
    }
    if (this.requestsAvailable()) {
      const requests = this.requests();
      for (const { rec } of this.options.runner().threads.values()) {
        if (rec.botLink && !rec.botWorker && !rec.copied && requests.pendingFrom(rec.id)) return false;
      }
    }
    if (hasChiefCreationData(this.options.home)) {
      if (!this.chiefCreationAvailable()) return false;
      // Keep receipts under their original owner. Fill any missing results in
      // the source transcript before the move freezes and packs the Threads.
      this.teams().recoverCreationResults();
    }
    return true;
  }

  workspaceAdopted(): void {
    const reviewDeps = this.reviewDeps;
    this.stopReviews();
    this.repository = this.workspace = undefined;
    this.privateData = undefined;
    this.requestService = this.taskService = this.groupService = this.teamService = undefined;
    this.scheduleTargets = this.deviceWorkspace = undefined;
    this.reconcileRequests();
    this.reconcileTasks();
    this.reconcileGroups();
    if (reviewDeps) this.startReviews(reviewDeps);
  }

  private async setBotCeiling(botId: string, revision: number, ceiling: PermissionMode) {
    if (!this.teamsAvailable() || !this.options.canChangePrivacy?.()) throw new RpcError(ErrorCode.notAllowed, 'Bot permission limits need the updated Runner supervisor to finish handing over.');
    const runner = this.options.runner();
    const { repo } = this.getWorkspace();
    const threads = (id: string) => [...runner.threads.values()]
      .filter(st => st.rec.botLink?.botId === id && !st.rec.copied && !st.rt.deleted)
      .map(st => st.rec.id);
    this.permissionChanges ??= new PermissionChanges({
      read: id => {
        const current = repo.get(id);
        return { revision: current.revision, ceiling: current.permissionCeiling ?? 'full' };
      },
      threads,
      apply: async (threadId, wanted) => {
        const mode = wanted();
        if (mode !== undefined) this.narrowBotThread(threadId, mode);
      },
      snapshot: id => {
        const st = runner.threads.get(id);
        if (!st) return undefined;
        const { permissionMode, modeBeforePlan } = st.rec;
        return () => {
          if (st.rt.deleted) return;
          runner.update({ threadId: id, permissionMode });
          st.rec.modeBeforePlan = modeBeforePlan;
          runner.store.save(st.rec);
        };
      },
      commit: (id, expected, mode) => {
        for (const thread of threads(id)) this.narrowBotThread(thread, mode);
        this.protectTeamData();
        repo.setPermissionCeiling(id, expected, mode);
      },
      warn: () => runner.notice('warning', 'The Runner could not restore a Bot conversation’s previous permission.'),
    });
    await this.permissionChanges.set(botId, revision, ceiling);
    return { bot: repo.get(botId) };
  }

  private narrowBotThread(threadId: string, cap: PermissionMode): void {
    const runner = this.options.runner();
    const st = runner.threads.get(threadId);
    if (!st || st.rt.deleted) return;
    if (raises(st.rec.permissionMode, cap)) {
      runner.update({ threadId, permissionMode: cap });
      try { runner.interrupt(threadId, { byMike: true }); }
      finally { st.rt.session?.kill(); }
    }
    if (st.rec.modeBeforePlan !== undefined) st.rec.modeBeforePlan = lowerMode(st.rec.modeBeforePlan, cap);
    runner.store.save(st.rec);
  }

  teamsAvailable(): boolean {
    return this.unavailable() === undefined && supervisorGuardsBotData(this.options.home, BOT_TEAM_FORMAT);
  }

  chiefCreationAvailable(): boolean {
    return this.teamsAvailable() && this.options.canChangePrivacy?.() === true &&
      supervisorGuardsBotData(this.options.home, BOT_CHIEF_CREATION_FORMAT);
  }

  admitChiefCreation(rec: ThreadRecord) {
    return this.chiefCreationAvailable() ? this.teams().admitCreation(rec) : undefined;
  }

  private protectTeamData(): void {
    if (!this.teamsAvailable() || !this.options.canChangePrivacy?.()) {
      throw new RpcError(ErrorCode.busy, 'Team changes need the updated Runner supervisor to finish handing over.');
    }
    protectBotData(this.options.home, BOT_TEAM_FORMAT);
    this.reconcileGroups();
  }

  teams(): BotTeams {
    if (!this.teamsAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Bot teams need an updated Runner supervisor.');
    const runner = this.options.runner();
    return this.teamService ??= new BotTeams({
      repo: this.getWorkspace().repo, runner, protect: () => this.protectTeamData(),
      protectChiefCreation: () => {
        if (!this.chiefCreationAvailable()) throw new RpcError(ErrorCode.busy, 'Chief creation needs the updated primary Runner.');
        protectBotData(this.options.home, BOT_CHIEF_CREATION_FORMAT);
      },
      protectProfileGrants: () => protectBotData(this.options.home, BOT_CHIEF_PROFILE_FORMAT),
      chiefGroups: () => this.groups(),
      groupsForCatalog: () => this.groupsAvailable() ? this.groups().store.list() : [],
      redact: text => this.reviewDeps?.redact(text) ?? 'Team management request',
      tasks: async id => {
        const tasks = this.tasks();
        const result = await tasks.cancel(id, tasks.get(id).revision);
        if (!result.saved) throw new Error('The task stopped but the Runner could not save that stop.');
      },
    });
  }

  private workerConversation(threadId: string) {
    if (!supervisorGuardsBotData(this.options.home, BOT_TRANSFER_FORMAT) || !this.options.canChangePrivacy?.()) {
      throw new RpcError(ErrorCode.busy, 'Wait for the Bot Runner to update and finish the handover.');
    }
    const { repo, conversations } = this.getWorkspace();
    const runner = this.options.runner();
    const state = runner.threads.get(threadId);
    const link = state?.rec.botLink;
    if (!link || link.groupId || link.taskId || state.rec.botWorker || state.rec.copied || state.rec.archivedAt ||
        runner.privateBotOf(threadId) || !repo.matchesConversation(link.botId, link.conversationId, threadId)) {
      throw new RpcError(ErrorCode.notAllowed, 'Run a worker from the Bot’s regular conversation.');
    }
    const bot = repo.get(link.botId);
    if (bot.privacy) throw new RpcError(ErrorCode.notAllowed, 'The Bot worker conversation must be public.');
    return { bot, repo, conversations, runner };
  }

  workerReadSource(threadId: string) {
    return this.workerConversation(threadId).repo.workspaceIdentity();
  }

  workerRequestSource(threadId: string) {
    const { bot, repo, conversations, runner } = this.workerConversation(threadId);
    const ceiling = lowerMode(runner.authoritySaved(threadId).mode, bot.permissionCeiling ?? 'full');
    if (bot.archivedAt || ceiling === 'plan') throw new RpcError(ErrorCode.notAllowed, 'This Bot cannot start work on another Runner.');
    return { ...repo.workspaceIdentity(), botId: bot.id, profileRevision: bot.revision, threadId, ceiling,
      title: bot.name, instructions: conversations.botContext(bot),
    };
  }

  devicesAvailable(): boolean {
    return this.unavailable() === undefined && supervisorGuardsBotData(this.options.home, BOT_DEVICE_FORMAT);
  }

  devices(): DeviceBotWorkspace {
    if (!this.devicesAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Bot access from connected devices needs an updated Runner.');
    return this.deviceWorkspace ??= new DeviceBotWorkspace(this.repo(),
      () => this.options.owns() && this.options.canChangePrivacy?.() === true,
      () => protectBotData(this.options.home, BOT_DEVICE_FORMAT),
      (visible, scrub) => this.deviceDetails(visible, scrub),
    );
  }

  private canEraseNotes(): boolean {
    return !!this.options.eraseNoteFromMirror && this.unavailable() === undefined &&
      this.options.canChangePrivacy?.() === true && supervisorGuardsBotData(this.options.home, BOT_ERASE_FORMAT);
  }

  private noteErasures(): BotNoteErasureQueue {
    return this.noteErasureQueue ??= new BotNoteErasureQueue({
      home: this.options.home,
      identity: () => this.getWorkspace().repo.workspaceIdentity(),
      canWrite: () => this.canEraseNotes(),
      eraseLocal: (intent, beforeWrite) => this.getWorkspace().conversations.scopedMemory.erase(
        intent.scope, { kind: 'owner' }, intent, beforeWrite,
      ),
      eraseLocalReviews: ({ scope }) => {
        if (scope.kind !== 'bot') return;
        const { repo, conversations } = this.getWorkspace();
        const memory = conversations.scopedMemory.open(scope, { kind: 'owner' }, 'read');
        new ReviewCheckpoints(join(this.options.home, 'bots', 'reviews'))
          .eraseMemoryCopies(scope.id, repo.conversations(scope.id), memory.history());
      },
      eraseLocalBackups: ({ scope, entryId, operationId }) => {
        const { repo, conversations } = this.getWorkspace();
        const memory = conversations.scopedMemory.open(scope, { kind: 'owner' }, 'read');
        const receipt = memory.history().find(row => row.op === 'erase' && row.entryId === entryId && row.transaction?.operationId === operationId);
        if (!receipt) throw new Error('The Bot note erasure receipt is missing.');
        scrubManagedMemoryBackups(this.options.home, repo.workspaceIdentity(), { scope, entryId }, receipt);
      },
      eraseMirror: async input => {
        const erase = this.options.eraseNoteFromMirror;
        if (!erase) throw new Error('Bot note erasure needs sync.');
        return erase(input);
      },
    });
  }

  beginNoteErasure(intent: NoteErasureIntent): { revision: string } {
    return this.noteErasures().begin(intent);
  }

  private noteErasureStatus(scope: NoteErasureIntent['scope']) {
    const { repo, conversations } = this.getWorkspace();
    conversations.scopedMemory.open(scope, { kind: 'owner' }, 'read');
    const { workspaceId, epoch } = repo.workspaceIdentity();
    return { workspaceId, epoch, available: this.canEraseNotes() && this.options.readyForNoteErasure?.() === true,
      pending: this.noteErasures().progress({ workspaceId, epoch }, scope) };
  }

  private eraseConfirmedNote(input: ConfirmedNoteErasure): { revision: string } {
    if (!this.options.readyForNoteErasure?.()) throw new RpcError(ErrorCode.notAllowed, 'Bot note erasure needs an updated backend.');
    const identity = this.getWorkspace().repo.workspaceIdentity();
    if (identity.workspaceId !== input.workspaceId || identity.epoch !== input.epoch) {
      throw new RpcError(ErrorCode.notAllowed, 'Bot workspace ownership changed. Reload the notes before erasing.');
    }
    return this.beginNoteErasure({ ...input, time: this.options.runner().isoNow() });
  }

  async resumeNoteErasures(): Promise<void> {
    await this.noteErasures().resume();
  }

  managedMemoryRestoreAvailable(): boolean {
    return this.canEraseNotes() && !this.noteErasures().pending();
  }

  private restoreWorkspace() {
    if (!this.managedMemoryRestoreAvailable()) {
      throw new RpcError(ErrorCode.busy, 'An owning Runner with no pending erasures is required to restore a Bot note.');
    }
    return this.getWorkspace();
  }

  listMemoryBackups() {
    this.restoreWorkspace();
    return { backups: listManagedMemoryBackups(this.options.home) };
  }

  async createMemoryBackup(input: BackupMemoryCreateInput, verified: BackupPreflight<ReturnType<BotRuntime['listMemoryBackups']>>) {
    const { repo, conversations } = this.restoreWorkspace();
    const identity = repo.workspaceIdentity();
    const memory = conversations.scopedMemory.open(input.scope, { kind: 'owner' }, 'write');
    if (savedManagedMemoryBackup(this.options.home, identity, input)) return this.listMemoryBackups();
    const capture = captureManagedMemoryBackup(identity, input, memory);
    return verified(capture.files, identity, () => {
      const current = this.restoreWorkspace();
      const owner = current.repo.workspaceIdentity();
      if (current.repo !== repo || owner.workspaceId !== identity.workspaceId || owner.epoch !== identity.epoch || owner.ownerRunnerId !== identity.ownerRunnerId) {
        throw new RpcError(ErrorCode.busy, 'The Bot workspace owner changed while checking the backup.');
      }
      const live = current.conversations.scopedMemory.open(input.scope, { kind: 'owner' }, 'write');
      if (live.revision() !== input.expectedRevision) throw new RpcError(ErrorCode.busy, 'These notes changed. Reload the current notes before backing them up.');
      protectBotData(this.options.home, BOT_ERASE_FORMAT);
      saveManagedMemoryBackup(this.options.home, capture);
      return this.listMemoryBackups();
    });
  }

  private checkedMemoryBackup<T>(input: BackupMemoryPreviewInput & { checksum?: string }, verified: BackupPreflight<T>,
    use: (memory: PersonalMemory, files: readonly PackEntry[], checksum: string) => T): Promise<T> {
    const { repo } = this.restoreWorkspace();
    const identity = repo.workspaceIdentity();
    const { files, checksum } = openManagedMemoryBackup(this.options.home, input);
    return verified(files, identity, () => {
      const current = this.restoreWorkspace();
      if (current.repo !== repo || current.repo.workspaceIdentity().epoch !== identity.epoch) {
        throw new RpcError(ErrorCode.busy, 'The Bot workspace owner changed while checking the backup.');
      }
      const memory = current.conversations.scopedMemory.open(input.scope, { kind: 'owner' }, 'write');
      return use(memory, files, checksum);
    });
  }

  previewMemoryBackup(input: BackupMemoryPreviewInput, verified: BackupPreflight<BackupPreview>) {
    return this.checkedMemoryBackup(input, verified, (memory, files, checksum) => ({
      checksum, revision: memory.revision(), notes: memory.previewBackupNotes(scopedBackupNotes(files, input.scope, checksum)),
    }));
  }

  recoverMemoryFromBackup(input: BackupMemoryRestoreInput, verified: BackupPreflight<{ revision: string }>) {
    return this.checkedMemoryBackup(input, verified, (memory, files) =>
      memory.restoreBackupNote(selectBackupMemoryNote(files, input), input.operationId, input.expectedRevision,
        this.options.runner().isoNow(), () => protectBotData(this.options.home, BOT_ERASE_FORMAT)));
  }

  private deviceDetails(visible: ReadonlySet<string>, scrub: (value: string) => string) {
    const { conversations, repo } = this.getWorkspace();
    const today = this.options.runner().isoNow().slice(0, 10);
    const groups = this.groupsAvailable() ? this.groups().store.list().filter(group =>
      !group.archivedAt && group.memberIds.every(id => visible.has(id))
    ) : [];
    const scopes = [
      ...[...visible].map(id => ({ kind: 'bot' as const, id })),
      ...groups.map(group => ({ kind: 'group' as const, id: group.id })),
    ];
    const notes = scopes.map(ref => {
      const memory = conversations.scopedMemory.open(ref, { kind: 'owner' }, 'read');
      return { scope: ref.kind, scopeId: ref.id, revision: memory.revision(), rows: memory.list(today).map(row => ({
        id: row.id, text: scrub(row.text), pinned: row.pinned,
      })) };
    });
    const tasks = this.tasksAvailable() ? [...visible].flatMap(id => this.tasks().list(id).rows.filter(task =>
      !task.privateBotId && (!task.group || groups.some(group => group.id === task.group?.groupId))
    ).map(task => ({
      botId: id, id: task.id, threadId: task.threadId, title: scrub(task.title), status: task.state.status, revision: task.revision,
    }))) : [];
    const requests = this.requestsAvailable() ? [...visible].flatMap(id => repo.conversations(id).flatMap(link => {
      if (!this.options.runner().threads.has(link.threadId)) return [];
      return this.requests().ownerList(link.threadId).filter(row => !row.sourcePrivateBotId && !row.targetPrivateBotId && visible.has(row.targetBotId))
        .map(row => ({ id: row.id, threadId: row.sourceThreadId, targetThreadId: row.targetThreadId, status: row.state.status }));
    })) : [];
    return {
      notes, tasks, requests,
      groups: groups.map(group => {
        const details = this.groups().read(group.id);
        return { id: group.id, title: scrub(group.title), queued: details.queued,
          status: details.frozen ? 'stopped' : details.round?.status ?? 'idle',
          events: details.events.filter(row => typeof row.text === 'string').slice(-20)
            .map(row => ({ id: row.id, text: scrub(String(row.text)) })),
        };
      }),
    };
  }

  async applyDeviceAction(raw: unknown, scrub: (text: string) => string) {
    const parsed = deviceAction.safeParse(raw);
    if (!parsed.success) throw new RpcError(ErrorCode.badParams, 'Invalid Bot action.');
    const { workspaceId, epoch, operationId, action } = parsed.data;
    this.devices().requireIdentity(workspaceId, epoch);
    const { repo, conversations } = this.getWorkspace();
    const publicBot = (id: string) => {
      const bot = repo.get(id);
      return !bot.privacy && !bot.archivedAt;
    };
    const publicGroup = (id: string) => {
      const { group } = this.groups().store.get(id);
      return !group.archivedAt && group.memberIds.every(publicBot);
    };
    const unavailable = () => new RpcError(ErrorCode.notAllowed, 'This Bot work is unavailable on the connected device.');
    if (action.kind === 'conversation.start') {
      if (!publicBot(action.botId)) throw unavailable();
      const conversation = conversations.create(action.botId, operationId);
      return { outcome: 'created' as const, threadId: conversation.threadId };
    }
    if (action.kind === 'group.post') {
      if (!publicGroup(action.groupId)) throw unavailable();
      const post = this.groups().post(action.groupId, operationId, action.text);
      return { outcome: 'saved', eventId: post.eventId };
    }
    if (action.kind === 'task.stop') {
      const task = this.tasks().get(action.taskId);
      if (task.privateBotId || !publicBot(task.botId) || task.group && !publicGroup(task.group.groupId)) throw unavailable();
      if ('outcome' in task.state && task.state.status === 'stopped') return { outcome: 'saved' };
      const result = await this.tasks().cancel(task.id, action.expectedRevision);
      if (!result.saved) throw new Error('The task stopped but the Runner could not save that stop.');
      return { outcome: 'saved' };
    }
    if (!(action.scope.kind === 'group' ? publicGroup(action.scope.id) : publicBot(action.scope.id))) throw unavailable();
    const memory = conversations.scopedMemory.open(action.scope, { kind: 'owner' }, 'write');
    const changes = action.kind === 'note.add' ? { op: 'add' as const, text: action.text }
      : action.kind === 'note.edit' ? { op: 'edit' as const, entryId: action.entryId, text: action.text }
      : { op: 'remove' as const, entryId: action.entryId };
    // Let the existing journal recognize a retried operation before deciding a conflict.
    try {
      const result = memory.change(changes, operationId, action.expectedRevision, this.options.runner().isoNow());
      return { outcome: 'saved', revision: result.revision };
    } catch (error) {
      // A late paired-device edit must not put the erased note back in a
      // command result as a conflict draft.
      if (error && typeof error === 'object' && 'code' in error && error.code === 'memory/erased') throw error;
      const revision = memory.revision();
      if (revision === action.expectedRevision) throw error;
      const rows = memory.list(this.options.runner().isoNow().slice(0, 10)).map(note => ({ id: note.id, text: scrub(note.text), pinned: note.pinned }));
      return { outcome: 'conflict', revision, rows, draft: 'text' in action ? scrub(action.text) : undefined };
    }
  }

  botSchedulesAvailable(): boolean {
    return this.unavailable() === undefined && supervisorGuardsBotData(this.options.home, BOT_SCHEDULE_FORMAT);
  }

  botScheduleScope(threadId: string): BotScheduleScope {
    const runtime = this.options.runner();
    const state = runtime.threads.get(threadId);
    const link = state?.rec.botLink;
    if (!link || link.groupId || link.taskId) throw new RpcError(ErrorCode.notAllowed, 'Use the regular Bot conversation to schedule this work.');
    const target = { kind: 'conversation' as const, botId: link.botId, conversationId: link.conversationId, threadId };
    this.scheduledTargets().verify(target);
    return { target, ceiling: runtime.authoritySaved(threadId).mode };
  }

  scheduledTargets(): BotScheduleTargets {
    if (!this.botSchedulesAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Bot schedules need an updated Runner supervisor.');
    const { repo, conversations } = this.getWorkspace();
    return this.scheduleTargets ??= new BotScheduleTargets({
      repo, conversations, groups: () => this.groups(), runner: this.options.runner(),
    });
  }

  elapsedSchedulesAvailable(): boolean {
    return this.botSchedulesAvailable() && supervisorGuardsBotData(this.options.home, BOT_ELAPSED_SCHEDULE_FORMAT);
  }

  protectScheduleData(elapsed = false): void {
    if (!this.botSchedulesAvailable() || !this.options.canChangePrivacy?.()) {
      throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
    }
    protectBotData(this.options.home, elapsed ? BOT_ELAPSED_SCHEDULE_FORMAT : BOT_SCHEDULE_FORMAT);
  }

  groupsAvailable(): boolean {
    return this.unavailable() === undefined && supervisorGuardsBotData(this.options.home, BOT_GROUP_FORMAT);
  }

  private optionalGroupAdminAvailable(): boolean {
    return this.groupsAvailable() && supervisorGuardsBotData(this.options.home, BOT_OPTIONAL_GROUP_ADMIN_FORMAT);
  }

  groups(): BotGroups {
    if (!this.groupsAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Bot Groups need an updated Runner supervisor.');
    if (this.groupService) return this.groupService;
    const { home, runner, owns } = this.options;
    const store = new GroupStore(join(home, 'bots'), this.repo(), (keptDelegation, requiresOptionalAdmin) => {
      if (!owns() || (!keptDelegation && !this.options.canChangePrivacy?.())) {
        throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
      }
      protectBotData(home, requiresOptionalAdmin ? BOT_OPTIONAL_GROUP_ADMIN_FORMAT : BOT_GROUP_FORMAT);
    });
    return this.groupService = new BotGroups({
      runner: runner(), store, owns,
      otherActive: () => this.tasksAvailable() ? this.tasks().activeCount() : 0,
      narrow: (id, cap) => this.narrowBotThread(id, cap),
      tasks: (id, round) => this.tasksAvailable() ? this.tasks().groupTasks(id, round) : [],
      stopTasks: (id, threads) => this.tasks().stopGroup(id, threads),
      reviewRound: book => {
        this.reviewGroupRound(store, book).catch(() =>
          runner().notice('warning', 'The Group could not save its automatic memory review.'));
      },
    });
  }

  private async reviewGroupRound(store: GroupStore, book: GroupBook): Promise<void> {
    const deps = this.reviewDeps;
    const { group } = book;
    if (!deps || !this.options.canChangePrivacy?.()) return;
    const keeper = store.keeper(group);
    if (!keeper || this.reviews().unavailable(keeper)) return;
    const { repo, conversations } = this.getWorkspace();
    const current = () => {
      if (this.reviewDeps !== deps || !this.groupsAvailable() || !this.options.canChangePrivacy?.()) return false;
      const latest = store.get(group.id).group;
      return this.repo() === repo && latest.autoMemory === true && !latest.archivedAt && latest.revision === group.revision &&
        store.member(latest, keeper.id)?.revision === keeper.revision;
    };
    if (!current()) return;
    const memory = conversations.scopedMemory.open({ kind: 'group', id: group.id }, { kind: 'owner' }, 'write');
    await reviewGroupMemory({
      book, keeper, memory, current, now: this.options.runner().isoNow(), redact: deps.redact,
      ask: (system, prompt) => this.reviews().memoryPanelReply(keeper.id, system, prompt, () => {
        if (!current()) throw new Error('The Group changed during its memory review.');
      }),
    });
  }

  private approveGroupNote(groupId: string, seq: number, operationId: string, text: string) {
    if (!this.options.owns() || !this.options.canChangePrivacy?.()) throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
    const { reportId, result } = this.groups().resultRecord(groupId, seq);
    const memory = this.getWorkspace().conversations.scopedMemory.open({ kind: 'group', id: groupId }, { kind: 'owner' }, 'write');
    const receipt = memory.approveReview({ op: 'add', text }, {
      reportId, index: 0, operationId, conversationId: groupId,
      threadId: result.source.threadId, first: result.source.seq, through: result.source.seq,
      acceptedText: text,
    }, this.options.runner().isoNow(), value => this.reviewDeps?.redact(value) ?? value);
    return { receipt };
  }

  groupQueue(threadId: string, ref: NonNullable<BotInputRef['group']>): 'allow' | 'wait' | 'drop' {
    return this.groupsAvailable() ? this.groups().queue(threadId, ref) : 'wait';
  }

  reconcileGroups(): void {
    if (!this.requestListener || this.groupWake || !this.groupsAvailable()) return;
    this.groupWake = true;
    setImmediate(() => {
      if (!this.groupWake) return;
      this.groupWake = false;
      if (!this.groupsAvailable() || !this.options.canChangePrivacy?.()) return;
      try { this.groups().recover(); }
      catch { this.options.runner().notice('warning', 'The Bot Group records could not be reopened.'); }
    });
  }

  tasksAvailable(): boolean {
    return this.unavailable() === undefined && supervisorGuardsBotData(this.options.home, BOT_TASK_FORMAT);
  }

  tasks(): BotTaskThreads {
    if (!this.tasksAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Background Bot tasks need an updated Runner supervisor.');
    const { home, runner, owns } = this.options;
    return this.taskService ??= new BotTaskThreads({
      runner: runner(), repo: this.getWorkspace().repo, owns,
      parent: id => this.requestsAvailable() ? this.requests().currentParent(id) : undefined,
      childRequests: id => this.requestsAvailable() && this.requests().pendingFrom(id),
      cancelChildRequests: id => { if (this.requestsAvailable()) this.requests().cancelFrom(id); },
      parentCancelled: id => this.requestsAvailable() && this.requests().cancelled(id),
      groupOrigin: rec => this.groupsAvailable() ? this.groups().taskOrigin(rec) : undefined,
      groupMember: (groupId, botId) => {
        if (!this.groupsAvailable()) return false;
        const { store } = this.groups();
        const { group } = store.get(groupId);
        return !group.archivedAt && Boolean(store.member(group, botId));
      },
      groupActive: task => this.groupsAvailable() ? this.groups().taskActive(task) : undefined,
      groupReply: task => {
        if (!this.groupsAvailable() || !this.groups().taskReply(task)) return false;
        this.reconcileGroups();
        return true;
      },
      journal: new TaskJournal(join(home, 'bots'), atomicWriteFileSync, () => {
        if (!owns() || !this.options.canChangePrivacy?.()) throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
        protectBotData(home, BOT_TASK_FORMAT);
      }, () => this.groupsAvailable() ? this.groups().activeCount() : 0, id => {
        const thread = runner().threads.get(id);
        if (thread) runner().markDirty(thread);
      }),
    });
  }

  taskRosterActive(rec: ThreadRecord): boolean | undefined {
    return this.tasksAvailable() ? this.tasks().rosterActive(rec) : undefined;
  }

  taskQueue(threadId: string, ref: NonNullable<BotInputRef['task']>): 'allow' | 'wait' | 'drop' {
    return this.tasksAvailable() ? this.tasks().queue(threadId, ref) : 'wait';
  }

  reconcileTasks(threadId?: string): void {
    if (!this.tasksAvailable()) return;
    const key = threadId ?? '';
    if (this.taskWake.has(key)) return;
    this.taskWake.add(key);
    setImmediate(() => {
      if (!this.taskWake.delete(key) || !this.tasksAvailable()) return;
      try {
        this.tasks().recover(threadId);
        this.reconcileGroups();
      }
      catch { this.options.runner().notice('warning', 'The Bot task journal could not be reopened.'); }
    });
  }

  requestQueue(threadId: string, ref: NonNullable<BotInputRef['request']>): 'allow' | 'wait' | 'drop' {
    return this.requestsAvailable() ? this.requests().queue(threadId, ref) : 'wait';
  }

  startRequests(): void {
    if (this.requestListener) return;
    const runner = this.options.runner();
    this.requestListener = runner.onNotification(note => {
      if (note.method === 'thread.updated') {
        if (note.params.thread.botLink?.taskId) this.reconcileTasks(note.params.thread.id);
        if (note.params.thread.botLink?.groupId) this.reconcileGroups();
        return;
      }
      if (note.method !== 'thread.event') return;
      const { threadId, event } = note.params;
      const link = runner.threads.get(threadId)?.rec.botLink;
      if (!link) {
        if (event.type === 'turn.completed' && this.options.peerOwns?.(threadId)) this.reconcileRequests(threadId);
        return;
      }
      if (link.groupId && (event.type === 'turn.completed' || event.type === 'approval.resolved')) this.reconcileGroups();
      if (event.type === 'turn.completed' || (event.type === 'user.message' && (event.botInput?.request || event.botInput?.task))) this.reconcileRequests(threadId);
      if (event.type === 'turn.completed' || (event.type === 'user.message' && event.botInput?.task)) this.reconcileTasks(threadId);
    });
    this.reconcileRequests();
    this.reconcileTasks();
    this.reconcileGroups();
  }

  reconcileRequests(threadId?: string): void {
    if (!this.requestsAvailable()) return;
    const key = threadId ?? '';
    if (this.requestWake.has(key)) return;
    this.requestWake.add(key);
    setImmediate(() => {
      if (!this.requestWake.delete(key) || !this.requestsAvailable()) return;
      try { this.requests().recover(threadId); }
      catch { this.options.runner().notice('error', 'The Bot request journal could not be reopened.'); }
    });
  }

  stopRequests(): void {
    this.requestListener?.();
    this.requestListener = undefined;
    this.requestWake.clear();
    this.taskWake.clear();
    this.groupWake = false;
  }

  startReviews(deps: ReviewDeps): void {
    if (this.reviewQueue) return;
    this.reviewDeps = deps;
    const runner = this.options.runner();
    const queue = new ReviewQueue(deps.clock, async id => {
      if (!this.unavailable()) await this.reviews().review(id);
    }, deps.onError);
    this.reviewQueue = queue;
    this.stopListening = runner.onNotification(note => {
      if (note.method === 'thread.updated') {
        const { id, status, botLink } = note.params.thread;
        if (botLink && !botLink.taskId && !botLink.groupId && !this.unavailable()) queue.status(id, status === 'idle');
      } else if (note.method === 'thread.deleted') {
        queue.status(note.params.threadId, false);
      }
    });
    if (!this.unavailable()) {
      for (const { rec } of runner.threads.values()) {
        if (rec.botLink && !rec.botLink.taskId && !rec.botLink.groupId && !rec.copied && rec.status === 'idle') {
          queue.status(rec.id, true);
        }
      }
    }
  }

  stopReviews(): void {
    this.stopListening?.();
    this.reviewQueue?.stop();
    this.reviewQueue = undefined;
    this.reviewDeps = undefined;
    this.reviewService = undefined;
    this.stopListening = undefined;
  }

  private reviews(): BotReviews {
    const { repo } = this.getWorkspace();
    const deps = this.reviewDeps;
    if (!deps) throw new RpcError(ErrorCode.notAllowed, 'Bot memory review is unavailable.');
    return this.reviewService ??= new BotReviews({
      ...deps, root: join(this.options.home, 'bots'), repo, runner: this.options.runner(),
      enabled: () => this.reviewDeps === deps && this.unavailable() === undefined,
      protectTidy: () => this.protectNewFormat(),
    });
  }

  private unavailable(): string | undefined {
    const { guarded, owns } = this.options;
    if (!owns()) return 'Bot controls are available on the owning Runner.';
    if (!guarded()) return 'Bots need the updated Runner supervisor to be running.';
    const blocked = this.transferBlocked();
    if (blocked === 'corrupt') return 'The Bot workspace transfer record could not be read.';
    if (blocked) return 'The Bot workspace is frozen for a move.';
    return undefined;
  }

  private transferBlocked(): boolean | 'corrupt' {
    try {
      return this.transfer().blocked();
    } catch {
      return 'corrupt';
    }
  }

  private transfer(): BotWorkspaceTransfer {
    const { home, owner, owns } = this.options;
    return this.transferService ??= new BotWorkspaceTransfer(home, owner(), format => {
      if (!owns() || !this.options.canChangePrivacy?.()) throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
      protectBotData(home, format ?? BOT_TRANSFER_FORMAT);
    });
  }

  private getWorkspace() {
    const reason = this.unavailable();
    if (reason) throw new RpcError(ErrorCode.notAllowed, reason);
    if (!this.workspace) {
      const { home, runner } = this.options;
      const root = join(home, 'bots');
      const repo = this.repo();
      this.workspace = {
        repo,
        conversations: new BotConversations(runner(), repo, root, text => this.reviewDeps?.redact(text) ?? text, {
          canModify: () => this.unavailable() === undefined,
          protectRoster: () => {
            if (this.unavailable() !== undefined) throw new RpcError(ErrorCode.notAllowed, 'This Runner cannot change the Bot roster now.');
            protectBotData(home, BOT_ERASE_FORMAT);
          },
          protectCreation: () => {
            if (!this.creationAvailable()) throw new RpcError(ErrorCode.busy, 'Wait for the updated Bot supervisor and the previous Runner to finish handing over.');
            protectBotData(home, BOT_CREATION_FORMAT);
          },
          mayAttach: id => this.options.canChangePrivacy?.() === true && !this.options.peerOwns?.(id) && !this.options.threadUnavailableForAttachment?.(id),
          protectErasure: () => {
            if (!this.canEraseNotes()) throw new RpcError(ErrorCode.notAllowed, 'This Runner cannot erase Bot notes now.');
            protectBotData(home, BOT_ERASE_FORMAT);
          },
          protectMove: () => {
            if (!this.memoryMovesAvailable()) throw new RpcError(ErrorCode.notAllowed, 'This Runner cannot move memory notes now.');
            protectBotData(home, BOT_MEMORY_MOVE_FORMAT);
          },
          group: id => {
            if (!this.groupsAvailable()) return undefined;
            const { group } = this.groups().store.get(id);
            return { name: group.title, memberIds: group.memberIds, archived: Boolean(group.archivedAt) };
          },
          groups: () => this.groupsAvailable() ? this.groups().store.list().map(group => ({
            id: group.id, name: group.title, memberIds: group.memberIds, archived: Boolean(group.archivedAt),
          })) : [],
        }),
      };
    }
    return this.workspace;
  }

  creationAvailable(): boolean {
    return this.unavailable() === undefined && this.options.canChangePrivacy?.() === true &&
      supervisorGuardsBotData(this.options.home, BOT_CREATION_FORMAT);
  }

  allowsKickoff(rec: ThreadRecord): boolean {
    const { botLink, botCreation } = rec;
    if (!botLink || !botCreation || !this.creationAvailable()) return false;
    const { repo } = this.getWorkspace();
    if (repo.workspaceId() !== botCreation.workspaceId) return false;
    const receipt = repo.creation(botCreation.operationId);
    return Boolean(receipt && !('bot' in receipt) && receipt.threadId === rec.id && receipt.botId === botLink.botId &&
      receipt.conversationId === botLink.conversationId && repo.list().some(bot => bot.id === botLink.botId && !bot.archivedAt) &&
      repo.matchesConversation(botLink.botId, botLink.conversationId, rec.id));
  }

  recoverCreations(onError: (error: unknown) => void): void {
    try {
      if (this.creationAvailable()) this.getWorkspace().conversations.recoverCreations(onError);
    } catch (error) {
      onError(error);
    }
  }

  recoverChiefCreationResults(onError: (error: unknown) => void): void {
    try {
      if (this.chiefCreationAvailable() && hasChiefCreationData(this.options.home)) this.teams().recoverCreationResults();
    } catch (error) {
      onError(error);
    }
  }

  private repo(): BotRepository {
    const { home, owner } = this.options;
    return this.repository ??= new BotRepository(join(home, 'bots'), owner(), () => {
      const blocked = this.transferBlocked();
      if (blocked === 'corrupt') throw new RpcError(ErrorCode.busy, 'The Bot workspace transfer record could not be read.');
      if (blocked) throw new RpcError(ErrorCode.busy, 'The Bot workspace is frozen for a move.');
      protectBotData(home);
    });
  }

  private protectNewFormat(): void {
    if (!this.options.canChangePrivacy?.()) throw new RpcError(ErrorCode.busy, 'Wait for the old Runner to finish handing over.');
    const protect = this.options.protectPrivacy ?? (() => protectBotData(this.options.home, PRIVATE_BOT_FORMAT));
    protect();
    this.privateData = true;
  }

  private async makePrivate(input: { botId: string; expectedRevision: number; folder: string; operationId: string }) {
    this.getWorkspace();
    const resume = await this.options.withdrawDeviceProfile?.(input.botId);
    try { return await this.applyPrivate(input); }
    finally { resume?.(); }
  }

  private applyPrivate({ botId, expectedRevision, folder, operationId }: { botId: string; expectedRevision: number; folder: string; operationId: string }) {
    const { repo } = this.getWorkspace();
    const runner = this.options.runner();
    const canonical = realpathSync.native(folder);
    const moving = new Set(repo.conversations(botId).map(link => link.threadId));
    const all = [...runner.threads.values()];
    for (let size = -1; size !== moving.size;) {
      size = moving.size;
      for (const { rec } of all) if (rec.startedBy?.threadId && moving.has(rec.startedBy.threadId)) moving.add(rec.id);
    }
    const changed = repo.setPrivate(botId, expectedRevision, canonical, operationId, [...moving], () => {
      if (this.options.archiveExporting?.()) throw new Error('Turn off Agent Archive before making a Bot private. It reads the CLI’s own transcripts.');
      if (this.groupsAvailable() && this.groups().store.list().some(group => !group.archivedAt && group.memberIds.includes(botId))) {
        throw new Error('Remove the Bot from its Groups before making it private.');
      }

      if (!this.options.canChangePrivacy?.()) throw new RpcError(ErrorCode.busy, 'Wait for the old Runner to finish handing over before making a Bot private.');
      if (!statSync(canonical).isDirectory()) throw new Error('Choose an existing work folder for this Bot');
      const otherFolders = repo.list().flatMap(bot => bot.id !== botId && bot.privacy ? bot.privacy.folder : []);
      if (moving.size && !this.options.withdrawShared) throw new Error('This Runner cannot yet withdraw previously shared conversations.');
      const affected = all.filter(({ rec }) => moving.has(rec.id));
      if ((this.tasksAvailable() && this.tasks().hasActive(botId)) ||
          affected.some(({ rec, rt }) => rt.session || rt.turn || rt.tasks.length || rec.queue.length)) {
        throw new Error('Stop the Bot’s conversations and background work before making it private.');
      }
      const threadFolders = all.filter(({ rec }) => !moving.has(rec.id)).map(({ rec }) => rec.cwd);
      if ([runner.cfg.defaults.cwd, ...threadFolders, ...otherFolders].some(path => foldersOverlap(canonical, path))) {
        throw new Error('Choose a dedicated Bot folder outside the Runner default and any existing work folders');
      }
      this.protectNewFormat();
    });
    if (!changed.privacy?.moving) return changed;
    const active = this.privacyChange.get(botId);
    if (active) return active;
    const completion = this.finishPrivacy(botId, changed.privacy).finally(() => this.privacyChange.delete(botId));
    this.privacyChange.set(botId, completion);
    return completion;
  }

  private async finishPrivacy(botId: string, privacy: { folder: string; operationId: string; moving?: string[] }) {
    const { runner: running, withdrawShared, owns } = this.options;
    if (!withdrawShared || !privacy.moving || !owns() || !this.options.canChangePrivacy?.()) throw new Error('This Runner cannot finish moving the Bot’s conversations now.');
    const runner = running();
    for (const threadId of privacy.moving) {
      const st = runner.threads.get(threadId);
      if (!st || st.rt.deleted) continue;
      if (st.rt.session || st.rt.turn || st.rt.tasks.length || st.rec.queue.length) throw new Error('A Bot conversation is still running.');
      st.rec.privateBotId = botId;
      delete st.rec.share;
      runner.update({ threadId, cwd: privacy.folder, settingBotPrivacy: true });
      runner.store.save(st.rec);
      runner.markDirty(st);
    }
    await withdrawShared(privacy.moving);
    if (!owns()) throw new Error('This Runner handed over before the private conversion finished.');
    return this.repo().confirmPrivate(botId, privacy.operationId);
  }

  pendingPrivateThread(threadId: string): string | undefined {
    this.privateData ??= hasPrivateBotData(this.options.home);
    return this.privateData ? this.repo().movingPrivateBot(threadId) : undefined;
  }

  hasPrivateBots(): boolean {
    this.privateData ??= hasPrivateBotData(this.options.home);
    return this.privateData && this.repo().list().some(bot => bot.privacy !== undefined);
  }

  folderRefusal(cwd: string, privateBotId?: string): string | undefined {
    if (!privateBotId && !this.repository && !hasPrivateBotData(this.options.home)) return undefined;
    const entries = this.repo().list();
    if (privateBotId !== undefined) {
      if (this.options.archiveExporting?.()) return 'Private Bot conversations cannot run while Agent Archive is reading CLI transcripts.';
      const privacy = entries.find(bot => bot.id === privateBotId)?.privacy;
      if (privacy?.moving) return 'Finish moving this Bot to its private folder first.';
      const root = privacy?.folder;
      if (!root || cwd !== root || realpathSync.native(cwd) !== root) return 'This private Bot uses its dedicated work folder.';
      return undefined;
    }
    if (entries.some(bot => bot.privacy && foldersOverlap(cwd, bot.privacy.folder))) return 'This folder overlaps a private Bot’s work folder.';
    return undefined;
  }

  context(rec: ThreadRecord): string {
    if (rec.copied) throw new RpcError(ErrorCode.notAllowed, 'A copy of a Bot conversation stays read-only.');
    if (rec.botLink?.groupId) {
      const groups = this.groups();
      const { group } = groups.threads.check(rec);
      const { conversations, repo } = this.getWorkspace();
      const bot = repo.get(rec.botLink.botId);
      const memory = conversations.scopedMemory.open({ kind: 'group', id: group.id }, {
        kind: 'bot', id: bot.id, private: false, groupId: group.id, teamId: group.teamId, grants: [],
      }, 'read');
      const notes = memory.list(this.options.runner().isoNow().slice(0, 10)).filter(note => !note.topic);
      const names = group.memberIds.flatMap(id => {
        const member = groups.store.member(group, id);
        return member ? [`${member.name}: ${id}`] : [];
      });
      return [conversations.botContext(bot), `Group: ${group.title}`,
        `Group members:
${names.join('\n')}`,
        'Use call_group_members with the member IDs needed for each piece of work. Use a distinct operation ID for additional work. If this turn is the summary, use the recorded results and reply.',
        'Use say if the Group needs a short update while you are still working.',
        notes.length ? `Notes approved for this Group:
${notes.map(note => `- ${note.text}`).join('\n')}` : '',
      ].filter(Boolean).join('\n\n');
    }
    const task = rec.botLink?.taskId ? this.tasks().active(rec) : undefined;
    return this.getWorkspace().conversations.context(rec, task);
  }
}

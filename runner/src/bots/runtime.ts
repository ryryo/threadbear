import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { z } from 'zod';
import type { Clock } from '../clock.ts';
import { ErrorCode, RpcError, type PermissionMode } from '../protocol.ts';
import { lowerMode, raises } from '../access.ts';
import { PermissionChanges } from './permission-changes.ts';
import type { Runner } from '../runner.ts';
import type { ThreadRecord } from '../store.ts';
import { BotConversations } from './conversations.ts';
import { boundedPairedGroupReply, pairedGroupMembers, type PairedGroupCursor, type PairedGroupLocator } from './paired-group-page.ts';
import { BotCreationCatalog } from './create-catalog.ts';
import type { BotExecutionSelection } from './execution-dispatch.ts';
import { BOT_ABANDON_FORMAT, BOT_CANCELLED_RESULT_FORMAT, BOT_CREATION_FORMAT, BOT_DEVICE_FORMAT, BOT_ERASE_FORMAT, BOT_EXACT_SCHEDULE_FORMAT, BOT_EXECUTION_SETTINGS_FORMAT, BOT_GROUP_DELEGATION_FORMAT, BOT_GROUP_FORMAT, BOT_GROUP_READING_FORMAT, BOT_GROUP_STEP_FORMAT, BOT_MEMORY_MOVE_FORMAT, BOT_REQUEST_FORMAT, BOT_REVIEW_FORMAT, BOT_SCHEDULE_FORMAT, BOT_TASK_FORMAT, BOT_TEAM_FORMAT, BOT_TEAM_LAYER_FORMAT, BOT_TRANSFER_FORMAT, hasPrivateBotData, PRIVATE_BOT_FORMAT, protectBotData, supervisorGuardsBotData } from './format.ts';
import { ReviewQueue } from './memory-review.ts';
import { foldersOverlap } from './privacy-folders.ts';
import { BotRepository, botOperationId, initialModelTarget, type Bot, type BotWorkspaceIdentity, type InitialModelTarget } from './repository.ts';
import { rosterMark } from './roster-mark.mjs';
import { modelRow } from '../runner/models.ts';
import { BotReviews, type BotReviewOptions } from './reviews.ts';
import { ReviewCheckpoints } from './review-checkpoints.ts';
import { botMethods, botRequestMethods, method } from './rpc.ts';
import { closeProfilePanelInput, openProfilePanelInput, ProfileCreationUnconfirmed, ProfilePanelServer, type ProfileCreationNotice, type ProfileMemoryRequest } from './profile-panel.ts';
import { bindProfileExecutionSettings } from './profile-panel/execution-settings.ts';
import { MemoryPanel, type MemoryPanelLanguage, type MemoryPanelMoves } from './memory-panel.ts';
import { install as installAvatarLibrary } from './ported/avatar-library.js';
import { BotRequests } from './request-service.ts';
import { atomicWriteFileSync } from '../fsutil.ts';
import { BotTeams } from './teams.ts';
import { teamMethods } from './team-rpc.ts';
import { TaskJournal } from './task-journal.ts';
import { BotTaskThreads } from './task-threads.ts';
import { UnsafeGroupTaskFolder } from './task-service.ts';
import { botTaskMethods, visibleTask } from './task-rpc.ts';
import type { BotInputRef } from '../protocol.ts';
import { groupFolderCommand, GroupStore } from './group-store.ts';
import type { GroupHistoryWriteFence } from './group-history-write-fence.ts';
import type { StableScrub } from '../scrub.ts';
import type { GroupSettingsSnapshot } from './profile-panel/group-settings-port/group-settings.mjs';
import { BotGroups } from './groups.ts';
import { groupMethods } from './group-rpc.ts';
import { DeviceBotWorkspace, type BotNoteErasure, type BotNoteErasureReply } from './device-workspace.ts';
import { BotNoteErasureQueue, noteErasureInput, noteErasureStatusInput, type ConfirmedNoteErasure, type NoteErasureIntent } from './memory-erasure-queue.ts';
import { assertMemoryErasureIsIndependent, BotMemoryMoves } from './memory-moves.ts';
import type { MemoryHistoryScope } from './memory-move-history.ts';
import { memoryMovePlaces, type MemoryMoveTargets } from './memory-move-targets.ts';
import { deviceAction } from './device-actions.ts';
import type { BotScheduleScope } from './schedule-rpc.ts';
import { BotScheduleTargets } from './schedule-target.ts';
import type { Scheduler } from '../schedules.ts';
import { bindSchedulePanel, type SchedulePanelTarget } from './profile-panel/schedule-panel.ts';
import type { MemoryWriteInput, RecallInput, RememberInput } from './memory-tool.ts';
import { MemoryWriteIndex } from './memory-write-index.ts';
import type { MemoryWriteChange } from './ported/memory-write.js';
import { BOT_GROUP_FOLDER_FORMAT, BOT_GROUP_KEEPER_CHANGE_FORMAT, BOT_GROUP_OPTIONAL_ADMIN_FORMAT, BOT_GROUP_REVIEW_FORMAT, BOT_MEMORY_WRITE_FORMAT } from './format.ts';
import { bindTaskView, taskPanelTarget } from './profile-panel/task-view.ts';
import { bindTaskApprovals } from './profile-panel/task-approvals.ts';
import { TaskApprovalSelections } from './profile-panel/task-approval-selection.ts';
import { MAIN, MEMORY_LIMITS } from './ported/memory-entries.js';
import { memoryRecall } from './ported/memory-recall.js';
import type { MemoryActor } from './memory-policy.ts';
import { activeBotInput } from './turn-proof.ts';

import { BotWorkspaceTransfer } from './workspace-transfer.ts';
import { captureManagedMemoryBackup, listManagedMemoryBackups, openManagedMemoryBackup, saveManagedMemoryBackup, savedManagedMemoryBackup, scopedBackupNotes, scrubManagedMemoryBackups, selectBackupMemoryNote, type BackupMemoryCreateInput, type BackupMemoryPreviewInput, type BackupMemoryRestoreInput } from './managed-memory-restore.ts';
import type { PersonalMemory } from './ported/personal-memory.js';
import type { PackEntry } from '../move-pack.ts';

export const BOT_EXPERIMENT = 'nativeBots';

type BackupPreflight<T> = (files: readonly PackEntry[], identity: BotWorkspaceIdentity, apply: () => T) => Promise<T>;
type BackupPreview = { checksum: string; revision: string; notes: { id: string; text: string }[] };

type Options = {
  home: string;
  runner: () => Runner;
  owner: () => string;
  enabled: () => boolean;
  guarded: () => boolean;
  owns: () => boolean;
  canChangePrivacy?: () => boolean;
  protectPrivacy?: () => void;
  withdrawShared?: (threadIds: readonly string[]) => Promise<void>;
  withdrawDeviceProfile?: (botId: string) => Promise<() => void>;
  groupHistoryWrites?: GroupHistoryWriteFence;
  eraseNoteFromMirror?: (input: BotNoteErasure) => Promise<BotNoteErasureReply>;
  readyForNoteErasure?: () => boolean;
  archiveExporting?: () => boolean;
  peerOwns?: (threadId: string) => boolean;
  threadUnavailableForAttachment?: (threadId: string) => boolean;
};
type ReviewGroup = NonNullable<BotReviewOptions['group']>;
type ReviewDeps = Pick<BotReviewOptions, 'redact' | 'askers' | 'privateFolder'> & {
  clock: Clock;
  onError: (id: string) => void;
  groupApply?: ReviewGroup['apply'];
};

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
  private inputAcceptedListener?: () => void;
  private readonly requestWake = new Set<string>();
  private reviewQueue?: ReviewQueue;
  private reviewDeps?: ReviewDeps;
  private readonly groupReviewWatermarks = new Map<string, string>();
  private readonly groupWriteRetries = new Map<string, number>();
  private stopListening?: () => void;
  private initialModelCatalog?: BotCreationCatalog;

  readonly methods = Object.assign(botMethods(() => this.getWorkspace(), () => this.reviews(), p => this.makePrivate(p), () => this.protectNewFormat(), () => this.requestsAvailable()), botRequestMethods(() => this.requests()), botTaskMethods(() => this.tasks()),
    teamMethods(() => ({
      repo: this.getWorkspace().repo, teams: this.teams(), now: () => this.options.runner().isoNow(),
      protect: () => this.protectTeamData(), setCeiling: (bot, rev, cap) => this.setBotCeiling(bot, rev, cap),
    })), groupMethods(() => this.groups(), (groupId, seq, operationId, text) => this.approveGroupNote(groupId, seq, operationId, text),
    () => this.groupsAvailable() && Boolean(this.options.canChangePrivacy?.()) && supervisorGuardsBotData(this.options.home, BOT_GROUP_OPTIONAL_ADMIN_FORMAT)), {
    'bots.status': (_params: Record<string, unknown>) => this.status(),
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

  private schedulePanelScheduler?: Scheduler;

  status() {
    const reason = this.unavailable();
    const tasks = this.tasksAvailable();
    return { enabled: this.options.enabled() && this.options.owns(), available: reason === undefined,
      requests: this.requestsAvailable(), requestAbandonment: this.requestAbandonmentAvailable(), tasks, taskView: tasks, taskApprovals: tasks, teams: this.teamsAvailable(),
      groups: this.groupsAvailable(), schedules: this.botSchedulesAvailable(), profilePanel: reason === undefined,
      schedulePanel: this.schedulePanelScheduler?.canOpenLocalSchedulePanel() === true,
      groupMemoryPanel: reason === undefined && this.groupsAvailable(),
      groupSettingsPanel: reason === undefined && this.groupSettingsAvailable(),
      groupFolderNative: reason === undefined && this.groupFolderAvailable(),
      conversationNavigation: reason === undefined,
      conversationNavigationConfirmation: reason === undefined,
      createPanel: this.creationAvailable(), reason };
  }

  profilePanelControl(scheduler?: Scheduler) {
    if (scheduler) this.schedulePanelScheduler = scheduler;
    const taskView = (target: z.infer<typeof taskPanelTarget>, runner: Runner) =>
      bindTaskView({ target, runner, repo: this.repo(), tasks: this.tasks(),
        groups: () => this.groups(), peerOwns: this.options.peerOwns });
    const sameWorkspace = (identity: BotWorkspaceIdentity) => {
      try {
        const current = this.getWorkspace().repo.workspaceIdentity();
        return current.workspaceId === identity.workspaceId &&
          current.ownerRunnerId === identity.ownerRunnerId && current.epoch === identity.epoch;
      } catch {
        return false;
      }
    };
    const approvals = new TaskApprovalSelections((target, connected) => {
      const runner = this.options.runner();
      const identity = this.getWorkspace().repo.workspaceIdentity();
      const view = taskView(target, runner);
      return {
        ...bindTaskApprovals({ view, runner }),
        current: () => {
          if (!connected() || !this.tasksAvailable() || runner.draining || runner.stopping || !sameWorkspace(identity)) return false;
          try { return view.view() !== undefined; }
          catch { return false; }
        },
      };
    });
    const groupFolderTarget = { groupId: z.uuid(), editor: z.hash('sha256') };
    const groupFolderInput = z.discriminatedUnion('action', [
      z.strictObject({ action: z.literal('read'), ...groupFolderTarget }),
      groupFolderCommand.extend({ action: z.literal('set'), ...groupFolderTarget }),
    ]);
    return {
      taskApprovals: (params: Record<string, unknown>, connected: () => boolean, owner: symbol) =>
        approvals.handle(params, connected, owner),
      revealGroup: async (params: Record<string, unknown>, connected: () => boolean) => {
        const input = z.strictObject({ groupId: z.uuid(), expectedRevision: z.int().positive(), operationId: botOperationId }).safeParse(params);
        if (!input.success) throw new RpcError(ErrorCode.badParams, 'Choose the Group to restore from search.');
        if (!connected() || !this.groupSettingsAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Group settings are unavailable.');
        const { groupId, expectedRevision, operationId } = input.data;
        const identity = this.getWorkspace().repo.workspaceIdentity();
        const result = await this.groups().updateSettings(groupId, { expectedRevision, operationId, changes: { hidden: false } }, {
          owner: identity, assertCurrent: id => {
            if (id !== groupId || !connected() || !this.groupSettingsAvailable() || !sameWorkspace(identity)) {
              throw new RpcError(ErrorCode.notAllowed, 'The Group settings selection expired.');
            }
            return true;
          },
        });
        return { status: result.status, revision: result.group.revision, hidden: result.group.hidden === true };
      },
      groupWorkFolder: (params: Record<string, unknown>, connected: () => boolean, connection: symbol) => {
        const input = groupFolderInput.safeParse(params);
        if (!input.success) throw new RpcError(ErrorCode.badParams, 'Choose a Group and a native work folder.');
        if (!connected() || !this.groupFolderAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Group work folders are unavailable.');
        const { groupId, editor } = input.data;
        if (!this.profilePanel?.groupSettingsOpen(editor, connection, groupId)) {
          throw new RpcError(ErrorCode.notAllowed, 'Open this Group’s work folder settings again.');
        }
        const { store } = this.groups();
        const { group, workFolderBinding } = store.get(groupId);
        if (group.archivedAt) throw new RpcError(ErrorCode.notAllowed, 'This Group is archived.');
        if (input.data.action === 'read') {
          return { revision: group.revision, folder: workFolderBinding?.canonicalPath ?? null };
        }
        const identity = store.workspaceIdentity();
        const { expectedRevision, operationId, folder } = input.data;
        const runner = this.options.runner();
        const assertCurrent = (id: string) => {
          if (id !== groupId || !connected() || !this.profilePanel?.groupSettingsOpen(editor, connection, groupId) ||
              !this.groupFolderAvailable() || !sameWorkspace(identity) || store.get(id).group.teamId !== group.teamId) {
            throw new RpcError(ErrorCode.notAllowed, 'The Group folder selection expired.');
          }
          return true as const;
        };
        const result = store.setWorkFolder(groupId, { expectedRevision, operationId, folder }, {
          owner: identity, assertCurrent, assertNativeFolder: id => assertCurrent(id),
          assertWritable: () => {
            if (runner.groupWorkFolderPreparing(groupId)) {
              throw new RpcError(ErrorCode.busy, 'The Group is starting an input. Try changing its folder again in a moment.');
            }
          },
          protectedRoots: () => runner.groupFolderProtectedRoots(),
        });
        if (result.status === 'saved') {
          this.reconcileGroups();
          this.reconcileTasks();
        }
        return { status: result.status, revision: result.group.revision, folder: store.get(groupId).workFolderBinding?.canonicalPath ?? null };
      },
      open: (params: Record<string, unknown>, connected: () => boolean, openMemory: (request: ProfileMemoryRequest) => void,
        notify?: (notice: ProfileCreationNotice) => void, owner?: symbol) => {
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
          memoryPanel: (id, language, targets) => this.originalMemoryPanel(id, language, targets),
          update: (id, revision, changes, current) => this.editPanelProfile(current, repo => repo.update(id, revision, changes)),
          updateAppearance: (id, revision, changes, current) => this.editPanelProfile(current, repo => repo.updateAppearance(id, revision, changes)),
          avatarLibrary: installAvatarLibrary({ home: this.options.home }),
        });
        const authorized = () => connected() && sameWorkspace(identity);
        if ('taskTarget' in input.data) {
          const view = taskView(input.data.taskTarget, this.options.runner());
          return this.profilePanel.openTaskView(view, () => authorized() && this.tasksAvailable(), owner);
        }
        if ('scheduleTarget' in input.data) {
          const scheduler = this.schedulePanelScheduler;
          if (!scheduler) throw new RpcError(ErrorCode.notAllowed, 'Scheduled Tasks are unavailable.');
          const { scheduleTarget } = input.data;
          return this.profilePanel.openSchedule(bindSchedulePanel(scheduler, scheduleTarget, () =>
            authorized() && scheduler.canOpenLocalSchedulePanel() ? this.schedulePanelTargetName(scheduleTarget) : undefined), authorized, owner);
        }
        if ('groupId' in input.data || 'groupSettings' in input.data) {
          const settings = 'groupSettings' in input.data;
          const groupId = 'groupSettings' in input.data ? input.data.groupSettings.groupId : input.data.groupId;
          const current = () => {
            if (!authorized() || !(settings ? this.groupSettingsAvailable() : this.groupsAvailable())) return undefined;
            try {
              const { group } = this.groups().store.get(groupId);
              return group.archivedAt ? undefined : group;
            } catch {
              return undefined;
            }
          };
          const panel = (language: MemoryPanelLanguage, targets: MemoryMoveTargets) => {
            const group = current();
            if (!group) throw new Error('This Group memory is unavailable.');
            const store = this.groups().store;
            const keeper = [group.adminId, ...group.memberIds].map(id => store.member(group, id)).find(bot => bot !== undefined);
            const groupUnchanged = () => current()?.revision === group.revision;
            const scope = { kind: 'group', id: groupId } as const;
            return new MemoryPanel({ name: group.title, group: true, language, keeperIdentity: keeper && `${keeper.id}:${keeper.revision}`,
              move: this.memoryMovePanel(targets, group.teamId, { group: scope }),
              now: () => this.options.runner().isoNow(), redact: text => this.reviewDeps?.redact(text) ?? text,
              open: access => {
                if (!groupUnchanged()) throw new Error('The Group changed. Reopen its memory.');
                const { conversations } = this.getWorkspace();
                return { group: conversations.scopedMemory.open(scope, { kind: 'owner' }, access) };
              },
              ask: keeper && ((system, prompt, authorize) => this.reviews().memoryPanelReply(keeper.id, system, prompt, () => {
                authorize();
                const latest = current();
                if (!latest || latest.revision !== group.revision || store.member(latest, keeper.id)?.revision !== keeper.revision) {
                  throw new Error('The Group’s Bot changed while the model read the notes.');
                }
              })),
            });
          };
          if (!settings) return this.profilePanel.openGroupMemory(groupId, authorized, () => current()?.title, panel, openMemory, owner, () => {
            if (!current() || !this.groupReviewAvailable()) return;
            const reviews = this.reviews();
            const offer = reviews.groupFirstWindowRetry(groupId);
            if (!offer) return;
            return {
              generation: createHash('sha256').update(JSON.stringify(offer)).digest('hex'),
              run: async currentLease => {
                const queue = this.reviewQueue;
                const currentVersion = this.groupReviewWatermarks.get(groupId);
                try {
                  const { saved, again } = await reviews.retryGroupFirstWindow(groupId, { ...offer, current: currentLease });
                  if (again && this.groupReviewAvailable()) {
                    this.queueGroupReview(groupId, this.groups().reviewStatus(groupId));
                    if (this.groupReviewWatermarks.has(groupId)) this.reviewQueue?.status(`group:${groupId}`, true);
                  }
                  return saved;
                } catch (error) {
                  this.retryPendingGroupWrite(groupId, reviews, queue, currentVersion);
                  throw error;
                }
              },
            };
          });
          const view = (): GroupSettingsSnapshot | undefined => {
            const group = current();
            if (!group) return undefined;
            const store = this.groups().store;
            const bots = group.memberIds.flatMap(id => {
              const member = store.member(group, id);
              return member ? [{ id, name: member.name }] : [];
            });
            const { id, revision, title, named, notice, mode, adminId, pinned, hidden } = group;
            return {
              room: { id, revision, name: title, named: named !== false, notice: notice ?? '', mode, admin: adminId,
                members: bots.map(bot => bot.id), pinned: pinned === true, hidden: hidden === true },
              roster: { bots, byId: Object.fromEntries(bots.map(bot => [bot.id, bot])), memory: true },
              adminOptional: true,
              ...(this.groupFolderAvailable() && { nativeFolder: true }),
            };
          };
          return this.profilePanel.openGroupSettings({
            view, panel,
            countMemory: () => this.getWorkspace().conversations.scopedMemory.open({ kind: 'group', id: groupId }, { kind: 'owner' }, 'read')
              .list(this.options.runner().isoNow().slice(0, 10)).length,
            save: async (command, live) => {
              const result = await this.groups().updateSettings(groupId, command, { owner: identity, assertCurrent: id => {
                if (id !== groupId || !live()) throw new Error('The Group settings lease is no longer current.');
                return true;
              } });
              const snapshot = view();
              if (!snapshot) throw new Error('The Group settings lease is no longer current.');
              return result.status === 'conflict'
                ? { status: 'rejected', message: 'The Group changed. Check the current settings.', snapshot }
                : { status: 'saved', snapshot, committedRevision: result.committedRevision,
                  ...('recoveryFailed' in result && { recoveryFailed: true as const }) };
            },
          }, () => current() !== undefined, owner);
        }
        if ('create' in input.data) {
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
        const { botId } = input.data;
        const { home, canChangePrivacy } = this.options;
        const available = () => authorized() && canChangePrivacy?.() === true && supervisorGuardsBotData(home, BOT_EXECUTION_SETTINGS_FORMAT);
        const { repo } = this.getWorkspace();
        const runner = this.options.runner();
        const settings = available() ? bindProfileExecutionSettings({
          botId, owner: identity, repo, catalog: new BotCreationCatalog(runner, true),
          available, protect: () => protectBotData(home, BOT_EXECUTION_SETTINGS_FORMAT),
          canChooseFirstModel: () => !repo.hasConversationActivity(botId) &&
            ![...runner.threads.values()].some(({ rec }) => rec.botLink?.botId === botId) &&
            !this.groups().store.list().some(group => group.memberIds.includes(botId)),
          observed: () => this.observedExecutionSettings(botId),
        }) : undefined;
        return this.profilePanel.open(botId, authorized, openMemory, settings && {
          view: settings.view,
          save: command => {
            const result = settings.save(command);
            this.resumeExecutionSettings(botId);
            return result;
          },
        });
      },
      close: (params: Record<string, unknown>, owner?: symbol) => method(closeProfilePanelInput, ({ id, acknowledgedCreation }) => {
        this.profilePanel?.close(id, acknowledgedCreation, owner);
        return {};
      })(params),
      disconnectSchedule: (owner: symbol) => {
        approvals.disconnect(owner);
        this.profilePanel?.disconnectSchedule(owner);
      },
    };
  }

  private originalMemoryPanel(id: string, language: MemoryPanelLanguage, targets?: MemoryMoveTargets): MemoryPanel {
    const { repo } = this.getWorkspace();
    const bot = repo.get(id);
    const teamId = repo.teamIdForBot(id);
    const own = { kind: 'bot', id } as const;
    const team = bot.privacy ? undefined : { kind: 'team' as const, id: teamId };
    const open = (access: 'read' | 'write') => {
      const { repo, conversations } = this.getWorkspace();
      const current = repo.get(id);
      if (current.archivedAt || current.revision !== bot.revision || repo.teamIdForBot(id) !== teamId) {
        throw new Error('The Bot changed. Reopen its memory.');
      }
      const actor = { kind: 'owner' as const };
      return {
        own: conversations.scopedMemory.open(own, actor, access),
        ...(team && { team: conversations.scopedMemory.open(team, actor, access) }),
      };
    };
    return new MemoryPanel({ name: bot.name, language, keeperIdentity: `${bot.id}:${bot.revision}`, open, now: () => this.options.runner().isoNow(),
      redact: text => this.reviewDeps?.redact(text) ?? text,
      move: this.memoryMovePanel(targets, teamId, { own, team }),
      ...(team && supervisorGuardsBotData(this.options.home, BOT_TEAM_LAYER_FORMAT) && {
        protectLayer: () => {
          if (!this.options.owns() || !this.options.canChangePrivacy?.() || this.transfer().blocked()) {
            throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
          }
          protectBotData(this.options.home, BOT_TEAM_LAYER_FORMAT);
        },
      }),
      ask: (system, prompt, authorize) => this.reviews().memoryPanelReply(id, system, prompt, authorize),
    });
  }

  private memoryMoves(): BotMemoryMoves {
    const { repo, conversations } = this.getWorkspace();
    const { home } = this.options;
    return new BotMemoryMoves(join(home, 'bots'), () => repo.workspaceIdentity(), scope => conversations.scopedMemory.openForMove(scope), () => {
      if (!this.canMoveMemory() || this.noteErasures().pending()) throw new RpcError(ErrorCode.busy, 'Finish the pending workspace or memory operation first.');
      protectBotData(home, BOT_MEMORY_MOVE_FORMAT);
    });
  }

  private canMoveMemory(): boolean {
    return this.unavailable() === undefined && this.options.canChangePrivacy?.() === true &&
      supervisorGuardsBotData(this.options.home, BOT_MEMORY_MOVE_FORMAT);
  }

  recoverMemoryMoves(onError: (error: unknown) => void): void {
    try {
      if (this.canMoveMemory()) this.memoryMoves().recover(onError);
    } catch (error) { onError(error); }
  }

  private memoryMovePanel(targets: MemoryMoveTargets | undefined, teamId: string,
    sources: Partial<Record<Parameters<MemoryPanelMoves['places']>[0], MemoryHistoryScope>>): MemoryPanelMoves | undefined {
    if (!targets || !this.canMoveMemory()) return undefined;
    // Repair a previously accepted operation before exposing either side again.
    this.recoverMemoryMoves(() => {});
    const { repo, conversations } = this.getWorkspace();
    const places = (scope: MemoryHistoryScope) => memoryMovePlaces(scope, teamId, [
      { kind: 'team', id: teamId, teamId, name: 'Team memory', available: true },
      ...repo.list().map(bot => ({ kind: 'bot' as const, id: bot.id, name: bot.name, teamId: repo.teamIdForBot(bot.id),
        available: !bot.archivedAt && !bot.privacy?.moving })),
      ...(this.groupsAvailable() ? this.groups().store.list() : []).map(group => ({ kind: 'group' as const,
        id: group.id, name: group.title, teamId: group.teamId, available: !group.archivedAt })),
    ]);
    return {
      places: scope => {
        const source = sources[scope];
        return source ? targets.list(source, places(source), destination => {
          try { return conversations.scopedMemory.open(destination, { kind: 'owner' }, 'write').revision(); }
          catch { return undefined; }
        }) : [];
      },
      execute: ({ scope, destinationKey, expectedRevision, target, operationId }) => {
        if (!this.canMoveMemory()) throw new RpcError(ErrorCode.notAllowed, 'Memory moves are unavailable.');
        const source = sources[scope];
        if (!source) throw new Error('Choose a note from this memory panel.');
        const { destination, revision } = targets.resolve(source, destinationKey, places(source));
        return this.memoryMoves().move({ from: source, to: destination, sourceRevision: expectedRevision,
          destinationRevision: revision, target, operationId }, this.options.runner().isoNow());
      },
    };
  }

  requestsAvailable(): boolean {
    return this.unavailable() === undefined && supervisorGuardsBotData(this.options.home, BOT_REQUEST_FORMAT);
  }

  private requestAbandonmentAvailable(): boolean {
    const { home, canChangePrivacy } = this.options;
    return this.requestsAvailable() && canChangePrivacy?.() === true && supervisorGuardsBotData(home, BOT_ABANDON_FORMAT);
  }

  rememberFromTurn(threadId: string, turnId: string, input: RememberInput, kept = false) {
    const { conversations, actor, source, runner } = this.memoryTurn(threadId, turnId, kept);
    const scope = actor.groupId ? { kind: 'group' as const, id: actor.groupId } : { kind: 'bot' as const, id: actor.id };
    const memory = conversations.scopedMemory.open(scope, actor, 'write');
    protectBotData(this.options.home);
    return memory.change({ op: 'add', text: input.text, until: input.until }, `bot:${threadId}:${input.operationId}`, memory.revision(), runner.isoNow(), {
      actor: actor.id, sourceThreadId: threadId, sourceTurnId: turnId, sourceSeq: source.seq, pin: input.pin,
    });
  }

  writeMemoryFromTurn(threadId: string, turnId: string, request: MemoryWriteInput, kept = false): string {
    const { conversations, actor, runner, source } = this.memoryTurn(threadId, turnId, kept);
    const { scope, memory, label } = conversations.scopedMemory.writeSource(actor, request.input.scope);
    const home = this.options.home;
    if (!supervisorGuardsBotData(home, BOT_MEMORY_WRITE_FORMAT)) {
      throw new RpcError(ErrorCode.notAllowed, 'This memory tool needs the updated Bot supervisor.');
    }
    const mutation: MemoryWriteChange = request.kind === 'forget'
      ? { op: 'remove', entry: request.input.entry, topic: request.input.topic }
      : {
        ...request.input.replace ? { op: 'replace', entry: request.input.replace } : { op: 'add' },
        text: request.input.text, topic: request.input.topic, until: request.input.until,
        pin: request.input.pin, always: request.input.always,
      };
    const { workspaceId, epoch } = this.repo().workspaceIdentity();
    const { operationId } = request.input;
    const index = new MemoryWriteIndex(join(home, 'bots'), workspaceId);
    const binding = { workspaceId, epoch, threadId, turnId, actor: actor.id, operationId, scope, mutation };
    const known = index.find(binding);
    if (known?.unchangedRevision) return 'This memory write already found the note saved. Nothing changed.';
    const result = memory.changeFromBot(mutation, operationId, runner.isoNow(), {
      actor: actor.id, sourceThreadId: threadId, sourceTurnId: turnId, sourceSeq: source.seq, label,
    }, stored => index.bind(binding, stored, () => protectBotData(home, BOT_MEMORY_WRITE_FORMAT)), known?.snapshot);
    return result.message;
  }

  recallFromTurn(threadId: string, turnId: string, input: RecallInput, kept = false): string {
    const { conversations, actor } = this.memoryTurn(threadId, turnId, kept);
    const snapshots = conversations.scopedMemory.recallSnapshot(actor, input.scope);
    return memoryRecall(snapshots.map(({ scope, tag, label, files }) => ({
      tag, label,
      mainLimit: MEMORY_LIMITS[scope.kind === 'project' ? 'bot' : scope.kind],
      main: files.find(file => file.file === MAIN)?.content ?? '',
      topics: files.flatMap(file => file.topic ? [{ topic: file.topic, content: file.content }] : []),
    })), input);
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
      throw new RpcError(ErrorCode.notAllowed, 'This Bot cannot use notes now.');
    }
    if (link.groupId) {
      const { round, frozen } = this.groups().threads.check(rec);
      if (frozen || round?.status !== 'running' || !round.slots.some(slot =>
        slot.status === 'speaking' && slot.threadId === threadId && slot.turnId === turnId)) {
        throw new RpcError(ErrorCode.notAllowed, 'Only a speaking member can use Group notes.');
      }
    } else if (!repo.matchesConversation(bot.id, link.conversationId, threadId)) {
      throw new RpcError(ErrorCode.notAllowed, 'This Thread does not belong to this Bot.');
    }
    const actor: Extract<MemoryActor, { kind: 'bot' }> = {
      kind: 'bot', id: bot.id, private: Boolean(bot.privacy), groupId: link.groupId, teamId: repo.teamIdForBot(bot.id), grants: [],
    };
    return { actor, conversations, runner, source };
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
      canProtectCancelledResult: () => supervisorGuardsBotData(home, BOT_CANCELLED_RESULT_FORMAT),
      protectCancelledResult: () => {
        if (!owns()) throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
        protectBotData(home, BOT_CANCELLED_RESULT_FORMAT);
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

  resolveExecutionSettings(rec: ThreadRecord): BotExecutionSelection | 'wait' | undefined {
    const { botLink } = rec;
    if (!botLink || rec.provider !== 'claude') return undefined;
    const current = this.repo().executionSettingsStateForConversation(botLink.botId, botLink.conversationId, rec.id);
    if (!current || current === 'wait') return current;
    if (this.unavailable() || !this.options.canChangePrivacy?.() ||
        !supervisorGuardsBotData(this.options.home, BOT_EXECUTION_SETTINGS_FORMAT) ||
        current.binding.local || this.options.peerOwns?.(rec.id)) return 'wait';
    const { accountId, provider, model, effort, useModelDefaultEffort } = current.binding;
    return { botId: botLink.botId, conversationId: botLink.conversationId, operationId: current.operationId,
      accountId, provider, model, effort: useModelDefaultEffort ? null : effort };
  }

  private observedExecutionSettings(botId: string) {
    const { repo } = this.getWorkspace();
    const bot = repo.get(botId);
    const conversation = repo.conversations(botId).find(row => row.id === bot.currentConversationId);
    if (!conversation) return undefined;
    const current = repo.executionSettingsForConversation(botId, conversation.id, conversation.threadId);
    const observed = this.options.runner().botExecutionObservation(conversation.threadId);
    if (!current || current.operationId !== observed?.operationId || !observed.model) return undefined;
    const { accountId, provider, model, effort } = observed;
    return { accountId, provider, model, effort };
  }

  resumeExecutionSettings(botId?: string): void {
    const runner = this.options.runner();
    for (const { rec } of runner.threads.values()) {
      if (rec.botLink && (!botId || rec.botLink.botId === botId) && rec.queue.some(input => input.botExecution)) {
        try {
          runner.resumeBotExecution(rec.id);
        } catch {
          runner.notice('error', 'Could not resume a queued Bot message.');
        }
      }
    }
  }

  recoverInitialModels(onError: (error: unknown) => void): void {
    try {
      if (this.creationAvailable()) this.getWorkspace().conversations.recoverInitialModels(onError);
    } catch (error) {
      onError(error);
    }
  }

  workspaceIsMoving(): boolean {
    return this.transfer().blocked();
  }

  workspaceMovesAvailable(): boolean {
    const { home, owns, enabled, canChangePrivacy } = this.options;
    return owns() && enabled() && !!canChangePrivacy?.() && supervisorGuardsBotData(home, BOT_TRANSFER_FORMAT);
  }

  workspaceMoveStore(): BotWorkspaceTransfer {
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
    for (const { rec } of this.options.runner().threads.values()) {
      if (rec.botLink && (rec.botExecutionTurnId || rec.queue.some(input => input.botExecution))) return false;
    }
    return true;
  }

  workspaceAdopted(): void {
    const reviewDeps = this.reviewDeps;
    this.stopReviews();
    this.groupService?.stopStepSpeech();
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
      eraseLocal: (intent, beforeWrite) => {
        const { repo, conversations } = this.getWorkspace();
        assertMemoryErasureIsIndependent(join(this.options.home, 'bots'), repo.workspaceIdentity(), intent);
        return conversations.scopedMemory.erase(intent.scope, { kind: 'owner' }, intent, beforeWrite);
      },
      eraseLocalReviews: ({ scope }) => {
        if (scope.kind !== 'bot' && scope.kind !== 'group') return;
        const { repo, conversations } = this.getWorkspace();
        const memory = conversations.scopedMemory.open(scope, { kind: 'owner' }, 'read');
        const reviews = new ReviewCheckpoints(join(this.options.home, 'bots', 'reviews'));
        if (scope.kind === 'bot') reviews.eraseMemoryCopies(scope.id, repo.conversations(scope.id), memory.history());
        else reviews.eraseGroupMemoryCopies(scope.id, memory.history(), () => protectBotData(this.options.home, BOT_GROUP_REVIEW_FORMAT));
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
    try { return this.noteErasures().begin(intent); }
    finally {
      if (intent.scope.kind === 'group' && this.groupErasureInProgress(intent.scope.id)) this.queueGroupReview(intent.scope.id);
    }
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
    try { await this.noteErasures().resume(); }
    finally { if (this.groupReviewAvailable()) this.reconcileGroups(); }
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
      botId: id, id: task.id, threadId: task.threadId, title: scrub(visibleTask(task).title), status: task.state.status, revision: task.revision,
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

  private pairedGroups({ runnerId, workspaceId, epoch }: PairedGroupLocator) {
    const runner = this.options.runner();
    if (runner.draining || runner.stopping || !this.options.canChangePrivacy?.() ||
        !this.devicesAvailable() || !this.groupsAvailable()) return;
    const repo = this.repo();
    const owner = repo.workspaceIdentity();
    if (owner.ownerRunnerId !== runnerId || owner.workspaceId !== workspaceId || owner.epoch !== epoch) return;
    try { return this.groups(); } catch { return undefined; }
  }

  private pairedGroupSource(locator: PairedGroupLocator, excluded: ReadonlySet<string>) {
    const groups = this.pairedGroups(locator);
    if (!groups) return;
    const { groupId } = locator;
    // A missing or damaged book may be visible in a lagging discovery snapshot.
    try {
      const book = groups.store.get(groupId);
      if (book.group.id !== groupId) return;
      const visible = new Map<string, Bot>();
      for (const id of book.group.memberIds) {
        const member = !excluded.has(id) && groups.store.member(book.group, id);
        if (member) visible.set(id, member);
      }
      return { groups, book, visible };
    } catch {
      return undefined;
    }
  }

  readPairedGroup(locator: PairedGroupLocator, scrub: StableScrub, excluded: ReadonlySet<string>, cursor?: PairedGroupCursor) {
    if (!scrub.isCurrent()) return;
    return this.pairedGroups(locator)?.store.readPairedPage(locator.groupId, excluded, scrub.text, cursor);
  }

  readPairedGroupReply(locator: PairedGroupLocator, event: { id: string; seq: number }, scrub: StableScrub,
    excluded: ReadonlySet<string>) {
    if (!scrub.isCurrent()) return;
    const source = this.pairedGroupSource(locator, excluded);
    if (!source || !pairedGroupMembers(source.book, source.visible)) return;
    const reply = source.groups.readExactReply(locator.groupId, event.id, event.seq);
    return reply && boundedPairedGroupReply(scrub.text(reply.text));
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

  private schedulePanelTargetName(target: SchedulePanelTarget): string | undefined {
    try {
      const { runner, peerOwns, threadUnavailableForAttachment } = this.options;
      const targets = this.scheduledTargets();
      targets.verify(target);
      if (target.kind === 'conversation') {
        if (peerOwns?.(target.threadId) || threadUnavailableForAttachment?.(target.threadId)) return undefined;
        const rec = runner().store.load(target.threadId);
        if (!rec?.botLink || rec.botLink.groupId || rec.botLink.taskId) return undefined;
      }
      return targets.label(target);
    } catch {
      return undefined;
    }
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

  exactBotSchedulesAvailable(): boolean {
    return this.botSchedulesAvailable() && this.options.canChangePrivacy?.() === true &&
      supervisorGuardsBotData(this.options.home, BOT_EXACT_SCHEDULE_FORMAT);
  }

  exactScheduleWorkspace(): BotWorkspaceIdentity | undefined {
    if (!this.exactBotSchedulesAvailable()) return undefined;
    const identity = this.repository?.workspaceIdentity();
    return identity?.ownerRunnerId === this.options.owner() ? identity : undefined;
  }

  protectScheduleData(exact = false): void {
    if (!this.botSchedulesAvailable() || !this.options.canChangePrivacy?.() || (exact && !this.exactBotSchedulesAvailable())) {
      throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
    }
    protectBotData(this.options.home, exact ? BOT_EXACT_SCHEDULE_FORMAT : BOT_SCHEDULE_FORMAT);
  }

  groupsAvailable(): boolean {
    return this.unavailable() === undefined && supervisorGuardsBotData(this.options.home, BOT_GROUP_FORMAT);
  }

  groupSettingsAvailable(): boolean {
    const { owns, home, canChangePrivacy } = this.options;
    return this.groupsAvailable() && owns() && canChangePrivacy?.() === true &&
      supervisorGuardsBotData(home, BOT_GROUP_OPTIONAL_ADMIN_FORMAT) && !this.transfer().blocked();
  }

  groupFolderAvailable(): boolean {
    const { home, runner } = this.options;
    return this.groupSettingsAvailable() && this.tasksAvailable() &&
      !runner().draining && !runner().stopping && supervisorGuardsBotData(home, BOT_GROUP_FOLDER_FORMAT);
  }

  groups(): BotGroups {
    if (!this.groupsAvailable()) throw new RpcError(ErrorCode.notAllowed, 'Bot Groups need an updated Runner supervisor.');
    if (this.groupService) return this.groupService;
    const { home, runner, owns } = this.options;
    const store = new GroupStore(join(home, 'bots'), this.repo(), keptDelegation => {
      if (!owns() || (!keptDelegation && !this.options.canChangePrivacy?.())) {
        throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
      }
      protectBotData(home, BOT_GROUP_FORMAT);
    }, atomicWriteFileSync, keptDelegation => {
      if (!owns() || (!keptDelegation && !this.options.canChangePrivacy?.()) || this.transfer().blocked()) {
        throw new RpcError(ErrorCode.busy, 'Wait for the owning Runner to reopen Group settings.');
      }
      protectBotData(home, BOT_GROUP_OPTIONAL_ADMIN_FORMAT);
      return true;
    }, keptDelegation => {
      if (!owns() || (!keptDelegation && !this.options.canChangePrivacy?.()) || this.transfer().blocked()) {
        throw new RpcError(ErrorCode.busy, 'Wait for the owning Runner to reopen the Group folder.');
      }
      protectBotData(home, BOT_GROUP_FOLDER_FORMAT);
      return true;
    }, {
      prove: (previous, proposed) => {
        if (!this.groupReviewAvailable() || !supervisorGuardsBotData(home, BOT_GROUP_KEEPER_CHANGE_FORMAT)) return;
        const groups = this.groups();
        return this.reviews().proveGroupKeeperChange(previous, proposed, groups.reviewInputFromBook.bind(groups));
      },
      protect: () => {
        if (!owns() || !this.options.canChangePrivacy?.() || this.transfer().blocked()) {
          throw new RpcError(ErrorCode.busy, 'Wait for the primary Runner to reopen Group reviews.');
        }
        protectBotData(home, BOT_GROUP_KEEPER_CHANGE_FORMAT);
        return true;
      },
    }, this.options.groupHistoryWrites);
    return this.groupService = new BotGroups({
      runner: runner(), store, owns,
      otherActive: () => this.tasksAvailable() ? this.tasks().activeCount() : 0,
      narrow: (id, cap) => this.narrowBotThread(id, cap),
      tasks: (id, round) => this.tasksAvailable() ? this.tasks().groupTasks(id, round) : [],
      stopTasks: (id, threads) => this.tasks().stopGroup(id, threads),
      onReviewState: (groupId, watermark) => this.queueGroupReview(groupId, watermark),
      beforeArchive: groupId => {
        const reviews = new ReviewCheckpoints(join(home, 'bots', 'reviews'));
        if (reviews.groupCheckpoint(groupId).batches[0]?.application?.state === 'applying') {
          throw new RpcError(ErrorCode.busy, 'Finish the automatic Group review before archiving the Group.');
        }
      },
      ...(supervisorGuardsBotData(home, BOT_GROUP_READING_FORMAT) && {
        protectReading: () => {
          if (!owns() || !this.options.canChangePrivacy?.() || this.transfer().blocked()) {
            throw new RpcError(ErrorCode.busy, 'Wait for the primary Runner to reopen Group reading.');
          }
          protectBotData(home, BOT_GROUP_READING_FORMAT);
        },
      }),
      ...(supervisorGuardsBotData(home, BOT_GROUP_STEP_FORMAT) && {
        protectStepSpeech: () => {
          if (!owns() || !this.options.canChangePrivacy?.() || this.transfer().blocked()) {
            throw new RpcError(ErrorCode.busy, 'Wait for the primary Runner to reopen Group speech.');
          }
          protectBotData(home, BOT_GROUP_STEP_FORMAT);
        },
        onStepSpeech: threadId => {
          const active = runner();
          const thread = active.threads.get(threadId);
          if (thread) active.markDirty(thread);
          this.reconcileGroups();
        },
      }),
      ...(supervisorGuardsBotData(home, BOT_GROUP_DELEGATION_FORMAT) && { protectExtraDelegation: (kept?: true) => {
        if (!owns() || this.transfer().blocked() || (!kept && !this.options.canChangePrivacy?.())) {
          throw new RpcError(ErrorCode.busy, 'Wait for the primary Runner to reopen Group delegation.');
        }
        protectBotData(home, BOT_GROUP_DELEGATION_FORMAT);
      } }),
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

  groupWorkFolder(rec: ThreadRecord) {
    return this.groups().threads.workFolder(rec);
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
      groupActive: task => this.groupsAvailable() ? this.groups().taskActive(task) : undefined,
      groupFolderOwner: () => this.groups().store.workspaceIdentity(),
      groupFolder: (rec, ref) => {
        const groups = this.groups();
        const decision = groups.queue(rec.id, ref);
        if (decision === 'wait') throw new RpcError(ErrorCode.busy, 'The Group task owner is temporarily unavailable.');
        if (decision === 'drop') throw new UnsafeGroupTaskFolder('The Group task call is no longer active.');
        try {
          return groups.threads.taskWorkFolder(rec);
        } catch (error) {
          if (error instanceof RpcError && error.code === ErrorCode.busy) throw error;
          throw new UnsafeGroupTaskFolder('The Group task folder changed. Choose it again.');
        }
      },
      groupReply: task => {
        if (!this.groupsAvailable() || !this.groups().taskReply(task)) return false;
        this.reconcileGroups();
        return true;
      },
      journal: new TaskJournal(join(home, 'bots'), atomicWriteFileSync, localGroupFolder => {
        if (!owns() || !this.options.canChangePrivacy?.()) throw new RpcError(ErrorCode.busy, 'Wait for the Runner to finish handing over.');
        protectBotData(home, localGroupFolder ? BOT_GROUP_FOLDER_FORMAT : BOT_TASK_FORMAT);
      }, () => this.groupsAvailable() ? this.groups().activeCount() : 0),
    });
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
    this.inputAcceptedListener = runner.onInputAccepted((threadId, inputId) => {
      const groupId = runner.threads.get(threadId)?.rec.botLink?.groupId;
      if (!groupId || !this.groupsAvailable() || !this.options.canChangePrivacy?.()) return;
      try {
        if (this.groups().recordInputAccepted(groupId, threadId, inputId)) this.reconcileGroups();
      } catch {
        runner.notice('warning', 'A Group input receipt could not be saved.');
      }
    });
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
      if (link.groupId && this.groupsAvailable() && this.options.canChangePrivacy?.() &&
          (event.type === 'assistant.text' || event.type === 'tool.call' || event.type === 'question.requested' ||
           event.type === 'secret.requested' || event.type === 'approval.requested')) {
        try {
          this.groups().recordStepSpeech({ groupId: link.groupId, threadId, eventSeq: event.seq, eventType: event.type });
        } catch {
          runner.notice('warning', 'A saved Group progress line could not be posted.');
        }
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
    this.groupService?.stopStepSpeech();
    this.inputAcceptedListener?.();
    this.inputAcceptedListener = undefined;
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
      if (this.unavailable()) return;
      if (id.startsWith('group:')) {
        const groupId = id.slice('group:'.length);
        const previous = this.groupReviewWatermarks.get(groupId);
        if (previous === undefined || !this.groupReviewAvailable() || this.groupErasureInProgress(groupId)) return;
        const reviews = this.reviews();
        let again: boolean | undefined;
        try {
          again = await reviews.reviewGroup(groupId);
          this.groupWriteRetries.delete(groupId);
        } catch (error) {
          this.retryPendingGroupWrite(groupId, reviews, queue, previous);
          throw error;
        }
        if (again && this.reviewQueue === queue && this.groupReviewWatermarks.get(groupId) === previous) queue.status(id, true);
      } else {
        await this.reviews().review(id);
      }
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
    if (this.groupReviewAvailable()) {
      const groups = this.groups();
      for (const group of groups.store.list()) this.queueGroupReview(group.id, groups.reviewStatus(group.id));
    }
  }

  private groupReviewAvailable(): boolean {
    const { home, canChangePrivacy } = this.options;
    return !!this.reviewDeps?.groupApply && this.groupsAvailable() && !!canChangePrivacy?.() &&
      !this.options.runner().draining && !this.options.runner().stopping &&
      supervisorGuardsBotData(home, BOT_GROUP_REVIEW_FORMAT);
  }

  private groupErasureInProgress(id: string): boolean {
    if (this.unavailable() !== undefined) return true;
    const identity = this.getWorkspace().repo.workspaceIdentity();
    return this.noteErasures().progress(identity, { kind: 'group', id }).some(row =>
      row.state === 'queued' || row.state === 'waitingForLocalCopies');
  }

  private retryPendingGroupWrite(groupId: string, reviews: BotReviews, queue: ReviewQueue | undefined, version: string | undefined): void {
    const retries = this.groupWriteRetries.get(groupId) ?? 0;
    if (!queue || version === undefined || retries >= 3 || this.reviewQueue !== queue ||
        this.groupReviewWatermarks.get(groupId) !== version || !reviews.groupWritePending(groupId)) return;
    this.groupWriteRetries.set(groupId, retries + 1);
    queue.status(`group:${groupId}`, true);
  }

  private queueGroupReview(groupId: string, watermark?: number): void {
    const key = 'group:' + groupId;
    if (watermark === undefined || !this.groupReviewAvailable() || this.groupErasureInProgress(groupId)) {
      this.groupReviewWatermarks.delete(groupId);
      this.groupWriteRetries.delete(groupId);
      this.reviewQueue?.status(key, false);
    } else {
      const group = this.groups().store.get(groupId).group;
      const version = `${watermark}:${group.revision}`;
      if (this.groupReviewWatermarks.get(groupId) !== version) {
        this.groupReviewWatermarks.set(groupId, version);
        this.groupWriteRetries.delete(groupId);
        this.reviewQueue?.status(key, true);
      }
    }
  }

  stopReviews(): void {
    this.stopListening?.();
    this.reviewQueue?.stop();
    this.reviewQueue = undefined;
    this.groupReviewWatermarks.clear();
    this.groupWriteRetries.clear();
    this.reviewDeps = undefined;
    this.reviewService = undefined;
    this.stopListening = undefined;
  }

  private reviews(): BotReviews {
    const { repo, conversations } = this.getWorkspace();
    const deps = this.reviewDeps;
    const queue = this.reviewQueue;
    if (!deps || !queue) throw new RpcError(ErrorCode.notAllowed, 'Bot memory review is unavailable.');
    const { home, canChangePrivacy } = this.options;
    // Workspace adoption can reopen with the same provider configuration.
    // Its new queue must not authorize a reply raised before that restart.
    const enabled = () => this.reviewQueue === queue && this.unavailable() === undefined;
    return this.reviewService ??= new BotReviews({
      ...deps, root: join(home, 'bots'), repo, runner: this.options.runner(),
      enabled,
      protectTidy: () => this.protectNewFormat(),
      ...(deps.groupApply && { group: {
        read: (id, since) => this.groups().reviewInput(id, since, deps.redact),
        memory: conversations.scopedMemory,
        writable: id => enabled() && this.groupReviewAvailable() && !this.groupErasureInProgress(id),
        protect: id => {
          if (!enabled() || !this.groupReviewAvailable() || this.groupErasureInProgress(id)) {
            throw new RpcError(ErrorCode.busy, 'Wait for the primary Runner to reopen Group reviews.');
          }
          protectBotData(home, BOT_GROUP_REVIEW_FORMAT);
          return true as const;
        },
        apply: deps.groupApply,
        notify: (groupId, changed) => this.options.runner().notify({ method: 'bots.groups.memoryUpdated', params: { groupId, changed } }),
      } }),
      ...(supervisorGuardsBotData(home, BOT_REVIEW_FORMAT) && { protectReread: () => {
        if (!canChangePrivacy?.() || !enabled()) {
          throw new RpcError(ErrorCode.busy, 'Wait for the primary Runner to reopen Bot reviews.');
        }
        protectBotData(home, BOT_REVIEW_FORMAT);
      } }),
    });
  }

  private unavailable(): string | undefined {
    const { enabled, guarded, owns } = this.options;
    if (!owns()) return 'Bot controls are available on the owning Runner.';
    if (!enabled()) return 'The Bots experiment is turned off.';
    if (!guarded()) return 'Bots need the updated Runner supervisor to be running.';
    if (this.transfer().blocked()) return 'The Bot workspace is frozen for a move.';
    return undefined;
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
          mayNavigate: id => !this.options.peerOwns?.(id) && !this.options.threadUnavailableForAttachment?.(id),
          protectErasure: () => {
            if (!this.canEraseNotes()) throw new RpcError(ErrorCode.notAllowed, 'This Runner cannot erase Bot notes now.');
            protectBotData(home, BOT_ERASE_FORMAT);
          },
          assertMoveSettled: scope => this.memoryMoves().assertSettled(scope),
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

  private repo(): BotRepository {
    const { home, owner } = this.options;
    return this.repository ??= new BotRepository(join(home, 'bots'), owner(), () => {
      if (this.transfer().blocked()) throw new RpcError(ErrorCode.busy, 'The Bot workspace is frozen for a move.');
      protectBotData(home);
    }, this.options.groupHistoryWrites);
  }

  private protectNewFormat(): void {
    if (!this.options.canChangePrivacy?.()) throw new RpcError(ErrorCode.busy, 'Wait for the old Runner to finish handing over.');
    const protect = this.options.protectPrivacy ?? (() => protectBotData(this.options.home, PRIVATE_BOT_FORMAT));
    protect();
    this.privateData = true;
  }

  private editPanelProfile(current: () => boolean, edit: (repo: BotRepository) => Bot) {
    const { repo } = this.getWorkspace();
    return repo.writeAfterHistoryRevoked(() => {
      if (!current() || this.getWorkspace().repo !== repo) {
        throw new RpcError(ErrorCode.notAllowed, 'The Bot profile selection expired.');
      }
      return edit(repo);
    });
  }

  private async makePrivate(input: { botId: string; expectedRevision: number; folder: string; operationId: string }) {
    const { repo } = this.getWorkspace();
    const resume = await this.options.withdrawDeviceProfile?.(input.botId);
    try {
      return await repo.writeAfterHistoryRevoked(() => {
        if (this.getWorkspace().repo !== repo) throw new Error('The Bot workspace changed.');
        return this.applyPrivate(input);
      });
    }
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
      const groups = this.groupsAvailable() ? this.groups().store : undefined;
      if (groups?.list().some(group => !group.archivedAt && group.memberIds.includes(botId))) {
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
      const groupBooks = groups ?? new GroupStore(join(this.options.home, 'bots'), repo, () => {
        throw new Error('This Group book is open for reading only.');
      });
      if (groupBooks.list().some(group => {
        const saved = groupBooks.get(group.id).workFolderBinding;
        return saved !== undefined && foldersOverlap(canonical, saved.canonicalPath);
      })) {
        throw new Error('This private folder overlaps a saved Group work folder.');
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
      if (!this.options.enabled()) return 'The Bots experiment is turned off.';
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
        supervisorGuardsBotData(this.options.home, BOT_GROUP_DELEGATION_FORMAT)
          ? 'Use call_group_members to name the members needed for this work. You may call again with an updated brief. If this turn is the summary, use the recorded results and reply.'
          : 'Use call_group_members once, naming all the member IDs needed for this piece of work. If this turn is the summary, use the recorded results and reply.',
        notes.length ? `Notes approved for this Group:
${notes.map(note => `- ${note.text}`).join('\n')}` : '',
      ].filter(Boolean).join('\n\n');
    }
    const task = rec.botLink?.taskId ? this.tasks().active(rec) : undefined;
    return this.getWorkspace().conversations.context(rec, task);
  }
}

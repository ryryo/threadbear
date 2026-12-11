// The Runner's Bot wiring behind one narrow seam. main.ts keeps the
// upstream service assembly; the fork's Bot runtime, handover tools,
// recovery, mirror privacy and RPC surface are attached here.
import fs from 'node:fs';
import path from 'node:path';
import { ARCHIVE_EXPERIMENT } from '../agent-archive.ts';
import { realClock, type Clock } from '../clock.ts';
import { experimentOn } from '../experiments.ts';
import { scheduleRouter, type Peers, type PrimaryLink } from '../handover.ts';
import type { Logger } from '../log.ts';
import { askCli, cliDir } from '../models/claude-pool.ts';
import { codexAsker } from '../models/codex-oneshot.ts';
import type { Models } from '../models/index.ts';
import type { Moves } from '../moves.ts';
import { ErrorCode, RpcError } from '../protocol.ts';
import type { ProcessRegistry } from '../proc.ts';
import type { Notification, Runner, RunnerDeps } from '../runner.ts';
import type { Scheduler } from '../schedules.ts';
import type { ConvexSync } from '../sync.ts';
import { BOT_ERASE_FORMAT, checkBotDataFormat, supervisorGuardsBotData } from './format.ts';
import { keptGroupCall } from './group-rpc.ts';
import { backupMemoryCreateInput, backupMemoryPreviewInput, backupMemoryRestoreInput } from './managed-memory-restore.ts';
import { keptRemember, type ForgetInput, type RecallInput, type RememberInput } from './memory-tool.ts';
import type { BotsMcpControls } from './mcp-tools.ts';
import { acceptKeptBotRequest, BotRequestHandover } from './request-handover.ts';
import type { PublicDraft, RequestApproval } from './request-service.ts';
import { method as botMethod } from './rpc.ts';
import { BotRuntime } from './runtime.ts';
import { botConversationSchedules, botScheduleMethods } from './schedule-rpc.ts';

export function checkBotsDataFormat(home: string): void {
  checkBotDataFormat(home);
}

type BridgeOptions = {
  home: string;
  box: boolean;
  runner: () => Runner;
  owner: () => string;
  draining: () => boolean;
  peers: () => Peers;
  primaryLink: () => PrimaryLink | undefined;
  scheduler: () => Scheduler;
  moves: () => Moves | undefined;
  syncUrl: () => string | undefined;
  sync: () => ConvexSync;
};

type ReviewWiring = {
  codexBinary: () => string;
  claudePath: string;
  registry: ProcessRegistry;
  models: Pick<Models, 'isPrivateFolder'>;
  redact: (text: string) => string;
  clock?: Clock;
  log: Logger;
};

export class BotsBridge {
  private readonly opts: BridgeOptions;
  private readonly bots: BotRuntime;
  private readonly requestHandover = new BotRequestHandover();

  constructor(opts: BridgeOptions) {
    this.opts = opts;
    this.bots = new BotRuntime({
      home: opts.home,
      runner: opts.runner,
      owner: opts.owner,
      guarded: () => supervisorGuardsBotData(opts.home),
      owns: () => !opts.box && !opts.draining(),
      canChangePrivacy: () => !opts.draining() && opts.peers().status().length === 0,
      peerOwns: id => opts.peers().owns(id),
      threadUnavailableForAttachment: id => Boolean(opts.moves()?.gone(id) || opts.moves()?.movingOf(id)),
      archiveExporting: () => experimentOn(opts.home, ARCHIVE_EXPERIMENT),
      withdrawDeviceProfile: async id => {
        if (opts.syncUrl() || fs.existsSync(path.join(opts.home, 'sync-state.json'))) return opts.sync().withdrawBotProfile(id);
        return () => {};
      },
      withdrawShared: async ids => {
        if (opts.syncUrl() || fs.existsSync(path.join(opts.home, 'sync-state.json')) || fs.existsSync(path.join(opts.home, 'sync-sent.json'))) {
          await opts.sync().removeForBotPrivacy(ids);
        }
      },
    });
  }

  hasPrivateBots(): boolean {
    return this.bots.hasPrivateBots();
  }

  isPrivate(threadId: string): boolean {
    return Boolean(this.opts.runner().privateBotOf(threadId));
  }

  private privateMirrorThread(threadId: string): string | undefined {
    return this.opts.runner().privateBotOf(threadId) ?? this.opts.peers().find(threadId)?.privateBotId;
  }

  requireMirrorThread(threadId: string): void {
    if (this.privateMirrorThread(threadId)) throw new RpcError(ErrorCode.threadNotFound, `Thread not found: ${threadId}`);
  }

  mirrorScheduleVisible(threadId: string | undefined): boolean {
    return !threadId || !this.privateMirrorThread(threadId);
  }

  archiveRecords() {
    return [...this.opts.runner().threads.values()].filter(({ rec }) => !this.opts.runner().privateBotOf(rec.id)).map(t => t.rec);
  }

  scheduleControl(threadId: string) {
    const runner = this.opts.runner();
    return runner.threads.get(threadId)?.rec.botLink
      ? botConversationSchedules(this.opts.scheduler(), () => this.bots.botScheduleScope(threadId))
      : scheduleRouter(this.opts.scheduler(), this.opts.primaryLink);
  }

  private memoryTool(threadId: string) {
    const runner = this.opts.runner();
    const record = runner.threads.get(threadId)?.rec;
    const link = record?.botLink;
    if (this.opts.box || !link || link.taskId) return undefined;
    const activeTurn = () => {
      const turnId = runner.threads.get(threadId)?.rt.turn?.turnId;
      if (!turnId) throw new RpcError(ErrorCode.moved, 'The Bot no longer has that active turn.');
      return turnId;
    };
    const remember = async (input: RememberInput) => {
      const turnId = activeTurn();
      if (!this.opts.draining()) return this.bots.rememberFromTurn(threadId, turnId, input);
      const primaryLink = this.opts.primaryLink();
      if (!primaryLink || !runner.keeping()?.includes(threadId)) throw new RpcError(ErrorCode.busy, 'The primary Runner is not ready to save Bot notes.');
      return primaryLink.call<ReturnType<BotRuntime['rememberFromTurn']>>('drain.bots.remember', { threadId, turnId, input });
    };
    const localTurn = () => {
      if (this.opts.draining()) throw new RpcError(ErrorCode.busy, 'Wait for the primary Runner to take this Bot conversation.');
      return activeTurn();
    };
    return Object.assign(remember, {
      recall: (input: RecallInput) => this.bots.recallFromTurn(threadId, localTurn(), input),
      forget: (input: ForgetInput) => this.bots.forgetFromTurn(threadId, localTurn(), input),
    });
  }

  private requestTools(threadId: string) {
    const runner = this.opts.runner();
    const record = runner.threads.get(threadId)?.rec;
    const link = record?.botLink;
    return this.bots.requestsAvailable() && link && !link.groupId ? {
      sendBot: (id: string, input: PublicDraft, authorize: RequestApproval) => {
        if (!this.opts.draining()) return this.bots.requests().sendBot(id, input, authorize);
        const primaryLink = this.opts.primaryLink();
        const turnId = runner.threads.get(id)?.rt.turn?.turnId;
        if (!primaryLink || !turnId || !runner.keeping()?.includes(id)) {
          throw new RpcError(ErrorCode.busy, 'The primary Runner is not ready to take Bot requests.');
        }
        return this.requestHandover.send(primaryLink, id, turnId, input, authorize, () => {
          if (runner.threads.get(id)?.rt.turn?.turnId !== turnId) throw new RpcError(ErrorCode.moved, 'The kept Bot turn has ended.');
          return runner.accessOf(id);
        });
      },
    } : undefined;
  }

  private groupTools(threadId: string) {
    const runner = this.opts.runner();
    return this.bots.groupsAvailable() && runner.threads.get(threadId)?.rec.botLink?.groupId
      ? {
        say: (id: string, text: string) => this.bots.groups().say(id, text),
        delegate: async (id: string, operationId: string, members: string[], note: string) => {
          if (!this.opts.draining()) return this.bots.groups().delegate(id, operationId, members, note);
          const primaryLink = this.opts.primaryLink();
          const turn = runner.threads.get(id)?.rt.turn;
          if (!primaryLink || !turn) throw new RpcError(ErrorCode.busy, 'The primary Runner is not ready to take Group calls.');
          return primaryLink.call<{ key: string; count: number }>('drain.bots.delegate', {
            threadId: id, turnId: turn.turnId, operationId, members, note,
          });
        } }
      : undefined;
  }

  private taskTools(threadId: string) {
    const link = this.opts.runner().threads.get(threadId)?.rec.botLink;
    return this.bots.tasksAvailable() && link && !link.taskId ? this.bots.tasks() : undefined;
  }

  private teamTools(threadId: string) {
    const link = this.opts.runner().threads.get(threadId)?.rec.botLink;
    return this.bots.teamsAvailable() && link && !link.taskId && !link.groupId && !this.isPrivate(threadId) ? this.bots.teams() : undefined;
  }

  mcpTools(threadId: string): BotsMcpControls {
    return {
      requests: this.requestTools(threadId),
      tasks: this.taskTools(threadId),
      teams: this.teamTools(threadId),
      groups: this.groupTools(threadId),
      memory: this.memoryTool(threadId),
    };
  }

  runnerHooks(): Partial<RunnerDeps> {
    return {
      botContext: rec => this.bots.context(rec),
      admitChiefCreation: rec => this.bots.admitChiefCreation(rec),
      bindChiefCreation: (threadId, tool, input) => this.bots.teams().bindCreationCall(threadId, tool, input),
      botPermissionCeiling: rec => this.bots.permissionCeiling(rec),
      botInitialModelPending: rec => this.bots.initialModelPending(rec),
      botKickoffAllowed: rec => this.bots.allowsKickoff(rec),
      botRequestQueue: (threadId, ref) => this.bots.requestQueue(threadId, ref),
      botTaskQueue: (threadId, ref) => this.bots.taskQueue(threadId, ref),
      botTaskRosterActive: this.opts.box ? undefined : rec => this.bots.taskRosterActive(rec),
      botGroupQueue: (threadId, ref) => this.bots.groupQueue(threadId, ref),
      ...(this.opts.box ? {} : {
        botFolderRefusal: (cwd: string, id?: string) => this.bots.folderRefusal(cwd, id),
        pendingBotPrivacy: (id: string) => this.bots.pendingPrivateThread(id),
      }),
    };
  }

  settingsChanged(): void {
    this.opts.runner().releaseHeldBotKickoffs();
  }

  adopted(threadId: string): void {
    this.bots.reconcileRequests(threadId);
    this.bots.reconcileTasks(threadId);
    this.bots.reconcileGroups();
    this.opts.runner().releaseBotKickoff(threadId);
  }

  peersChanged(log: Logger): void {
    this.bots.reconcileGroups();
    if (!this.opts.box) this.bots.recoverChiefCreationResults(error => log.warn('could not recover a Chief creation result', { error: String(error) }));
    if (!this.opts.box) this.bots.recoverMemoryMoves(error => log.warn('could not complete a memory move', { error: String(error) }));
    this.bots.recoverInitialModels(error => log.warn('could not complete a Bot model selection', { error: String(error) }));
    this.opts.runner().releaseHeldBotKickoffs();
  }

  recoverBeforeStart(log: Logger): void {
    if (!this.opts.box) this.bots.recoverCreations(error => log.warn('could not publish a reserved Bot creation', { error: String(error) }));
    if (!this.opts.box) this.bots.recoverMemoryMoves(error => log.warn('could not complete a memory move', { error: String(error) }));
  }

  recoverAfterStart(log: Logger): void {
    if (!this.opts.box) {
      this.bots.recoverChiefCreationResults(error => log.warn('could not recover a Chief creation result', { error: String(error) }));
      const recoverBotModels = () => this.bots.recoverInitialModels(error => log.warn('could not complete a Bot model selection', { error: String(error) }));
      recoverBotModels();
      this.opts.runner().onNotification(note => { if (note.method === 'accounts.updated') recoverBotModels(); });
    }
    if (!this.opts.box) this.bots.startRequests();
  }

  schedulerHooks() {
    return {
      targets: () => this.bots.scheduledTargets(),
      protect: (elapsed?: boolean) => this.bots.protectScheduleData(elapsed),
      supportsIntervals: () => this.bots.elapsedSchedulesAvailable(),
    };
  }

  startReviews(wiring: ReviewWiring): void {
    if (this.opts.box || this.opts.draining()) return;
    const askCodex = codexAsker({ codexBinary: wiring.codexBinary, registry: wiring.registry });
    const cwd = cliDir(this.opts.home);
    const timeoutMs = 60_000;
    this.bots.startReviews({
      clock: wiring.clock ?? realClock,
      redact: wiring.redact,
      privateFolder: folder => wiring.models.isPrivateFolder(folder),
      askers: {
        claude: ({ prompt, ...req }) => askCli({ ...req, user: prompt, cwd, timeoutMs, claudePath: wiring.claudePath, registry: wiring.registry }),
        codex: ({ prompt, ...req }) => askCodex({ ...req, user: prompt, cwd, timeoutMs }),
      },
      onError: threadId => wiring.log.warn('Bot memory review could not finish', { threadId }),
    });
  }

  workspaceSnapshot(scrub: (text: string) => string, excluded?: ReadonlySet<string>) {
    if (!this.bots.devicesAvailable()) return null;
    const workspace = this.bots.devices().snapshot(scrub, excluded);
    return workspace.profiles.length ? workspace : null;
  }

  deviceCommands() {
    return {
      botProfileEdit: (input: unknown, scrub: (text: string) => string) => this.bots.devices().edit(input, scrub),
      botDeviceAction: (input: unknown, scrub: (text: string) => string) => this.bots.applyDeviceAction(input, scrub),
    };
  }

  mirrorHooks() {
    const runner = this.opts.runner;
    const moves = this.opts.moves;
    return {
      onNotification: (fn: (n: Notification) => void) =>
        runner().onNotification((n) => {
          // A thread.updated names its thread inside `thread`, the rest by threadId.
          const p = n.params as { threadId?: unknown; thread?: { id?: unknown } } | undefined;
          const id = p?.threadId ?? p?.thread?.id;
          if ((n.method === 'thread.deleted' && n.params.privateBotId) || (n.method === 'thread.updated' && n.params.thread.privateBotId) ||
              (typeof id === 'string' && this.privateMirrorThread(id))) return;
          // Its delete still goes through: sync forgets the thread as
          // sent then, rather than removing the other runner's row.
          if (typeof id === 'string' && moves()?.gone(id) && n.method !== 'thread.deleted') return;
          fn(n);
        }),
      list: (include: Parameters<Runner['list']>[0]) => runner().list(include).filter((t) => !t.privateBotId && !moves()?.gone(t.id)),
      ids: () => runner().listedIds().filter((id) => !this.privateMirrorThread(id) && !moves()?.gone(id)),
      listShared: () => runner().sharedSummaries().filter((t) => !t.privateBotId && !moves()?.gone(t.id)),
      isPrivate: (id: string) => Boolean(this.privateMirrorThread(id)),
      get: (id: string) => { this.requireMirrorThread(id); return runner().get(id); },
      peek: (id: string) => { this.requireMirrorThread(id); return runner().peek(id); },
      events: (id: string, o: Parameters<Runner['events']>[1]) => { this.requireMirrorThread(id); return runner().events(id, o); },
      cuts: (id: string) => { this.requireMirrorThread(id); return runner().cuts(id); },
      buttons: (id: string) => { this.requireMirrorThread(id); return runner().listButtons(id).buttons; },
    };
  }

  registerMethods(methods: object, scheduler: Scheduler): void {
    const runners = this.opts.runner;
    const peers = this.opts.peers;
    Object.assign(methods, this.bots.methods, botScheduleMethods(scheduler, () => this.bots.botSchedulesAvailable(), () => this.bots.scheduledTargets()));
    Object.assign(methods, {
      'drain.bots.request': acceptKeptBotRequest(() => this.bots.requests(), peers().call.bind(peers())),
      'drain.bots.remember': botMethod(keptRemember, ({ threadId, turnId, input }) => this.bots.rememberFromTurn(threadId, turnId, input, true)),
    });
    Object.assign(methods, { 'drain.bots.delegate': (input: Record<string, unknown>) => {
      const parsed = keptGroupCall.safeParse(input);
      if (!parsed.success) throw new RpcError(ErrorCode.badParams, 'Invalid saved Group call.');
      const { threadId, turnId, operationId, members, note } = parsed.data;
      if (!peers().owns(threadId)) throw new RpcError(ErrorCode.notAllowed, 'That Thread is not kept by a draining Runner.');
      const rec = runners().store.load(threadId);
      if (!rec) throw new RpcError(ErrorCode.threadNotFound, 'The saved Group Thread is unavailable.');
      return this.bots.groups().delegateKept(rec, turnId, operationId, members, note);
    } });
    const write = methods as Record<string, (p: Record<string, unknown>) => unknown>;
    write['bots.status'] = () => ({
      ...this.bots.status(),
      rosterOperations: !this.opts.box && !this.opts.draining() && supervisorGuardsBotData(this.opts.home, BOT_ERASE_FORMAT),
      managedMemoryRestore: this.bots.managedMemoryRestoreAvailable(),
    }) as unknown;
    Object.assign(methods, {
      'bots.memory.backups': () => this.bots.listMemoryBackups(),
      'bots.memory.createBackup': botMethod(backupMemoryCreateInput, input => this.bots.createMemoryBackup(input)),
      'bots.memory.backupNotes': botMethod(backupMemoryPreviewInput, input => this.bots.previewMemoryBackup(input)),
      'bots.memory.recoverFromBackup': botMethod(backupMemoryRestoreInput, input => this.bots.recoverMemoryFromBackup(input)),
    });
    const updateSettings = write['settings.update'];
    write['settings.update'] = (p: Record<string, unknown>) => {
      if ((p.experiments as Record<string, unknown> | undefined)?.[ARCHIVE_EXPERIMENT] === true && this.bots.hasPrivateBots()) {
        throw new RpcError(ErrorCode.notAllowed, 'Agent Archive reads CLI transcripts and is unavailable while this Runner stores private Bots.');
      }
      return updateSettings(p);
    };
  }

  profilePanelControl(scheduler: Scheduler) {
    return this.bots.profilePanelControl(scheduler);
  }

  get authorizeRequest() {
    return this.requestHandover.authorize;
  }

  stop(): void {
    this.bots.stopReviews();
    this.bots.stopRequests();
  }
}

import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { ceilingMode, lowerMode } from '../access.ts';
import { ErrorCode, RpcError, type BotInputRef, type PermissionMode } from '../protocol.ts';
import type { Runner, ThreadState } from '../runner.ts';
import type { ThreadRecord } from '../store.ts';
import type { BotRepository, BotWorkspaceIdentity } from './repository.ts';
import { absoluteGroupFolder } from './group-folder.ts';
import { keepResult, resultText } from './handoff-result.ts';
import { BackgroundBotTasks, sameTaskGroup, UnsafeGroupTaskFolder } from './task-service.ts';
import type { SavedTask, StartTask, TaskJournal } from './task-journal.ts';

type TaskDraft = Pick<StartTask, 'title' | 'brief' | 'operationId' | 'retryOf'> & { folder?: string };
type TaskAuthorization = PermissionMode | { permissionMode: PermissionMode; localGroupTask: true };
type AuthorizeTask = (threadId: string, cwd: string, text: string) => Promise<TaskAuthorization>;
type TaskInput = NonNullable<BotInputRef['task']>;
// A current binding confines paths to its root. After a clear, the current
// Bot/Runner default replaces the member's stale cwd but does not confine paths.
export type GroupTaskFolder = { cwd: string; identity: string } | { defaultCwd: string };
type Options = { runner: Runner; repo: BotRepository; journal: TaskJournal; owns: () => boolean; parent: (id: string) => string | undefined;
  childRequests?: (threadId: string) => boolean;
  cancelChildRequests?: (threadId: string) => void;
  parentCancelled?: (id: string) => boolean;
  groupOrigin?: (rec: ThreadRecord) => SavedTask['group'];
  // Checks the saved call, not whether its member is still replying. Throws
  // UnsafeGroupTaskFolder for an unsafe binding; undefined means never bound.
  groupFolder?: (rec: ThreadRecord, group: NonNullable<SavedTask['group']>) => GroupTaskFolder | undefined;
  groupFolderOwner?: () => BotWorkspaceIdentity;
  groupActive?: (task: SavedTask) => boolean | undefined;
  groupReply?: (task: SavedTask) => boolean;
};

export class BotTaskThreads {
  private readonly options: Options;
  private readonly stopping = new Set<string>();

  constructor(options: Options) { this.options = options; }

  activeCount(): number {
    return this.options.journal.activeCount();
  }

  private local(threadId: string): ThreadState {
    const state = this.options.runner.threads.get(threadId);
    if (!state || state.rt.deleted || state.rec.copied) throw new RpcError(ErrorCode.threadNotFound, 'The task conversation is unavailable.');
    return state;
  }

  private normal(threadId: string) {
    const { rec } = this.local(threadId);
    const link = rec.botLink;
    const { repo, runner } = this.options;
    if (!link || link.taskId || (!link.groupId && !repo.matchesConversation(link.botId, link.conversationId, threadId))) {
      throw new RpcError(ErrorCode.notAllowed, 'Start the task from the Bot’s normal conversation.');
    }
    const group = link.groupId ? this.options.groupOrigin?.(rec) : undefined;
    if (link.groupId && group?.groupId !== link.groupId) {
      throw new RpcError(ErrorCode.notAllowed, 'Start the task from an active Group reply.');
    }
    const bot = repo.get(link.botId);
    if (bot.archivedAt || bot.privacy?.moving || rec.archivedAt) throw new RpcError(ErrorCode.notAllowed, 'The source Bot conversation cannot start a task right now.');
    return { ...link, ...(group && { group }), threadId, folder: rec.cwd, privateBotId: runner.privateBotOf(threadId),
      settings: { accountId: rec.accountId, model: rec.model, effort: rec.effort } };
  }

  private resolveGroupFolder(threadId: string, group: SavedTask['group'], requestedFolder?: string) {
    if (!group) return undefined;
    if (!this.options.owns()) throw new RpcError(ErrorCode.busy, 'The Bot workspace is handing over.');
    const rec = this.local(threadId).rec;
    const selection = this.options.groupFolder?.(rec, group);
    if (!selection && requestedFolder === undefined) return undefined;
    const root = selection && 'cwd' in selection ? selection : undefined;
    const defaultCwd = selection && 'defaultCwd' in selection ? selection.defaultCwd : root?.cwd;
    const folder = absoluteGroupFolder.safeParse(requestedFolder ?? defaultCwd);
    const invalid = () => new UnsafeGroupTaskFolder('Choose an existing Group task directory with an absolute path.', ErrorCode.badParams);
    if (!folder.success) throw invalid();
    let cwd: string, stat: BigIntStats;
    try {
      const bytes = realpathSync.native(folder.data, { encoding: 'buffer' });
      cwd = bytes.toString('utf8');
      if (!Buffer.from(cwd, 'utf8').equals(bytes)) throw invalid();
      stat = lstatSync(cwd, { bigint: true });
      if (!stat.isDirectory()) throw invalid();
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw invalid();
      throw error;
    }
    if (root) {
      const path = relative(root.cwd, cwd);
      if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) {
        throw new UnsafeGroupTaskFolder('The task folder must stay inside the Group folder.');
      }
    }
    try { this.options.runner.checkBotFolder(cwd); }
    catch (error) {
      if (error instanceof RpcError && error.code === ErrorCode.notAllowed) {
        throw new UnsafeGroupTaskFolder('The Group task folder overlaps a Private Bot folder.');
      }
      throw error;
    }
    // A never-bound Group has no binding to carry ownership. Scope its receipt
    // to the saved call and current owner without changing existing receipts.
    const owner = !selection ? (this.options.groupFolderOwner?.() ?? this.options.repo.workspaceIdentity()) : undefined;
    const scope = owner ? ['unbound', owner.workspaceId, owner.ownerRunnerId, owner.epoch, rec.id,
      rec.botLink?.botId, rec.botLink?.conversationId, group.groupId, group.roundId, group.callId, requestedFolder] : [];
    const identity = createHash('sha256').update(JSON.stringify([
      ...scope, root?.cwd, root?.identity, cwd, String(stat.dev), String(stat.ino), String(stat.birthtimeNs),
    ])).digest('hex');
    return { cwd, identity, requestedFolder };
  }

  private checkTaskFolder(task: SavedTask, rec?: ThreadRecord) {
    if (!task.group) return undefined;
    const saved = this.options.journal.groupFolder(task.id);
    const current = this.resolveGroupFolder(task.sourceThreadId, task.group, saved?.requestedFolder);
    if ((!saved && (task.localGroupFolder || rec?.localGroupFolder)) || saved?.identity !== current?.identity ||
        (current && rec && rec.cwd !== current.cwd)) {
      throw new UnsafeGroupTaskFolder('The Group task folder changed. Start a new task in the current Group folder.');
    }
    return current;
  }

  private engine(authorize: AuthorizeTask) {
    const { runner, journal, parent } = this.options;
    return new BackgroundBotTasks({
      journal, source: id => this.normal(id), parent: source => parent(source.threadId), clock: () => runner.isoNow(),
      checkFolder: task => { this.checkTaskFolder(task); },
      folderFailed: task => {
        try { this.deliverResult(task); }
        catch { runner.notice('warning', 'The Group task failure was saved, but its result has not been returned yet.'); }
      },
      authorize: async (source, request, known) => {
        const selected = this.resolveGroupFolder(source.threadId, source.group, request.folder);
        const folder = selected?.cwd ?? realpathSync.native(known?.folder ?? request.folder ?? source.folder);
        const approval = await authorize(source.threadId, folder, request.brief);
        const permission = typeof approval === 'string' ? approval : approval.permissionMode;
        const current = this.resolveGroupFolder(source.threadId, source.group, request.folder);
        if (current?.identity !== selected?.identity) throw new UnsafeGroupTaskFolder('The Group task folder changed during approval.');
        runner.checkBotFolder(folder, source.privateBotId);
        return { folder, groupFolder: selected && { identity: selected.identity, requestedFolder: selected.requestedFolder },
          ceiling: ceilingMode(lowerMode(permission, runner.accessOf(source.threadId))),
          ...(source.group && typeof approval !== 'string' && approval.localGroupTask === true && { localGroupTask: true }) };
      },
      admitted: task => this.findInput(task),
      openThread: (task, source, folder) => {
        const existing = runner.threads.get(task.threadId)?.rec;
        if (existing) { this.check(existing); this.checkTaskFolder(task, existing); return; }
        const approved = lowerMode(task.ceiling ?? 'ask', runner.accessOf(source.threadId));
        const cap = this.options.repo.get(task.botId).permissionCeiling ?? 'full';
        const permissionMode = ceilingMode(lowerMode(approved, cap));
        const selected = this.checkTaskFolder(task);
        runner.makeThread({
          text: '', title: task.title, cwd: folder, worktree: false, ...task.settings, permissionMode,
          startedBy: { kind: 'thread', threadId: source.threadId, label: 'Bot task' },
        }, {
          id: task.threadId, sessionId: task.nativeSessionId,
          botLink: { botId: task.botId, conversationId: task.id, taskId: task.id },
          privateBotId: source.privateBotId,
          ...(selected && { trustedTaskCwd: selected.cwd }),
          ...(task.localGroupTask === true && { localGroupTask: true }),
        });
      },
      enqueue: (task, text) => {
        if (task.group) this.checkTaskFolder(task, this.local(task.threadId).rec);
        return runner.send(task.threadId, text, [], {
          ceiling: task.ceiling ?? 'ask', origin: 'runner', queue: true,
          botSource: { kind: 'thread', threadId: task.sourceThreadId }, botTask: { id: task.id, role: 'work' },
          messageId: `bot-task-input:${task.id}`,
        });
      },
      stop: async task => this.stopThread(task),
    });
  }

  // A legacy reservation can already have a Thread when it receives a native
  // allow on replay. Save the marker before adopting its input or queuing it.
  private markExistingThread(task: SavedTask, st: ThreadState): void {
    if (task.localGroupTask !== true || st.rec.localGroupTask === true) return;
    const { journal, runner } = this.options;
    journal.protectLocalGroupTask();
    runner.store.save({ ...st.rec, localGroupTask: true });
    st.rec.localGroupTask = true;
    runner.markDirty(st);
  }

  private findInput(task: SavedTask): { kind: 'new' | 'unknown' } | { kind: 'accepted'; turnId: string } {
    const { runner } = this.options;
    const state = runner.threads.get(task.threadId);
    if (!state) return runner.store.load(task.threadId) ? { kind: 'unknown' } : { kind: 'new' };
    try {
      this.check(state.rec);
      this.markExistingThread(task, state);
      const log = runner.store.log(task.threadId);
      const events = log.read(1, log.lastSeq);
      if (events.length !== log.lastSeq) return { kind: 'unknown' };
      const input = events.find(event => event.type === 'user.message' && event.botInput?.task?.id === task.id && event.botInput.task.role === 'work');
      if (input) return input.turnId ? { kind: 'accepted', turnId: input.turnId } : { kind: 'unknown' };
      const queued = state.rec.queue.find(entry => entry.botInput?.task?.id === task.id && entry.botInput.task.role === 'work');
      return queued ? { kind: 'accepted', turnId: queued.turnId } : { kind: 'new' };
    } catch {
      return { kind: 'unknown' };
    }
  }

  check(rec: ThreadRecord): SavedTask {
    const link = rec.botLink;
    const task = link?.taskId && this.options.journal.get(link.taskId);
    if (!task || task.threadId !== rec.id || task.botId !== link?.botId || link.conversationId !== task.id || task.privateBotId !== rec.privateBotId) {
      throw new RpcError(ErrorCode.notAllowed, 'The Thread does not match this Bot task.');
    }
    return task;
  }

  active(rec: ThreadRecord): SavedTask {
    const task = this.check(rec);
    if ('outcome' in task.state || this.stopping.has(task.id)) {
      throw new RpcError(ErrorCode.notAllowed, 'This Bot task has ended.');
    }
    return task;
  }

  queue(threadId: string, ref: TaskInput): 'allow' | 'wait' | 'drop' {
    if (!this.options.owns()) return 'wait';
    try {
      const task = this.options.journal.get(ref.id);
      if (task.group) {
        const active = this.options.groupActive?.(task);
        if (active === undefined) return 'wait';
        if (!active) return 'drop';
      }
      if (task.originRequestId && this.options.parentCancelled?.(task.originRequestId)) return 'drop';
      if (ref.role === 'work') {
        const bot = this.options.repo.get(task.botId);
        if (bot.archivedAt || bot.privacy?.moving) return 'drop';
        if (task.threadId !== threadId || 'outcome' in task.state || this.stopping.has(task.id)) return 'drop';
        const st = this.local(threadId);
        const { rec } = st;
        if (this.check(rec).id !== task.id) return 'drop';
        this.markExistingThread(task, st);
        try { this.checkTaskFolder(task, rec); }
        catch (error) { return this.engine(async () => 'ask').failUnsafeFolder(task, error) ? 'drop' : 'wait'; }
        return 'allow';
      }
      if (task.group || task.sourceThreadId !== threadId || !('outcome' in task.state) || !task.state.reply) return 'drop';
      const source = this.normal(threadId);
      return source.botId === task.botId && source.conversationId === task.sourceConversationId && source.privateBotId === task.privateBotId
        ? 'allow' : 'drop';
    } catch {
      return 'wait';
    }
  }

  async start(threadId: string, draft: TaskDraft, authorize: AuthorizeTask) {
    if (!this.options.owns()) throw new RpcError(ErrorCode.busy, 'The Bot workspace is handing over.');
    return this.engine(authorize).start(threadId, draft);
  }

  async cancel(id: string, revision: number) {
    const result = await this.engine(async () => 'ask').cancel(id, revision);
    if (result.saved) this.stopping.delete(id);
    return result;
  }

  retry(id: string, revision: number, brief: string, operationId: string) {
    const previous = this.options.journal.get(id);
    if (previous.revision !== revision || !('outcome' in previous.state)) {
      throw new RpcError(ErrorCode.notAllowed, 'Only a finished task can be tried again.');
    }
    const source = this.normal(previous.sourceThreadId);
    if (previous.group && !sameTaskGroup(previous.group, source.group)) {
      throw new RpcError(ErrorCode.notAllowed, 'The original Group task call has ended.');
    }
    const selected = this.checkTaskFolder(previous);
    const sameCwdApproval = !selected && previous.group && previous.localGroupTask === true;
    const folder = selected ? selected.requestedFolder : sameCwdApproval ? undefined
      : source.privateBotId === previous.privateBotId ? previous.folder : source.folder;
    return this.start(previous.sourceThreadId, {
      operationId: `retry:${id}:${operationId}`, title: previous.title, brief, folder, retryOf: id,
    }, async (_threadId, chosen) => {
      if (sameCwdApproval && chosen !== previous.folder) {
        throw new UnsafeGroupTaskFolder('The Group task folder changed. Start a new task in the current Group folder.');
      }
      const permissionMode = previous.ceiling ?? 'ask';
      return previous.localGroupTask === true ? { permissionMode, localGroupTask: true } : permissionMode;
    });
  }

  private stopThread(task: SavedTask): void {
    this.stopping.add(task.id);
    const { runner } = this.options;
    const st = runner.threads.get(task.threadId);
    if (!st) return;
    this.check(st.rec);
    st.rec.queue = [];
    try { runner.store.save(st.rec); }
    catch { runner.notice('warning', 'The Bot task stopped, but its cleared queue could not be saved.'); }
    finally {
      try {
        runner.interrupt(task.threadId, { byMike: true });
      } finally {
        try { st.rt.session?.kill(); }
        finally {
          runner.stopSubagents(st);
          runner.markDirty(st);
          this.options.cancelChildRequests?.(task.threadId);
        }
      }
    }
  }

  async stopGroup(groupId: string, threadIds?: readonly string[]) {
    const settled = await Promise.allSettled(this.options.journal.groupTasks(groupId).filter(task =>
      !('outcome' in task.state) && (!threadIds || threadIds.includes(task.sourceThreadId))
    ).map(async task => {
      const result = await this.cancel(task.id, task.revision);
      return { id: task.threadId, saved: result.saved };
    }));
    return settled.every(result => result.status === 'fulfilled' && result.value.saved);
  }

  groupTasks(groupId: string, roundId?: string) { return this.options.journal.groupTasks(groupId, roundId); }
  conversationTasks(botId: string, conversationId: string, threadId: string) {
    return this.options.journal.conversationTasks(botId, conversationId, threadId);
  }
  get(id: string) { return this.options.journal.get(id); }
  hasActive(botId: string): boolean { return this.options.journal.hasActive(botId); }
  children(requestId: string) { return this.options.journal.children(requestId); }

  list(botId: string, before?: string) {
    this.options.repo.get(botId);
    return this.options.journal.list(botId, before);
  }

  send(id: string, text: string, operationId: string) {
    if (!this.options.owns()) throw new RpcError(ErrorCode.busy, 'The Bot workspace is handing over.');
    const task = this.options.journal.get(id);
    const st = this.local(task.threadId);
    if (st.rec.botLink?.taskId !== id) throw new RpcError(ErrorCode.notAllowed, 'The Thread does not match this Bot task.');
    this.check(st.rec);
    const { runner } = this.options;
    const messageId = `bot-task-note:${id}:${operationId}`;
    const log = runner.store.log(task.threadId);
    const history = log.read(1, log.lastSeq);
    const previous = history.find(event => event.type === 'user.message' && event.botInput?.id === messageId);
    const queued = st.rec.queue.find(input => input.botInput?.id === messageId);
    if (previous?.type === 'user.message' || queued) {
      const saved = previous?.type === 'user.message' ? previous.text : queued?.text;
      if (saved !== text) throw new RpcError(ErrorCode.badParams, 'This operation already belongs to a different task message.');
      return { turnId: previous?.turnId ?? queued?.turnId };
    }
    if ('outcome' in task.state || this.stopping.has(id)) throw new RpcError(ErrorCode.notAllowed, 'This Bot task has ended.');
    if (history.length !== log.lastSeq) throw new RpcError(ErrorCode.busy, 'The Runner cannot confirm this Bot task input’s delivery.');
    try { this.checkTaskFolder(task, st.rec); }
    catch (error) { this.engine(async () => 'ask').failUnsafeFolder(task, error); throw error; }
    return runner.send(task.threadId, text, [], {
      origin: 'runner', queue: true, messageId, ceiling: task.ceiling ?? 'ask',
      botSource: { kind: 'owner' }, botTask: { id: task.id, role: 'work' },
    });
  }

  recover(threadId?: string): void {
    if (!this.options.owns()) return;
    const { runner } = this.options;
    const engine = this.engine(async () => 'ask');
    for (const task of this.options.journal.pending()) {
      if (threadId && task.threadId !== threadId && task.sourceThreadId !== threadId) continue;
      const st = runner.threads.get(task.threadId);
      try {
        if (st) {
          this.check(st.rec);
          this.markExistingThread(task, st);
        }
        if (task.group && 'outcome' in task.state) {
          this.deliverResult(task);
          continue;
        }
        const groupActive = task.group && this.options.groupActive?.(task);
        if (groupActive === false || (task.originRequestId && this.options.parentCancelled?.(task.originRequestId))) {
          if (!st) continue;
          if (!('outcome' in task.state) && !this.stopping.has(task.id)) {
            engine.cancel(task.id, task.revision, false).catch(() =>
              runner.notice('warning', 'The Runner could not stop a saved Bot task.'));
          }
          continue;
        }
        if (task.group && groupActive === undefined) continue;
        if (!st) {
          // A reservation may have no execution Thread yet. Its folder can
          // still be checked using the approved source and saved receipt.
          if (!this.recoverTaskFolder(engine, task) && task.group && task.state.status === 'reserved') {
            this.deliverResult(engine.recoverReservation(task));
          }
          continue;
        }
        if ('outcome' in task.state) {
          this.deliverResult(task);
          continue;
        }
        const log = runner.store.log(task.threadId);
        const ended = log.read(1, log.lastSeq).findLast(event => event.type === 'turn.completed');
        const current = ended?.type === 'turn.completed' ? this.resultFromTurn(task.id, ended.turnId) : task;
        if ('outcome' in current.state) {
          this.deliverResult(current);
          continue;
        }
        if (this.recoverTaskFolder(engine, current, st)) {
          if (st.rec.queue.length) runner.kickQueue(st);
          continue;
        }
        if (st.rt.turn && current.state.status === 'queued') {
          this.options.journal.progress(current.id, current.revision, runner.isoNow(), { status: 'running', turnId: st.rt.turn.turnId });
          continue;
        }
        const recovered = engine.recover(current, {
          kept: Boolean(runner.keeping()?.includes(task.threadId)),
          activeTurn: Boolean(st.rt.turn), switching: Boolean(st.rt.moving || st.rec.handoff),
          runningJobs: st.rt.tasks.length > 0, queuedInput: st.rec.queue.length > 0,
          approval: st.rt.approvals.size > 0 || ended?.type === 'turn.completed' && ended.needs === 'you',
          children: this.options.childRequests?.(task.threadId) === true,
        });
        if ('outcome' in recovered.state) this.deliverResult(recovered);
        if (st.rec.queue.length) runner.kickQueue(st);
      } catch {
        runner.notice('warning', 'The Runner could not reconcile a saved Bot task.');
      }
    }
    runner.resumeSavedBotTaskReplies(threadId);
  }

  private recoverTaskFolder(engine: BackgroundBotTasks, task: SavedTask, st?: ThreadState): boolean {
    if (!task.group || st?.rt.turn || (task.state.status !== 'reserved' && task.state.status !== 'queued')) return false;
    try { this.checkTaskFolder(task, st?.rec); }
    catch (error) {
      if (!engine.failUnsafeFolder(task, error)) throw error;
      return true;
    }
    return false;
  }

  private deliverResult(task: SavedTask): void {
    if (!('outcome' in task.state) || !task.state.reply || task.state.reply.sent) return;
    const { runner, journal } = this.options;
    if (task.originRequestId && this.options.parentCancelled?.(task.originRequestId)) return;
    if (task.group) {
      if (this.options.groupReply?.(task)) journal.returned(task.id, task.revision, runner.isoNow(), task.state.reply.id);
      return;
    }
    const destination = this.normal(task.sourceThreadId);
    if (destination.conversationId !== task.sourceConversationId || destination.privateBotId !== task.privateBotId) return;
    const st = this.local(task.sourceThreadId);
    const log = runner.store.log(task.sourceThreadId);
    const { id } = task.state.reply;
    const evidence = log.read(1, log.lastSeq);
    if (evidence.length !== log.lastSeq) return;
    if (!evidence.some(event => event.type === 'user.message' && event.botInput?.id === id) &&
        !st.rec.queue.some(input => input.botInput?.id === id)) {
      const result = this.taskResult(task.id).result;
      const preview = result?.text ?? task.state.outcome.summary;
      const text = result && !result.whole ? `${preview}

[The full result is unavailable.]` : preview;
      runner.send(task.sourceThreadId, `[Background task: ${task.title}]

${text || task.state.status}`, [], {
        origin: 'runner', queue: true, messageId: id, ceiling: ceilingMode(lowerMode(task.ceiling ?? 'ask', runner.accessOf(task.threadId))),
        botSource: { kind: 'thread', threadId: task.threadId }, botTask: { id: task.id, role: 'result' },
      });
    }
    journal.returned(task.id, task.revision, runner.isoNow(), id);
  }

  taskResult(id: string) {
    const row = this.options.journal.get(id);
    if (!('outcome' in row.state)) return { task: row };
    const saved = row.state.outcome.result;
    return { task: row, result: saved && resultText(saved, source => {
      const log = this.options.runner.store.log(source.threadId);
      const event = log.read(source.seq, source.seq)[0];
      return event?.type === 'assistant.text' ? event.text : undefined;
    }) };
  }

  resultFromTurn(id: string, turnId: string) {
    const row = this.options.journal.get(id);
    if ('outcome' in row.state) return row;
    const { runner, journal } = this.options;
    const st = this.local(row.threadId);
    if ((st.rt.turn && st.rt.turn.turnId !== turnId) || st.rt.tasks.length || st.rt.approvals.size || st.rec.queue.length || this.options.childRequests?.(row.threadId)) return row;
    const log = runner.store.log(row.threadId);
    const events = log.read(1, log.lastSeq).filter(event => event.turnId === turnId);
    const done = events.findLast(event => event.type === 'turn.completed');
    if (done?.type !== 'turn.completed' || done.needs === 'you') return row;
    const answer = events.findLast(event => event.type === 'assistant.text' && !event.narration && !event.summary);
    const result = answer?.type === 'assistant.text' ? keepResult({ threadId: row.threadId, seq: answer.seq }, answer.text) : undefined;
    const status = done.outcome === 'completed' ? 'completed' : done.outcome === 'interrupted' ? 'interrupted' : 'failed';
    return journal.finish(row.id, row.revision, runner.isoNow(), status, result?.text ?? done.error ?? '', result, true);
  }
}

// Task service with the stable, independent execution identity of DS-Bot's
// startTask. The Runner supplies its native Thread creation, queue and stop.
import { ErrorCode, RpcError } from '../protocol.ts';
import { reconcileActiveTask, stopTask, type TaskEvidence } from './task-lifecycle.ts';
import type { SavedTask, StartTask, TaskFolderReceipt, TaskJournal } from './task-journal.ts';

type Source = { botId: string; threadId: string; conversationId: string; folder: string; privateBotId?: string; taskId?: string; group?: StartTask['group']; settings?: StartTask['settings'] };
type Request = Pick<StartTask, 'title' | 'brief' | 'operationId' | 'retryOf'> & { folder?: string };
type RecipientState = { kind: 'new' | 'unknown' } | { kind: 'accepted'; turnId: string };
type Ports = {
  journal: TaskJournal;
  source: (id: string) => Source;
  authorize: (source: Source, request: Request, known?: SavedTask) => Promise<{ folder: string; ceiling?: StartTask['ceiling']; groupFolder?: TaskFolderReceipt; localGroupTask?: true }>;
  checkFolder?: (task: SavedTask) => void;
  folderFailed?: (task: SavedTask) => void;
  parent: (source: Source) => string | undefined;
  admitted: (task: SavedTask) => RecipientState;
  openThread: (task: SavedTask, source: Source, folder: string) => void;
  enqueue: (task: SavedTask, text: string) => { turnId: string };
  stop: (task: SavedTask) => Promise<void>;
  clock: () => string;
};

export function sameTaskGroup(a: SavedTask['group'], b: SavedTask['group']): boolean {
  return a?.groupId === b?.groupId && a?.roundId === b?.roundId && a?.callId === b?.callId;
}

// Only a confirmed unsafe folder ends saved work. If ownership or the current
// binding cannot be read yet, leave the reservation or input waiting.
export class UnsafeGroupTaskFolder extends RpcError {
  constructor(message: string, code: number = ErrorCode.notAllowed) { super(code, message); }
}

export class BackgroundBotTasks {
  private readonly ports: Ports;
  private readonly inFlight = new Map<string, Promise<SavedTask>>();

  constructor(ports: Ports) { this.ports = ports; }

  async start(sourceId: string, input: Request): Promise<SavedTask> {
    const { source, authorize, parent, journal, clock, admitted, openThread, enqueue } = this.ports;
    const known = journal.operation(sourceId, input.operationId, input.title, input.brief, input.folder, input.retryOf);
    if (known && known.state.status !== 'reserved') return known;
    if (known) this.checkSavedFolder(known);
    const origin = source(sourceId);
    if (origin.taskId) throw new Error('Background tasks cannot start nested background tasks.');
    if (known && !sameTaskGroup(origin.group, known.group)) throw new Error('The original Group task call changed.');
    const { folder, ceiling, groupFolder, localGroupTask } = await authorize(origin, input, known).catch(error => {
      if (known) this.failUnsafeFolder(known, error);
      throw error;
    });
    const current = source(sourceId);
    if (current.botId !== origin.botId || current.conversationId !== origin.conversationId ||
        current.privateBotId !== origin.privateBotId || current.folder !== origin.folder || !sameTaskGroup(current.group, origin.group)) {
      throw new Error('The original conversation changed while its task was being approved.');
    }
    const task = journal.reserve({
      operationId: input.operationId, botId: origin.botId, sourceThreadId: origin.threadId,
      sourceConversationId: origin.conversationId, originRequestId: parent(origin),
      title: input.title, brief: input.brief, folder, requestedFolder: input.folder, ceiling, group: current.group,
      retryOf: input.retryOf, privateBotId: origin.privateBotId, settings: current.settings,
    }, clock(), groupFolder, localGroupTask);
    if (task.state.status !== 'reserved') return task;
    const existing = this.inFlight.get(task.id);
    if (existing) return existing;
    const run = Promise.resolve().then(() => {
      const saved = journal.get(task.id);
      if (saved.state.status !== 'reserved') return saved;
      if (!sameTaskGroup(saved.group, current.group)) throw new Error('The original Group task call changed.');
      if (saved.group && journal.groupFolder(saved.id)?.identity !== groupFolder?.identity) {
        throw new UnsafeGroupTaskFolder('The Group task folder changed while the request was pending.');
      }
      this.ports.checkFolder?.(saved);
      const known = admitted(saved);
      if (known.kind === 'unknown') throw new Error('The previous task input could not be confirmed');
      if (known.kind === 'accepted') return journal.progress(saved.id, saved.revision, clock(), { status: 'queued', turnId: known.turnId });
      if (saved.folder && saved.folder !== folder) throw new Error('The task folder changed while the request was pending.');
      openThread(saved, current, saved.folder ?? folder);
      const { turnId } = enqueue(saved, input.brief);
      // Runner.send may check the queue synchronously and finish the Task.
      const afterSend = journal.get(saved.id);
      if (afterSend.state.status !== 'reserved') return afterSend;
      return journal.progress(saved.id, saved.revision, clock(), { status: 'queued', turnId });
    });
    this.inFlight.set(task.id, run);
    try { return await run; }
    catch (error) { this.failUnsafeFolder(task, error); throw error; }
    finally { this.inFlight.delete(task.id); }
  }

  private checkSavedFolder(task: SavedTask): void {
    try { this.ports.checkFolder?.(task); }
    catch (error) { this.failUnsafeFolder(task, error); throw error; }
  }

  failUnsafeFolder(task: SavedTask, error: unknown): boolean {
    if (!task.group || !(error instanceof UnsafeGroupTaskFolder)) return false;
    const { journal, clock, folderFailed } = this.ports;
    const current = journal.get(task.id);
    if ('outcome' in current.state) return true;
    if (current.state.status !== 'reserved' && current.state.status !== 'queued') return false;
    const failed = journal.finish(current.id, current.revision, clock(), 'failed', error.message, undefined, true);
    folderFailed?.(failed);
    return true;
  }

  async cancel(taskId: string, expectedRevision: number, notifyParent = true): Promise<{ stopped: boolean; saved: boolean }> {
    const { journal, stop, clock } = this.ports;
    const task = journal.get(taskId);
    if (task.revision !== expectedRevision) throw new Error('The task changed before it was stopped.');
    if ('outcome' in task.state) return { stopped: false, saved: true };
    let durable = true;
    const stopped = await stopTask(true, async () => {
      try {
        journal.finish(task.id, task.revision, clock(), 'stopped', 'Stopped by the owner.', undefined, notifyParent && task.originRequestId !== undefined);
      } catch {
        durable = false;
      }
    }, () => stop(task));
    return { stopped, saved: durable };
  }

  recoverReservation(task: SavedTask): SavedTask {
    if (task.state.status !== 'reserved') return task;
    const { journal, clock } = this.ports;
    const admitted = this.ports.admitted(task);
    if (admitted.kind === 'accepted') {
      return journal.progress(task.id, task.revision, clock(), { status: 'queued', turnId: admitted.turnId });
    }
    if (task.group && admitted.kind === 'new') {
      return journal.finish(task.id, task.revision, clock(), 'failed', 'The Runner stopped before this Group task started.', undefined, true);
    }
    return task;
  }

  recover(task: SavedTask, evidence: TaskEvidence): SavedTask {
    task = this.recoverReservation(task);
    const { journal, clock } = this.ports;
    if ('outcome' in task.state || task.state.status === 'reserved') return task;
    const next = reconcileActiveTask(evidence);
    if (next === 'active' || next === task.state.status) return task;
    if (next === 'waiting_work' && 'turnId' in task.state) {
      return journal.progress(task.id, task.revision, clock(), { status: next, turnId: task.state.turnId });
    }
    return journal.finish(task.id, task.revision, clock(), 'interrupted', 'The Runner stopped before this task finished.', undefined, true);
  }
}

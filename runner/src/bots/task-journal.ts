// Adapt the DS-Bot task draft and retention rules to Threadbear's task and
// Thread identities. Original source: ds-bot/src/host/bot-tasks.js at
// d104d9ca18d69a35460f14e15dff4d553181433a (Apache-2.0, see ported/NOTICE).
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import type { EffortLevel, PermissionMode } from '../protocol.ts';
import { protectBotData, supervisorGuardsBotData } from './format.ts';
import type { GroupInput } from './group-threads.ts';
import type { KeptResult } from './handoff-result.ts';

const TITLE_MAX = 80
const BRIEF_KEPT = 500
const SUMMARY_MAX = 300
// A format-23 reader only recognizes localGroupFolder and could expose these tasks.
export const LOCAL_GROUP_TASK_FORMAT = 26;
const oneLine = (text: string, max: number) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

export type StartTask = {
  operationId: string;
  botId: string;
  sourceThreadId: string;
  sourceConversationId: string;
  originRequestId?: string;
  group?: GroupInput;
  folder?: string;
  requestedFolder?: string;
  privateBotId?: string;
  retryOf?: string;
  ceiling?: PermissionMode;
  settings?: { accountId: string; model?: string; effort?: EffortLevel };

  title: string;
  brief: string;
};
type TaskState =
  | { status: 'reserved' }
  | { status: 'queued' | 'running' | 'waiting_work'; turnId: string }
  | { status: 'completed' | 'failed' | 'interrupted' | 'stopped'; outcome: { summary: string; result?: KeptResult }; reply?: { id: string; sent: boolean } };
export type SavedTask = Omit<StartTask, 'brief'> & {
  id: string;
  threadId: string;
  nativeSessionId: string;
  fingerprint: string;
  briefPreview: string;
  revision: number;
  startedAt: string;
  updatedAt: string;
  localGroupFolder?: true;
  // The owning desktop allowed the structured task_start action, not a cwd binding.
  localGroupTask?: true;
  state: TaskState;
};
type Writer = (file: string, body: string, mode: number) => void;
export type TaskFolderReceipt = { identity: string; requestedFolder?: string };

export const BOT_WORKSPACE_CONCURRENCY = 4;

const running = (task: SavedTask) => !('outcome' in task.state);
const taskFingerprint = (title: string, brief: string, folder?: string, retryOf?: string) =>
  createHash('sha256').update(JSON.stringify({ title: oneLine(title, TITLE_MAX).toWellFormed(), brief, folder, retryOf })).digest('hex');

export function readTaskJournal(raw: string): Map<string, SavedTask> {
  const rows = JSON.parse(raw) as SavedTask[];
  if (!Array.isArray(rows)) throw new Error('Invalid Bot task journal');
  const map = new Map<string, SavedTask>();
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || typeof row.threadId !== 'string' || !row.state ||
        !Number.isSafeInteger(row.revision) || row.revision < 1 || map.has(row.id)) throw new Error('Invalid Bot task record');
    map.set(row.id, row);
  }
  return map;
}

export class TaskJournal {
  private readonly home: string;
  private readonly file: string;
  private readonly localFoldersFile: string;
  private readonly saveFile: Writer;
  private rows: Map<string, SavedTask>;
  private readonly protect: (localGroupFolder?: true) => void;
  private readonly otherActive: () => number;

  constructor(root: string, saveFile: Writer, protect: (localGroupFolder?: true) => void, otherActive = () => 0) {
    this.home = join(root, '..');
    this.file = join(root, 'tasks.json');
    // The workspace pack includes the entire bots tree. These Group-only
    // receipts describe files on this Runner, not portable task history.
    this.localFoldersFile = join(root, '..', 'bot-group-task-folders.json');
    this.saveFile = saveFile;
    this.protect = protect;
    this.otherActive = otherActive;
    this.rows = this.read();
  }

  private read(): Map<string, SavedTask> {
    try {
      if (!lstatSync(this.file).isFile()) throw new Error('The Bot task journal must be a regular file');
      return readTaskJournal(readFileSync(this.file, 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Map();
      throw error;
    }
  }

  protectLocalGroupTask(): void {
    if (!supervisorGuardsBotData(this.home, LOCAL_GROUP_TASK_FORMAT)) {
      throw new Error('This Bot feature needs the updated Bot supervisor to be running');
    }
    // Keep the caller's ownership/write check before raising the on-disk fence.
    this.protect();
    protectBotData(this.home, LOCAL_GROUP_TASK_FORMAT);
  }

  private save(row: SavedTask): SavedTask {
    const next = new Map(this.rows).set(row.id, row);
    if (row.localGroupTask === true) this.protectLocalGroupTask();
    else this.protect();
    this.saveFile(this.file, JSON.stringify([...next.values()]) + '\n', 0o600);
    this.rows = next;
    return structuredClone(row);
  }

  get(id: string): SavedTask {
    const row = this.rows.get(id);
    if (!row) throw new Error('This Bot task is unavailable');
    return structuredClone(row);
  }

  operation(sourceThreadId: string, operationId: string, title: string, brief: string, folder?: string, retryOf?: string): SavedTask | undefined {
    const row = [...this.rows.values()].find(task => task.sourceThreadId === sourceThreadId && task.operationId === operationId);
    if (!row) return undefined;
    if (row.fingerprint !== taskFingerprint(title, brief, folder, retryOf)) throw new Error('This operation already belongs to a different task');
    return structuredClone(row);
  }

  activeCount(): number {
    return [...this.rows.values()].filter(running).length;
  }

  private localFolders(): Record<string, TaskFolderReceipt> {
    const entry = lstatSync(this.localFoldersFile, { throwIfNoEntry: false });
    if (!entry) return {};
    if (!entry.isFile()) throw new Error('The local Group task folders must be a regular file.');
    const folders = JSON.parse(readFileSync(this.localFoldersFile, 'utf8')) as Record<string, TaskFolderReceipt>;
    if (!folders || typeof folders !== 'object' || Array.isArray(folders)) throw new Error('Invalid local Group task folders.');
    return folders;
  }

  groupFolder(id: string): TaskFolderReceipt | undefined {
    const folders = this.localFolders();
    if (!Object.hasOwn(folders, id)) return undefined;
    const receipt = folders[id];
    if (!receipt || typeof receipt.identity !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.identity) ||
        (receipt.requestedFolder !== undefined && typeof receipt.requestedFolder !== 'string')) {
      throw new Error('Invalid local Group task folder.');
    }
    return receipt;
  }

  reserve(input: StartTask, at: string, groupFolder?: TaskFolderReceipt, localGroupTask?: true): SavedTask {
    const { brief, title, operationId, ...scope } = input;
    if (localGroupTask && !input.group) throw new Error('A local Group task needs a Group call.');
    const clean = oneLine(title, TITLE_MAX).toWellFormed();
    if (!clean || !brief.trim()) throw new Error('A task needs both a title and a brief.');
    const fingerprint = taskFingerprint(title, brief, input.requestedFolder, input.retryOf);
    const all = [...this.rows.values()];
    const known = this.operation(input.sourceThreadId, operationId, title, brief, input.requestedFolder, input.retryOf);
    if (known) {
      if (localGroupTask && known.group && !known.localGroupTask && known.state.status === 'reserved') {
        return this.save({ ...known, localGroupTask, updatedAt: at, revision: known.revision + 1 });
      }
      return known;
    }
    const active = all.filter(running);
    if (active.length + this.otherActive() >= BOT_WORKSPACE_CONCURRENCY || active.filter(row => row.botId === input.botId).length >= 2) {
      throw new Error('The workspace or Bot has reached its background task limit');
    }
    const id = randomUUID();
    if (groupFolder) {
      if (!input.group) throw new Error('A local Group task folder needs a Group call.');
      // Save it first: a failed reservation cannot leave an executable row
      // without its receipt, and an unreferenced receipt does not start work.
      if (localGroupTask) this.protectLocalGroupTask();
      else this.protect(true);
      this.saveFile(this.localFoldersFile, JSON.stringify({ ...this.localFolders(), [id]: groupFolder }) + '\n', 0o600);
      delete scope.folder;
      delete scope.requestedFolder;
    }
    return this.save({
      ...scope, title: clean, operationId, fingerprint, briefPreview: oneLine(brief, BRIEF_KEPT).toWellFormed(),
      ...(groupFolder && { localGroupFolder: true }),
      ...(localGroupTask && { localGroupTask }),
      id, threadId: randomUUID(), nativeSessionId: randomUUID(), startedAt: at, updatedAt: at, revision: 1, state: { status: 'reserved' },
    });
  }

  progress(id: string, revision: number, at: string, state: Extract<TaskState, { turnId: string }>): SavedTask {
    const row = this.current(id, revision);
    if (!running(row)) throw new Error('This task already ended');
    return this.save({ ...row, updatedAt: at, revision: revision + 1, state });
  }

  finish(id: string, revision: number, at: string, status: Extract<TaskState, { outcome: unknown }>['status'],
    text: string, result: KeptResult | undefined, notify: boolean): SavedTask {
    const row = this.current(id, revision);
    if (!running(row)) throw new Error('This task already ended');
    if (result && result.source.threadId !== row.threadId) throw new Error('The result belongs to another task');
    return this.save({
      ...row, updatedAt: at, revision: revision + 1,
      state: { status, outcome: { summary: oneLine(text, SUMMARY_MAX).toWellFormed(), result },
        ...(notify ? { reply: { id: `bot-task-reply:${id}`, sent: false } } : {}) },
    });
  }

  returned(id: string, revision: number, at: string, replyId: string): SavedTask {
    const row = this.current(id, revision);
    if (!('outcome' in row.state) || row.state.reply?.id !== replyId) throw new Error('The result does not match its return receipt');
    if (row.state.reply.sent) return row;
    return this.save({ ...row, updatedAt: at, revision: revision + 1, state: { ...row.state, reply: { id: replyId, sent: true } } });
  }

  byThread(threadId: string): SavedTask | undefined {
    const row = [...this.rows.values()].find(task => task.threadId === threadId);
    return row && structuredClone(row);
  }

  children(requestId: string): SavedTask[] {
    return structuredClone([...this.rows.values()].filter(row => row.originRequestId === requestId));
  }

  groupTasks(groupId: string, roundId?: string): SavedTask[] {
    return structuredClone([...this.rows.values()].filter(row =>
      row.group?.groupId === groupId && (roundId === undefined || row.group.roundId === roundId)));
  }

  conversationTasks(botId: string, conversationId: string, threadId: string): SavedTask[] {
    return structuredClone([...this.rows.values()].filter(row => !row.group &&
      row.botId === botId && row.sourceConversationId === conversationId && row.sourceThreadId === threadId));
  }

  hasActive(botId: string): boolean {
    return [...this.rows.values()].some(row => row.botId === botId && running(row));
  }

  pending(): SavedTask[] {
    return structuredClone([...this.rows.values()].filter(row =>
      !('outcome' in row.state) || (row.state.reply && !row.state.reply.sent)));
  }

  list(botId: string, before?: string): { rows: SavedTask[]; more?: string } {
    const all = [...this.rows.values()].filter(row => row.botId === botId).reverse();
    const index = before ? all.findIndex(row => row.id === before) : -1;
    if (before && index < 0) throw new Error('Invalid task history cursor');
    const rows = all.slice(index + 1, index + 51);
    const more = all.length > index + 51 ? rows.at(-1)?.id : undefined;
    return { rows: structuredClone(rows), more };
  }

  private current(id: string, revision: number): SavedTask {
    const row = this.get(id);
    if (row.revision !== revision) throw new Error('The Bot task changed');
    return row;
  }
}

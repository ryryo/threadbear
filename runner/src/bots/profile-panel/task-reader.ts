// DS-Bot d104d9ca, host/parts.js taskPage, displayItems and applySteps: adapt
// task-only history, oldest-first pages and optional steps to ThreadStore.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { ErrorCode, RpcError, type PersistedEvent } from '../../protocol.ts';
import { cutOut, type EventLog, type ThreadRecord, type ThreadStore } from '../../store.ts';
import type { SavedTask } from '../task-journal.ts';

export type VerifiedTaskReader = {
  // Server-side key for this exact Owner lease and selection generation (never
  // from the panel). The verifier must re-resolve authority, source and local
  // execution Thread each time, not return a cached authorization decision.
  selectionKey: string;
  task: SavedTask;
  thread: ThreadRecord;
};
type Verify = () => VerifiedTaskReader | undefined | Promise<VerifiedTaskReader | undefined>;
type Request = { taskId: string; showSteps?: boolean; cursor?: string; known?: { visibilityEpoch: string; throughSeq: number } };

type Step = { label: string; ok?: boolean };
type ReaderItem =
  | { kind: 'task-brief' | 'user' | 'bot'; seq: number; text: string }
  | { kind: 'steps'; seq: number; tools: Step[] };
export type TaskReaderPage = { items: ReaderItem[]; cursor: string | null; throughSeq: number; visibilityEpoch: string; unchanged?: true };

const PAGE_SIZE = 64;
const STEP_LOOKAHEAD = 8 * PAGE_SIZE;
const cursorKey = randomBytes(32); // Never persist Reader capabilities across a process restart.
const refuse = () => new RpcError(ErrorCode.notAllowed, 'The task reader is unavailable.');

export function matchesTaskExecution(task: SavedTask, thread: ThreadRecord): boolean {
  const link = thread.botLink;
  return task.threadId === thread.id && task.sourceThreadId !== thread.id && !thread.copied && !thread.moved &&
    link !== undefined && link.botId === task.botId && link.taskId === task.id && link.conversationId === task.id &&
    link.groupId === undefined && thread.privateBotId === task.privateBotId;
}

function binding(home: string, target: VerifiedTaskReader, taskId: string, showSteps: boolean): string {
  const { selectionKey, task, thread } = target;
  if (!selectionKey || task.id !== taskId || !matchesTaskExecution(task, thread)) throw refuse();
  return JSON.stringify([
    home, selectionKey, task.id, task.botId, task.sourceConversationId, task.sourceThreadId,
    task.group?.groupId, task.group?.roundId, task.group?.callId, thread.id, thread.privateBotId,
    thread.rewinds?.map(r => [r.from, r.to]) ?? [], thread.withheldSeqs ?? [], showSteps,
  ]);
}

function tag(scope: string, bounds: string): Buffer {
  return createHmac('sha256', cursorKey).update(scope).update('\n').update(bounds).digest();
}

function openCursor(token: string, scope: string): { throughSeq: number; beforeSeq: number } {
  const match = /^(\d{1,16}\.\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(token);
  if (!match || match[0] !== token ||
      !timingSafeEqual(Buffer.from(tag(scope, match[1]).toString('base64url')), Buffer.from(match[2]))) throw refuse();
  const [throughSeq, beforeSeq] = match[1].split('.').map(Number);
  if (!Number.isSafeInteger(throughSeq) || !Number.isSafeInteger(beforeSeq) || beforeSeq < 2 || beforeSeq > throughSeq) throw refuse();
  return { throughSeq, beforeSeq };
}

function sealCursor(scope: string, throughSeq: number, beforeSeq: number): string {
  const bounds = `${throughSeq}.${beforeSeq}`;
  return `${bounds}.${tag(scope, bounds).toString('base64url')}`;
}

// A range is positional in EventLog. Fail closed if a corrupt line was skipped
// or records do not belong to this exact execution Thread.
function readRange(log: EventLog, thread: ThreadRecord, from: number, to: number): PersistedEvent[] {
  const events = log.read(from, to);
  if (events.length !== to - from + 1 || events.some((event, index) =>
    event?.seq !== from + index || event.threadId !== thread.id || typeof event.type !== 'string')) throw refuse();
  return events.filter(event => !cutOut(thread, event.seq));
}

function taskText(event: PersistedEvent, task: SavedTask): ReaderItem | undefined {
  // Runner adds `<tool itemId>.reply` as a synthetic final to place the
  // existing answer below a reopened card. Reader has no cards to replay it for.
  if (event.type === 'assistant.text' && !event.summary && !event.narration && !event.givesWay &&
      typeof event.itemId === 'string' && !(event.final === true && event.itemId.endsWith('.reply')) &&
      typeof event.text === 'string' && event.text.trim()) return { kind: 'bot', seq: event.seq, text: event.text };
  if (event.type !== 'user.message' || typeof event.text !== 'string' || !event.text.trim() ||
      event.answers || event.reviewResponse || event.scheduleId || event.wakeReason) return undefined;
  const ref = event.botInput;
  if (ref?.conversationId !== task.id || ref.task?.id !== task.id || ref.task.role !== 'work' ||
      ref.kickoff || ref.request || ref.group || ref.worker || ref.scheduledRevision !== undefined) return undefined;
  if (ref.id === `bot-task-input:${task.id}` && ref.source?.kind === 'thread' && ref.source.threadId === task.sourceThreadId) {
    return { kind: 'task-brief', seq: event.seq, text: event.text };
  }
  const note = `bot-task-note:${task.id}:`;
  if (ref.source?.kind === 'owner' && typeof ref.id === 'string' && ref.id.startsWith(note) && ref.id.length > note.length) {
    return { kind: 'user', seq: event.seq, text: event.text };
  }
  return undefined;
}

// Never use tool titles (often commands or paths) or arbitrary provider/MCP
// names. Only recognized ordinary tools get a fixed display label.
const toolLabels = new Map([
  ['Bash', 'Run a command'], ['PowerShell', 'Run a command'], ['shell', 'Run a command'],
  ['Read', 'Read a file'], ['Write', 'Write a file'], ['Edit', 'Edit files'], ['MultiEdit', 'Edit files'],
  ['NotebookEdit', 'Edit files'], ['apply_patch', 'Edit files'], ['Glob', 'Find files'], ['LS', 'List files'],
  ['Grep', 'Search files'], ['WebFetch', 'Fetch a page'], ['WebSearch', 'Search the web'], ['web_search', 'Search the web'],
  ['Agent', 'Run an agent'], ['spawn_agent', 'Run an agent'],
]);

type PendingStep = { turnId: string | undefined; background: boolean; step: Step };

function project(log: EventLog, target: VerifiedTaskReader, from: number, to: number, throughSeq: number, showSteps: boolean): ReaderItem[] {
  const { task, thread } = target;
  const items: ReaderItem[] = [];
  const pending = new Map<string, PendingStep>();
  const settle = (event: PersistedEvent) => {
    if (event.type === 'turn.completed') {
      for (const [id, call] of pending) if (!call.background && call.turnId === event.turnId) pending.delete(id);
    } else if (event.type === 'tool.call') {
      // An ID reused by a newer call cannot settle the older call.
      pending.delete(event.itemId);
    } else if (event.type === 'tool.result' && typeof event.ok === 'boolean') {
      const call = pending.get(event.itemId);
      if (call && (call.background || call.turnId === event.turnId)) {
        call.step.ok = event.ok;
        pending.delete(event.itemId);
      }
    }
  };
  for (const event of readRange(log, thread, from, to)) {
    const text = taskText(event, task);
    if (text) items.push(text);
    if (!showSteps) continue;
    settle(event);
    if (event.type === 'tool.call' && typeof event.itemId === 'string' && event.itemId) {
      const label = toolLabels.get(event.name);
      if (label) {
        const step = { label };
        items.push({ kind: 'steps', seq: event.seq, tools: [step] });
        // The Codex adapter uses the original spawn_agent item ID even when
        // the result arrives after that turn and Runner stamps a new turn ID.
        pending.set(event.itemId, { turnId: event.turnId, background: event.name === 'spawn_agent', step });
      }
    }
  }
  // Place steps at call seq even if the result is on a newer page. A bounded
  // look-ahead avoids scanning an entire long turn for a call with no result.
  // Outside that window (or this snapshot) the status is unknown, not success.
  const lookThrough = Math.min(throughSeq, to + STEP_LOOKAHEAD);
  for (let start = to + 1; pending.size && start <= lookThrough; start += PAGE_SIZE) {
    for (const event of readRange(log, thread, start, Math.min(lookThrough, start + PAGE_SIZE - 1))) settle(event);
  }
  return items;
}

export async function readTaskReaderPage(store: ThreadStore, verify: Verify, request: Request): Promise<TaskReaderPage> {
  try {
    const { taskId, cursor, showSteps = false } = request;
    if (typeof taskId !== 'string' || !taskId || typeof showSteps !== 'boolean' ||
        (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 77))) throw refuse();
    const selected = await verify();
    if (!selected) throw refuse();
    const scope = binding(store.home, selected, taskId, showSteps);
    const older = cursor === undefined ? undefined : openCursor(cursor, scope);
    const log = store.log(selected.thread.id);
    const throughSeq = older?.throughSeq ?? log.lastSeq;
    if (!Number.isSafeInteger(throughSeq) || throughSeq < 0 || throughSeq > log.lastSeq) throw refuse();
    const visibilityEpoch = tag(scope, 'visibility').toString('base64url');
    const unchanged = cursor === undefined && request.known?.visibilityEpoch === visibilityEpoch &&
      request.known.throughSeq === throughSeq;
    const to = older ? older.beforeSeq - 1 : throughSeq;
    const from = Math.max(1, to - PAGE_SIZE + 1);
    const items = to && !unchanged ? project(log, selected, from, to, throughSeq, showSteps) : [];
    const current = await verify();
    if (!current || throughSeq > log.lastSeq || binding(store.home, current, taskId, showSteps) !== scope) throw refuse();
    return { items, throughSeq, cursor: from > 1 ? sealCursor(scope, throughSeq, from) : null,
      visibilityEpoch, ...(unchanged && { unchanged: true }) };
  } catch {
    // Don't reveal whether a different task existed, why a cursor stopped
    // working, or anything about disk paths/errors in the panel response.
    throw refuse();
  }
}

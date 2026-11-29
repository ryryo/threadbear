import type { PersistedEvent } from '../protocol.ts';
import type { Runner } from '../runner.ts';
import { cutOut, type ThreadRecord } from '../store.ts';
import type { KeptResult } from './handoff-result.ts';
import { requestEvidence, type InputEvidence } from './request-events.ts';
import type { SavedTask } from './task-journal.ts';
import type { RequestRow } from './request-state.ts';

function events(runner: Runner, threadId: string, kept = false): PersistedEvent[] | undefined {
  try {
    const log = kept ? runner.store.peerLog(threadId) : runner.store.log(threadId);
    const list = log.read(1, log.lastSeq);
    if (list.length !== log.lastSeq) return undefined;
    return list;
  } catch {
    return undefined;
  }
}

function matches(rec: ThreadRecord | undefined, row: RequestRow, reply: boolean): rec is ThreadRecord {
  const conversationId = reply ? row.sourceConversationId : row.targetConversationId;
  const botId = reply ? row.sourceBotId : row.targetBotId;
  return Boolean(rec && !rec.copied && rec.botLink?.conversationId === conversationId &&
    (botId === undefined || rec.botLink.botId === botId));
}

function recipient(runner: Runner, row: RequestRow, reply: boolean) {
  const threadId = reply ? row.sourceThreadId : row.targetThreadId;
  const state = runner.threads.get(threadId);
  return state && !state.rt.deleted && matches(state.rec, row, reply) ? state : undefined;
}

export class RequestThreadEvidence {
  private readonly runner: Runner;
  private readonly peerOwns?: (id: string) => boolean;

  constructor(runner: Runner, peerOwns?: (id: string) => boolean) {
    this.runner = runner;
    this.peerOwns = peerOwns;
  }

  private resultRecipient(row: RequestRow, rec: ThreadRecord | undefined, local: boolean): rec is ThreadRecord {
    return matches(rec, row, false) &&
      (local ? this.runner.privateBotOf(rec.id) : rec.privateBotId) === row.targetPrivateBotId;
  }

  input(row: RequestRow, children: readonly RequestRow[] = [], tasks: readonly SavedTask[] = []): InputEvidence {
    const st = recipient(this.runner, row, false);
    const id = row.targetThreadId;
    const kept = !st && !this.runner.threads.has(id) && this.peerOwns?.(id) === true;
    const rec = st?.rec ?? (kept ? this.runner.store.load(id) : undefined);
    const cancelled = row.state.status === 'cancelled';
    if (!matches(rec, row, false) || (kept && rec.privateBotId !== row.targetPrivateBotId) ||
        (cancelled && !this.resultRecipient(row, rec, !kept))) return { kind: 'waiting' };
    const journal = events(this.runner, id, kept);
    if (!journal) return { kind: kept ? 'waiting' : 'unknown' };
    // Check saved events before a stale queue snapshot; the existing Runner
    // flushes the authenticated input event before calling the CLI.
    const childIds = new Set(children.filter(child => child.sourceThreadId === row.targetThreadId &&
      (child.state.status === 'returned' || (child.state.status === 'abandoned' && child.state.notice === 'received'))).map(child => child.id));
    const taskIds = new Set(tasks.filter(task => 'outcome' in task.state && task.state.reply?.sent && task.sourceThreadId === row.targetThreadId).map(task => task.id));
    const waitsForChild = children.some(child => child.state.status === 'abandoned'
      ? child.state.notice === 'pending' : !['returned', 'failed', 'cancelled'].includes(child.state.status)) ||
      tasks.some(task => !('outcome' in task.state) || (task.state.reply && !task.state.reply.sent));
    const waitsForResult = rec.queue.some(input =>
      (input.botInput?.request?.role === 'result' && childIds.has(input.botInput.request.id)) ||
      (input.botInput?.task?.role === 'result' && taskIds.has(input.botInput.task.id)));
    if (waitsForChild || waitsForResult || (cancelled && (
      children.some(child => !childIds.has(child.id) || child.sourceConversationId !== row.targetConversationId ||
        child.sourceBotId !== row.targetBotId || child.sourcePrivateBotId !== row.targetPrivateBotId) ||
      tasks.some(task => !taskIds.has(task.id) || task.sourceConversationId !== row.targetConversationId ||
        task.botId !== row.targetBotId || task.privateBotId !== row.targetPrivateBotId)
    ))) return { kind: 'waiting' };
    // Use the same completion fold, but only retain a cancelled answer when
    // the exact input (and any continuation) can be proven. A queue entry
    // alone, or an authenticated input left marked withheld, is not enough.
    const authentic = (event: Extract<PersistedEvent, { type: 'user.message' }>) => {
      const ref = event.botInput;
      if (!ref || ref.conversationId !== row.targetConversationId || rec.interruptedMessages?.includes(event.seq)) return false;
      if (ref.request?.role === 'request') {
        return ref.id === `bot-input:${row.id}` && (row.sourceBotId === undefined ? ref.source.kind === 'owner'
          : ref.source.kind === 'thread' && ref.source.threadId === row.sourceThreadId);
      }
      if (ref.source.kind !== 'thread') return false;
      if (ref.request?.role === 'result') {
        const id = ref.request.id;
        return ref.id === `bot-reply:${id}` && ref.source.threadId === children.find(child => child.id === id)?.targetThreadId;
      }
      const id = ref.task?.id;
      return ref.id === `bot-task-reply:${id}` && ref.source.threadId === tasks.find(task => task.id === id)?.threadId;
    };
    const exact = cancelled ? { authentic, excluded: (seq: number) => cutOut(rec, seq) } : undefined;
    const evidence = requestEvidence(journal, row.id, st?.rt.turn?.turnId, childIds, taskIds, exact);
    if (kept && evidence.kind !== 'complete' && evidence.kind !== 'failed') return { kind: 'waiting' };
    if (evidence.kind !== 'missing') return evidence;
    const queued = rec.queue.find(entry => entry.botInput?.request?.id === row.id && entry.botInput.request.role === 'request');
    return queued ? { kind: 'queued', turnId: queued.turnId } : { kind: 'missing' };
  }

  reply(row: RequestRow, replyId: string): 'queued' | 'sent' | 'missing' | 'unknown' | 'blocked' {
    const st = recipient(this.runner, row, true);
    if (!st) return 'blocked';
    const journal = events(this.runner, st.rec.id);
    if (!journal) return 'unknown';
    if (journal.some(event => event.type === 'user.message' && event.botInput?.id === replyId &&
        event.botInput.request?.id === row.id && event.botInput.request.role === 'result')) return 'sent';
    return st.rec.queue.some(entry => entry.botInput?.id === replyId &&
      entry.botInput.request?.id === row.id && entry.botInput.request.role === 'result') ? 'queued' : 'missing';
  }

  resultReferenceAllowed(row: RequestRow, { threadId, seq }: KeptResult['source']): boolean {
    if (threadId !== row.targetThreadId) return false;
    const local = this.runner.threads.has(threadId);
    if (!local && !this.peerOwns?.(threadId)) return false;
    try {
      const rec = local ? recipient(this.runner, row, false)?.rec : this.runner.store.load(threadId);
      // An edit of an earlier input cuts through the answer as well. The
      // record can prove this even when the full event log is unavailable.
      return this.resultRecipient(row, rec, local) && !cutOut(rec, seq);
    } catch {
      return false;
    }
  }

  readResult({ threadId, seq }: KeptResult['source']): string | undefined {
    const local = this.runner.threads.has(threadId);
    if (!local && !this.peerOwns?.(threadId)) return undefined;
    try {
      const log = local ? this.runner.store.log(threadId) : this.runner.store.peerLog(threadId);
      const event = log.read(seq, seq)[0];
      return event?.seq === seq && event.type === 'assistant.text' ? event.text : undefined;
    } catch {
      return undefined;
    }
  }

  removeQueued(row: RequestRow): void {
    for (const reply of [false, true]) {
      const st = recipient(this.runner, row, reply);
      if (!st) continue;
      const queue = st.rec.queue.filter(item => item.botInput?.request?.id !== row.id);
      if (queue.length === st.rec.queue.length) continue;
      const before = st.rec.queue;
      st.rec.queue = queue;
      try {
        this.runner.store.save(st.rec);
      } catch (error) {
        st.rec.queue = before;
        throw error;
      }
      this.runner.markDirty(st);
    }
  }
}

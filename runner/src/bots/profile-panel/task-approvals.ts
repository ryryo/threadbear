import { z } from 'zod';
import { ErrorCode, LIMITS, RpcError, type PersistedEvent } from '../../protocol.ts';
import type { Runner } from '../../runner.ts';
import { readWholeToolApproval } from '../../runner/approvals.ts';
import type { TaskView } from './task-view.ts';

const refuse = () => new RpcError(ErrorCode.notAllowed, 'The Task approval is unavailable.');

// Only explicit input shapes the native approval payload renderer knows how
// to show whole. In particular, a Codex fileChange only lists its paths;
// neither a matching tool title nor an unrelated edit.diff proves its input.
const text = z.string().max(LIMITS.toolInputString).refine(value => value.isWellFormed());
const nonblank = text.refine(value => Boolean(value.trim()));
const inputs = new Map<string, z.ZodType>([
  ['Bash', z.strictObject({ command: nonblank, description: text.optional(), timeout: z.number().optional(),
    run_in_background: z.boolean().optional(), dangerouslyDisableSandbox: z.boolean().optional() })],
  ['Write', z.strictObject({ file_path: nonblank, content: text })],
  ['Edit', z.strictObject({ file_path: nonblank, old_string: text, new_string: text, replace_all: z.boolean().optional() })],
]);

export type TaskApprovalResponse = { taskId: string; threadId: string; approvalId: string; decision: 'allow' | 'deny' };
export type TaskApprovalCard = {
  taskId: string;
  taskTitle: string;
  sourceThreadId: string;
  sourceConversationId: string;
  threadId: string;
  cwd: string;
  // Projection of the real execution event, not a new event in the source
  // Thread. Deliberately omit Always, even when the execution card offers it.
  event: Omit<Extract<PersistedEvent, { type: 'approval.requested' }>, 'options'> & { options: ['allow', 'deny'] };
};
type TaskPrompt = { taskId: string; taskTitle: string; kind: 'question' | 'secret' | 'approval' };

type Target = ReturnType<TaskView['approvalTasks']>[number];

export function bindTaskApprovals({ view, runner }: { view: TaskView; runner: Runner }): {
  read(current: () => boolean): TaskApprovalCard[];
  inspect(current: () => boolean): { cards: TaskApprovalCard[]; prompts: TaskPrompt[] };
  open(taskId: string, current: () => boolean): { threadId: string };
  respond(request: TaskApprovalResponse, current: () => boolean): Record<string, never>;
} {
  const targets = (current: () => boolean, taskId?: string) => {
    try {
      if (!runner.stopping && !runner.draining) return view.approvalTasks(current, taskId);
    } catch {
      // Keep a missing or unverified selection indistinguishable to callers.
    }
    throw refuse();
  };

  function cards({ task, thread }: Target, approvalId?: string): TaskApprovalCard[] {
    const st = runner.threads.get(thread.id);
    if (!st || st.rec !== thread || thread.provider !== 'claude') return [];
    const pending = approvalId === undefined ? st.rt.approvals.values() : [st.rt.approvals.get(approvalId)];
    const result: TaskApprovalCard[] = [];
    for (const entry of pending) {
      if (!entry) continue;
      const event = readWholeToolApproval(runner, st, entry);
      if (!event || !inputs.get(event.name)?.safeParse(event.input).success ||
          !event.title.isWellFormed() || (event.reason !== undefined && !event.reason.isWellFormed())) continue;
      const { seq, ts, threadId, turnId, itemId, type, name, title, input, reason } = event;
      result.push({ taskId: task.id, taskTitle: task.title, sourceThreadId: task.sourceThreadId,
        sourceConversationId: task.sourceConversationId, threadId, cwd: thread.cwd,
        event: { seq, ts, threadId, turnId, itemId, type, approvalId: event.approvalId, name, title, input,
          ...(reason !== undefined && { reason }), options: ['allow', 'deny'] } });
    }
    return result;
  }

  function prompt({ task, thread }: Target, direct: TaskApprovalCard[]): TaskPrompt | undefined {
    const st = runner.threads.get(thread.id);
    if (!st || st.rec !== thread || thread.status !== 'waiting' || !st.rt.turn ||
        st.rt.turn.interruptRequested || st.rt.closing || st.rt.editing) return undefined;
    const directIds = new Set(direct.map(card => card.event.approvalId));
    for (const id of thread.pendingApprovals) {
      const pending = st.rt.approvals.get(id);
      if (!pending || directIds.has(id)) continue;
      const kind = pending.kind === 'secret' || pending.kind === 'question' ? pending.kind : 'approval';
      return { taskId: task.id, taskTitle: task.title, kind };
    }
    return undefined;
  }

  return {
    // The caller supplies the live Owner/selection fence, not a snapshot of it.
    // Ready means both verified Task scope and the exact visible persisted
    // request for the current pending tool; no authority is retained by read.
    read: current => targets(current).flatMap(target => cards(target)),
    inspect: current => {
      const visible: TaskApprovalCard[] = [];
      const prompts: TaskPrompt[] = [];
      for (const target of targets(current)) {
        const direct = cards(target);
        visible.push(...direct);
        const navigation = prompt(target, direct);
        if (navigation) prompts.push(navigation);
      }
      return { cards: visible, prompts };
    },
    open: (taskId, current) => {
      const target = targets(current, taskId)[0];
      if (!target || !prompt(target, cards(target))) throw refuse();
      return { threadId: target.thread.id };
    },
    respond: ({ taskId, threadId, approvalId, decision }, current) => {
      if (typeof taskId !== 'string' || typeof threadId !== 'string' || typeof approvalId !== 'string' ||
          (decision !== 'allow' && decision !== 'deny')) throw refuse();
      const target = targets(current, taskId).find(({ thread }) => thread.id === threadId);
      if (!target || !cards(target, approvalId).length) throw refuse();
      // No await, forwarding, or fallback between the live check and settlement.
      return runner.respondApproval({ threadId, approvalId, decision });
    },
  };
}

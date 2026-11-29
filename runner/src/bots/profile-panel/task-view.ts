import { z } from 'zod';
import type { Runner } from '../../runner.ts';
import type { ThreadRecord } from '../../store.ts';
import type { BotGroups } from '../groups.ts';
import type { BotRepository } from '../repository.ts';
import type { SavedTask } from '../task-journal.ts';
import type { BotTaskThreads } from '../task-threads.ts';
import { matchesTaskExecution, readTaskReaderPage } from './task-reader.ts';
import { ErrorCode, RpcError } from '../../protocol.ts';

const id = z.uuid();
export const taskPanelTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('conversation'), botId: id, conversationId: id, threadId: id }),
  z.strictObject({ kind: z.literal('group'), groupId: id }),
]);
type Target = z.infer<typeof taskPanelTarget>;
export const taskPageRequest = z.strictObject({ taskId: id, cursor: z.string().max(77).optional(), showSteps: z.boolean().optional(),
  known: z.strictObject({ visibilityEpoch: z.string().regex(/^[A-Za-z0-9_-]{43}$/), throughSeq: z.int().nonnegative() }).optional(),
}).refine(request => request.cursor === undefined || request.known === undefined);
export const taskSendRequest = z.strictObject({ taskId: id, text: z.string().trim().min(1).max(30_000), operationId: id });
export const taskStopRequest = z.strictObject({ taskId: id, expectedRevision: z.int().positive() });
const taskUnavailable = () => new RpcError(ErrorCode.notAllowed, 'The task reader is unavailable.');

type Options = {
  target: Target; runner: Runner; repo: BotRepository; tasks: BotTaskThreads; groups: () => BotGroups;
  peerOwns?: (id: string) => boolean;
};

function viewTask(task: SavedTask) {
  const { id, title, state, startedAt, updatedAt, group, revision } = task;
  return { id, title, revision, status: state.status, startedAt: Date.parse(startedAt), updatedAt: Date.parse(updatedAt),
    ...(group && { roomId: group.groupId }), ...('outcome' in state && { endedAt: Date.parse(updatedAt), summary: state.outcome.summary }) };
}

export function bindTaskView({ target, runner, repo, tasks, groups, peerOwns }: Options) {
  const local = (threadId: string) => {
    const st = runner.threads.get(threadId);
    return st && !st.rt.deleted && !st.rt.moving && !st.rec.copied && !st.rec.moved && !peerOwns?.(threadId) ? st.rec : undefined;
  };
  const execution = (task: SavedTask): ThreadRecord | undefined => {
    const rec = local(task.threadId);
    try { return rec && matchesTaskExecution(task, rec) && tasks.check(rec).id === task.id ? rec : undefined; }
    catch { return undefined; }
  };
  const selection = () => {
    if (target.kind === 'conversation') {
      const { botId, conversationId, threadId } = target;
      const rec = local(threadId);
      const link = rec?.botLink;
      if (!rec || !link || link.botId !== botId || link.conversationId !== conversationId || link.groupId || link.taskId || rec.botWorker ||
          !repo.matchesConversation(botId, conversationId, threadId)) return undefined;
      const bot = repo.get(botId);
      if (bot.archivedAt || bot.privacy?.moving || rec.privateBotId !== (bot.privacy ? bot.id : undefined)) return undefined;
      const rows = tasks.conversationTasks(botId, conversationId, threadId).filter(task => task.privateBotId === rec.privateBotId);
      return { rows, view: { targetId: threadId, bot: { id: bot.id, name: bot.name, sessionId: threadId, tasks: rows.map(viewTask) } } };
    }
    const { groupId } = target;
    const { store } = groups();
    const { group, threads } = store.get(groupId);
    if (group.archivedAt) return undefined;
    const members = group.memberIds.flatMap(botId => store.member(group, botId) ?? []);
    const memberIds = new Set(members.map(bot => bot.id));
    const rows = tasks.groupTasks(groupId).filter(task => {
      if (!memberIds.has(task.botId) || task.privateBotId) return false;
      const source = threads[task.botId];
      const rec = local(task.sourceThreadId);
      return source?.id === task.sourceConversationId && source.threadId === task.sourceThreadId &&
        rec?.botLink?.groupId === groupId && rec.botLink.botId === task.botId &&
        rec.botLink.conversationId === task.sourceConversationId && !rec.botLink.taskId && !rec.privateBotId;
    });
    return { rows, view: { targetId: groupId, room: { id: groupId, members: members.map(bot => bot.id) },
      roster: { byId: Object.fromEntries(members.map(bot => [bot.id, { id: bot.id, name: bot.name, tasks: rows.filter(task => task.botId === bot.id).map(viewTask) }])) } } };
  };
  const selectedTask = (taskId: string, current: () => boolean) => {
    const task = current() && selection()?.rows.find(row => row.id === taskId);
    const thread = task && execution(task);
    if (!task || !thread) throw taskUnavailable();
    return { task, thread };
  };
  return {
    view: () => selection()?.view,
    // Runner-only scope; never project these records into the CEF view or Reader.
    approvalTasks: (current: () => boolean, taskId?: string) => {
      const rows = current() && selection()?.rows;
      if (!rows) throw taskUnavailable();
      return rows.flatMap(task => {
        if ((taskId !== undefined && task.id !== taskId) || 'outcome' in task.state) return [];
        const source = local(task.sourceThreadId);
        const thread = execution(task);
        if (!source || source.archivedAt || source.handoff || source.botWorker || !thread ||
            thread.archivedAt || thread.handoff || thread.botWorker) return [];
        // Includes workspace ownership, Task stop / parent cancellation,
        // and the exact current Group round and call when applicable.
        if (tasks.queue(thread.id, { id: task.id, role: 'work' }) !== 'allow') return [];
        return [{ task, thread }];
      });
    },
    read: (request: z.infer<typeof taskPageRequest>, key: string, current: () => boolean) =>
      readTaskReaderPage(runner.store, () => {
        return { ...selectedTask(request.taskId, current), selectionKey: key };
      }, request),
    send: ({ taskId, text, operationId }: z.infer<typeof taskSendRequest>, current: () => boolean) => {
      selectedTask(taskId, current);
      return tasks.send(taskId, text, operationId);
    },
    stop: async ({ taskId, expectedRevision }: z.infer<typeof taskStopRequest>, current: () => boolean) => {
      const { task } = selectedTask(taskId, current);
      if (task.revision !== expectedRevision) throw new RpcError(ErrorCode.busy, 'The task changed before it was stopped.');
      const result = await tasks.cancel(taskId, expectedRevision);
      selectedTask(taskId, current);
      if (!result.saved) throw new RpcError(ErrorCode.busy, 'The task stopped, but the Runner could not save its status.');
      return result;
    },
  };
}

export type TaskView = ReturnType<typeof bindTaskView>;

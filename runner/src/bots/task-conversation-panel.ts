import { z } from 'zod';
import type { SavedTask } from './task-journal.ts';
import type { BotTaskThreads, ConversationTaskTarget } from './task-threads.ts';

const taskId = z.uuid();
export const taskPanelTarget = z.union([
  z.strictObject({ botId: z.uuid(), conversationId: z.uuid(), threadId: z.uuid() }),
  z.strictObject({ groupId: z.uuid() }),
]);
export const taskPanelAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list'), before: taskId.optional() }),
  z.strictObject({ action: z.literal('read'), taskId, beforeSeq: z.int().positive().optional(), showSteps: z.boolean() }),
  z.strictObject({ action: z.literal('send'), taskId, operationId: z.uuid(), text: z.string().trim().min(1).max(8000) }),
  z.strictObject({ action: z.literal('stop'), taskId, expectedRevision: z.int().positive() }),
  z.strictObject({ action: z.literal('answer'), taskId, approvalId: z.uuid(), decision: z.enum(['allow', 'deny']) }),
]);

type Subject = { id: string; name: string; members?: string[] };
type Bot = { id: string; name: string; color?: unknown };
type Action = z.infer<typeof taskPanelAction>;

export type TaskPanel = ReturnType<typeof taskConversationPanel>;

export function taskConversationPanel(service: BotTaskThreads, target: ConversationTaskTarget,
  subject: () => Subject | undefined, bot: (id: string) => Bot) {
  return {
    subject,
    async run(input: Action) {
      switch (input.action) {
        case 'list': {
          const { rows, more } = service.conversationTasks(target, input.before);
          const bots = new Map<string, Bot>();
          const approvals = rows.filter(task => !('outcome' in task.state)).flatMap(task => service.conversationTaskApprovals(target, task.id)
            .map(card => ({ ...card, botId: task.botId })));
          const waiting = new Set(approvals.map(card => card.taskId));
          const tasks = rows.map(task => {
            if (!bots.has(task.botId)) bots.set(task.botId, bot(task.botId));
            return publicTask(task, waiting.has(task.id));
          });
          return { subject: subject(), bots: [...bots.values()], tasks, approvals, more };
        }
        case 'read':
          return service.readConversationTask(target, input.taskId, input.beforeSeq, input.showSteps);
        case 'send':
          return service.sendConversationTask(target, input.taskId, input.text, input.operationId);
        case 'stop': {
          const result = await service.cancelConversationTask(target, input.taskId, input.expectedRevision);
          if (!result.saved) throw new Error('The task stopped, but its updated record could not be saved.');
          return { task: publicTask(service.get(input.taskId), false) };
        }
        case 'answer':
          return service.answerConversationTask(target, input.taskId, input.approvalId, input.decision);
      }
    },
  };
}

function publicTask(task: SavedTask, waiting: boolean) {
  const outcome = 'outcome' in task.state ? task.state.outcome : undefined;
  const status = waiting ? 'waiting_approval' : task.state.status;
  return {
    id: task.id, botId: task.botId, threadId: task.threadId, title: task.title, status, revision: task.revision,
    ...(task.originRequestId && { origin: 'bot-handoff' }),
    roomId: task.group?.groupId, startedAt: Date.parse(task.startedAt), updatedAt: Date.parse(task.updatedAt),
    endedAt: outcome ? Date.parse(task.updatedAt) : undefined,
    brief: task.briefPreview, summary: outcome?.summary,
  };
}

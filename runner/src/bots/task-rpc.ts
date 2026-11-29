import { z } from 'zod';
import { method } from './rpc.ts';
import { botOperationId } from './repository.ts';
import type { SavedTask } from './task-journal.ts';
import type { BotTaskThreads } from './task-threads.ts';

const projection = { localTaskDetails: z.boolean().optional() };
const id = z.object({ taskId: z.uuid(), ...projection });
const write = id.extend({ expectedRevision: z.int().positive() });
const start = z.object({
  threadId: z.uuid(), title: z.string().trim().min(1).max(200), brief: z.string().trim().min(1).max(30_000),
  folder: z.string().refine(path => path.trim().length > 0, 'Choose a task folder.').optional(), operationId: botOperationId, ...projection,
});
const brief = z.string().trim().min(1).max(30_000);

export function visibleTask(task: SavedTask, localTaskDetails?: boolean): SavedTask {
  if (localTaskDetails || !(task.localGroupFolder || task.localGroupTask)) return task;
  return { ...task, title: 'Group Task', briefPreview: '', fingerprint: '', folder: undefined, requestedFolder: undefined };
}

export function botTaskMethods(tasks: () => BotTaskThreads): Record<string, (input: Record<string, unknown>) => unknown> {
  return {
    'bots.tasks.start': method(start, async ({ threadId, localTaskDetails, ...draft }) => ({
      task: visibleTask(await tasks().start(threadId, draft, async () => 'full'), localTaskDetails),
    })),
    'bots.tasks.list': method(z.object({ botId: z.uuid(), before: z.uuid().optional(), ...projection }), ({ botId, before, localTaskDetails }) => {
      const result = tasks().list(botId, before);
      return { ...result, rows: result.rows.map(task => visibleTask(task, localTaskDetails)) };
    }),
    'bots.tasks.read': method(id, ({ taskId, localTaskDetails }) => {
      const result = tasks().taskResult(taskId);
      return { ...result, task: visibleTask(result.task, localTaskDetails) };
    }),
    'bots.tasks.send': method(id.extend({ text: brief, operationId: botOperationId }), ({ taskId, text, operationId }) => tasks().send(taskId, text, operationId)),
    'bots.tasks.cancel': method(write, ({ taskId, expectedRevision }) => tasks().cancel(taskId, expectedRevision)),
    'bots.tasks.retry': method(write.extend({ brief, operationId: botOperationId }), async ({ taskId, expectedRevision, brief, operationId, localTaskDetails }) => ({
      task: visibleTask(await tasks().retry(taskId, expectedRevision, brief, operationId), localTaskDetails),
    })),
  };
}

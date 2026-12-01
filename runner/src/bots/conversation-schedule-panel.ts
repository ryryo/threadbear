import { z } from 'zod';
import { ErrorCode, RpcError, type Schedule } from '../protocol.ts';
import type { Scheduler } from '../schedules.ts';

const id = z.uuid();
export const schedulePanelTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('conversation'), botId: id, conversationId: id, threadId: id }),
  z.strictObject({ kind: z.literal('group'), groupId: id }),
]);
const timing = {
  at: z.iso.datetime().optional(),
  cron: z.string().trim().min(1).max(256).optional(),
  timezone: z.string().trim().min(1).max(128).optional(),
};
const title = z.string().trim().min(1).max(120);
const text = z.string().trim().min(1).max(30_000);
const scheduleId = id;
const expectedUpdatedAt = z.iso.datetime();
export const schedulePanelAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('create'), ...timing, title, text }),
  z.strictObject({ action: z.literal('update'), scheduleId, expectedUpdatedAt, ...timing,
    title: title.optional(), text: text.optional(), paused: z.boolean().optional() }),
  z.strictObject({ action: z.literal('delete'), scheduleId, expectedUpdatedAt }),
  z.strictObject({ action: z.literal('run'), scheduleId }),
]);

type Target = z.infer<typeof schedulePanelTarget>;
type Action = z.infer<typeof schedulePanelAction>;
type ScheduleStore = Pick<Scheduler, 'botScheduleList' | 'find' | 'create' | 'update' | 'delete' | 'runNow'>;

function scheduleRow(row: Schedule, target: Target, name: string) {
  const { id, title, text, at, cron, timezone, paused, finishedAt, nextRunAt, updatedAt, runs, lastRun, runRequestedAt } = row;
  return {
    id, title, text, at, cron, timezone, paused, finishedAt, nextRunAt, updatedAt, runs, runRequestedAt, botTarget: target,
    botTargetLabel: name, lastRun: lastRun && { at: lastRun.at, outcome: lastRun.outcome, note: lastRun.note },
  };
}

export function conversationSchedulePanel(scheduler: ScheduleStore, target: Target, subject: () => { name: string } | undefined) {
  const belongs = ({ botTarget }: Schedule) => {
    if (target.kind === 'group') return botTarget?.kind === 'group' && botTarget.groupId === target.groupId;
    return botTarget?.kind === 'conversation' && botTarget.botId === target.botId &&
      botTarget.conversationId === target.conversationId && botTarget.threadId === target.threadId;
  };
  const find = (id: string) => {
    const row = scheduler.find(id);
    if (!belongs(row)) throw new RpcError(ErrorCode.scheduleNotFound, 'No reservation in this conversation.');
    return row;
  };
  return {
    subject,
    async run(input: Action) {
      const owner = subject();
      if (!owner) throw new RpcError(ErrorCode.notAllowed, 'Reopen the reservations for this conversation.');
      const view = (row: Schedule) => scheduleRow(row, target, owner.name);
      const { action } = input;
      switch (action) {
        case 'list':
          return { name: owner.name, target, schedules: scheduler.botScheduleList().filter(belongs).map(view) };
        case 'create': {
          const { action: _action, ...draft } = input;
          return { schedule: view(await scheduler.create({ ...draft, botTarget: target })) };
        }
        case 'update': {
          const { action: _action, expectedUpdatedAt, ...patch } = input;
          find(patch.scheduleId);
          return { schedule: view(await scheduler.update({ ...patch, botEdit: { expectedUpdatedAt } })) };
        }
        case 'delete': {
          const row = find(input.scheduleId);
          if (row.updatedAt !== input.expectedUpdatedAt) {
            throw new RpcError(ErrorCode.badParams, 'This Bot schedule changed. Reload it before saving.');
          }
          return scheduler.delete(row.id, undefined, { expectedUpdatedAt: input.expectedUpdatedAt });
        }
        case 'run': {
          const row = find(input.scheduleId);
          return { schedule: view((await scheduler.runNow(row.id, 'full', true)).schedule) };
        }
      }
    },
  };
}

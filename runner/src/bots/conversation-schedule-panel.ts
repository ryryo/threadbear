import { z } from 'zod';
import { ErrorCode, RpcError, type BotScheduleTarget, type Schedule } from '../protocol.ts';
import type { Scheduler } from '../schedules.ts';

import { botIntervalInput } from './schedule-rpc.ts';

const id = z.uuid();
const newDestination = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('newConversation'), botId: id }),
  z.strictObject({ kind: z.literal('group'), groupId: id }),
]);
const workspaceEdit = z.strictObject({ scheduleId: id, botId: id, conversationId: id, threadId: id });
export const schedulePanelTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('conversation'), botId: id, conversationId: id, threadId: id }),
  z.strictObject({ kind: z.literal('group'), groupId: id }),
  z.strictObject({ kind: z.literal('workspace'), editSchedule: workspaceEdit.optional() }),
]);
const timing = {
  botTiming: botIntervalInput.optional(),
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
  z.strictObject({ action: z.literal('create'), ...timing, title, text, botTarget: newDestination.optional() }),
  z.strictObject({ action: z.literal('update'), scheduleId, expectedUpdatedAt, ...timing,
    title: title.optional(), text: text.optional(), paused: z.boolean().optional() }),
  z.strictObject({ action: z.literal('delete'), scheduleId, expectedUpdatedAt }),
  z.strictObject({ action: z.literal('run'), scheduleId }),
]);

type Target = z.infer<typeof schedulePanelTarget>;
type Action = z.infer<typeof schedulePanelAction>;
type ScheduleStore = Pick<Scheduler, 'botScheduleList' | 'find' | 'create' | 'update' | 'delete' | 'runNow' | 'elapsedSchedulesAvailable'>;

type Destination = z.infer<typeof newDestination>;
type RosterItem = { id: string; name: string };
type WorkspaceScheduleCatalog = {
  bots: RosterItem[];
  rooms: RosterItem[];
  targets: (RosterItem & { botTarget: Destination })[];
};
type WorkspaceSchedules = { catalog: () => WorkspaceScheduleCatalog; label: (target: BotScheduleTarget) => string };

function scheduleRow(row: Schedule, target: BotScheduleTarget, name: string) {
  const { id, title, text, at, cron, timezone, botTiming, paused, finishedAt, nextRunAt, updatedAt, runs, lastRun, runRequestedAt } = row;
  return {
    id, title, text, at, cron, timezone, botTiming, paused, finishedAt, nextRunAt, updatedAt, runs, runRequestedAt, botTarget: target,
    botTargetLabel: name, lastRun: lastRun && { at: lastRun.at, outcome: lastRun.outcome, note: lastRun.note },
  };
}

export function conversationSchedulePanel(scheduler: ScheduleStore, target: Target,
  subject: () => { name: string } | undefined, workspace?: WorkspaceSchedules) {
  const belongs = ({ botTarget }: Schedule) => {
    if (target.kind === 'workspace') return botTarget !== undefined;
    if (target.kind === 'group') return botTarget?.kind === 'group' && botTarget.groupId === target.groupId;
    return botTarget?.kind === 'conversation' && botTarget.botId === target.botId &&
      botTarget.conversationId === target.conversationId && botTarget.threadId === target.threadId;
  };
  const requested = target.kind === 'workspace' ? target.editSchedule : undefined;
  const requestedRow = () => requested && scheduler.botScheduleList().find(row => row.id === requested.scheduleId &&
    row.botTarget?.kind === 'conversation' && row.botTarget.botId === requested.botId &&
    row.botTarget.conversationId === requested.conversationId && row.botTarget.threadId === requested.threadId);
  if (requested && !requestedRow()) {
    throw new RpcError(ErrorCode.scheduleNotFound, 'No Bot schedule in this conversation.');
  }
  const find = (id: string) => {
    if (target.kind === 'workspace') {
      const row = scheduler.botScheduleList().find(item => item.id === id);
      if (!row?.botTarget) throw new RpcError(ErrorCode.scheduleNotFound, 'No Bot schedule on this Runner.');
      return row;
    }
    const row = scheduler.find(id);
    if (!belongs(row)) throw new RpcError(ErrorCode.scheduleNotFound, 'No reservation in this conversation.');
    return row;
  };
  return {
    subject,
    async run(input: Action) {
      const owner = subject();
      if (!owner || (target.kind === 'workspace' && !workspace)) {
        throw new RpcError(ErrorCode.notAllowed, 'Reopen these Bot schedules.');
      }
      const view = (row: Schedule) => {
        if (!row.botTarget) throw new RpcError(ErrorCode.scheduleNotFound, 'No Bot schedule on this Runner.');
        return scheduleRow(row, row.botTarget, workspace ? workspace.label(row.botTarget) : owner.name);
      };
      const { action } = input;
      switch (action) {
        case 'list': {
          const edit = requestedRow();
          return { name: owner.name, target, supportsIntervals: scheduler.elapsedSchedulesAvailable(), schedules: scheduler.botScheduleList().filter(belongs).map(view),
            ...(workspace && { catalog: workspace.catalog() }), ...(requested && { editSchedule: edit ? view(edit) : null }) };
        }
        case 'create': {
          const { action: _action, botTarget, ...draft } = input;
          if (target.kind !== 'workspace') {
            if (botTarget) throw new RpcError(ErrorCode.badParams, 'Choose this conversation.');
            return { schedule: view(await scheduler.create({ ...draft, botTarget: target })) };
          }
          const selected = workspace?.catalog().targets.find(({ botTarget: candidate }) => candidate.kind === 'group'
            ? botTarget?.kind === 'group' && botTarget.groupId === candidate.groupId
            : botTarget?.kind === 'newConversation' && botTarget.botId === candidate.botId);
          if (!selected) throw new RpcError(ErrorCode.badParams, 'Choose a Bot or Group from this workspace.');
          return { schedule: view(await scheduler.create({ ...draft, botTarget: selected.botTarget })) };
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

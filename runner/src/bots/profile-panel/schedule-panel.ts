import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { ErrorCode, RpcError, type Schedule } from '../../protocol.ts';
import type { Scheduler } from '../../schedules.ts';
import { sameScheduleTarget } from './schedule-port/runner-adapter.mjs';

const id = z.uuid();
const target = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('conversation'), botId: id, conversationId: id, threadId: id }),
  z.strictObject({ kind: z.literal('group'), groupId: id }),
]);
export type SchedulePanelTarget = z.infer<typeof target>;
export const openSchedulePanelInput = z.strictObject({ scheduleTarget: target });
const empty = z.strictObject({});
const timing = {
  at: z.iso.datetime().optional(), cron: z.string().trim().min(1).max(256).optional(),
  timezone: z.string().trim().min(1).max(128).optional(), botTiming: z.unknown().optional(),
};
const title = z.string().trim().min(1).max(120);
const text = z.string().trim().min(1).max(30_000);
const createInput = z.strictObject({ ...timing, title, text });
const updateInput = z.strictObject({
  ...timing, scheduleId: id, expectedUpdatedAt: z.iso.datetime(), paused: z.boolean().optional(), title: title.optional(), text: text.optional(),
});
const identity = z.strictObject({ scheduleId: id });
const deleteInput = identity.extend({ expectedUpdatedAt: z.iso.datetime() });
const runInput = z.union([identity,
  identity.extend({ operationId: id, expectedUpdatedAt: z.iso.datetime() }),
]);
const route = '/api/schedule-panel/';
const leaseLifetime = 10 * 60_000;
const denied = 'Reopen Scheduled Tasks in Threadbear.';

function publicRow(row: Schedule, label: string) {
  const { id, title, text, at, cron, timezone, paused, finishedAt, nextRunAt, updatedAt, runs, lastRun, runRequestedAt, botTarget, botTiming } = row;
  return { id, title, text, at, cron, timezone, paused, finishedAt, nextRunAt, updatedAt, runs, runRequestedAt, botTarget, botTiming,
    botTargetLabel: label, lastRun: lastRun && { at: lastRun.at, outcome: lastRun.outcome, note: lastRun.note } };
}

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throw new RpcError(ErrorCode.badParams, 'Choose a valid change for the selected Scheduled Tasks.');
  return result.data;
}

/** Server-side scope. The body never carries a destination or a transport method. */
export function bindSchedulePanel(scheduler: Pick<Scheduler, 'botScheduleList' | 'create' | 'update' | 'delete' | 'runNow'>,
  selected: SchedulePanelTarget, currentName: () => string | undefined) {
  const scope = { ...selected };
  const belongs = (row: Schedule) => sameScheduleTarget(row.botTarget, scope);
  const rows = () => scheduler.botScheduleList().filter(belongs);
  const requireRow = (id: string) => {
    if (!rows().some(row => row.id === id)) throw new RpcError(ErrorCode.scheduleNotFound, 'No task in this selection.');
  };
  return {
    currentName,
    async perform(action: string, raw: unknown, name: string, authorize: () => void) {
      const project = (row: Schedule) => {
        if (!belongs(row)) throw new RpcError(ErrorCode.scheduleNotFound, 'No task in this selection.');
        return publicRow(row, name);
      };
      switch (action) {
        case 'list':
          parse(empty, raw);
          return { name, target: scope, schedules: rows().map(project) };
        case 'create':
          return { schedule: project(await scheduler.create({ ...parse(createInput, raw), botTarget: scope })) };
        case 'update': {
          const { expectedUpdatedAt, ...patch } = parse(updateInput, raw);
          requireRow(patch.scheduleId);
          return { schedule: project(await scheduler.update({ ...patch, botEdit: { expectedUpdatedAt } }, () => {
            authorize();
            requireRow(patch.scheduleId);
          })) };
        }
        case 'delete': {
          const { scheduleId, expectedUpdatedAt } = parse(deleteInput, raw);
          requireRow(scheduleId);
          await scheduler.delete(scheduleId, true, { expectedUpdatedAt, authorize: () => {
            authorize();
            requireRow(scheduleId);
          } });
          return {};
        }
        case 'run': {
          const input = parse(runInput, raw);
          const { scheduleId } = input;
          requireRow(scheduleId);
          const run = 'operationId' in input ? {
            operationId: input.operationId, expectedUpdatedAt: input.expectedUpdatedAt, target: scope,
          } : undefined;
          return { schedule: project((await scheduler.runNow(scheduleId, 'full', true, run)).schedule) };
        }
      }
      return undefined;
    },
  };
}
export type SchedulePanel = ReturnType<typeof bindSchedulePanel>;
type Lease = { id: string; expires: number; connected: () => boolean; panel: SchedulePanel };
class Closed extends Error {}

export class SchedulePanelLease {
  private lease?: Lease;

  constructor(privateNow: () => number) { this.now = privateNow; }
  private readonly now: () => number;

  open(origin: string, panel: SchedulePanel, connected: () => boolean) {
    if (!connected() || panel.currentName() === undefined) throw new RpcError(ErrorCode.notAllowed, denied);
    const id = randomBytes(32).toString('hex');
    this.lease = { id, expires: this.now() + leaseLifetime, connected, panel };
    return { id, url: `${origin}/schedule-panel#${id}` };
  }

  close(id?: string) {
    if (id === undefined || this.lease?.id === id) this.lease = undefined;
  }

  async serve(req: IncomingMessage, res: ServerResponse, origin: string | undefined,
    json: (res: ServerResponse, status: number, body: object) => void,
    body: (req: IncomingMessage, limit: number) => Promise<unknown>) {
    const lease = this.lease;
    if (!lease || req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-threadbear-schedule'] !== lease.id) {
      return json(res, 403, { error: denied });
    }
    const authorize = () => {
      if (this.lease !== lease) throw new Closed(denied);
      const name = lease.expires > this.now() && lease.connected() ? lease.panel.currentName() : undefined;
      if (name !== undefined) return name;
      this.close(lease.id);
      throw new Closed(denied);
    };
    try {
      authorize();
      const raw = await body(req, 128 * 1024);
      const name = authorize();
      const result = await lease.panel.perform(req.url?.slice(route.length) ?? '', raw, name, authorize);
      authorize();
      if (result === undefined) return json(res, 404, { error: 'There is no such Scheduled Tasks operation.' });
      return json(res, 200, result);
    } catch (error) {
      if (error instanceof Closed) return json(res, 403, { error: denied });
      if (error instanceof RpcError) {
        const status = error.code === ErrorCode.scheduleNotFound ? 404 : error.code === ErrorCode.badParams ? 400 : 409;
        return json(res, status, { error: error.message });
      }
      return json(res, 409, { error: 'The Runner could not finish this Scheduled Tasks request. Check the list before trying again.' });
    }
  }
}

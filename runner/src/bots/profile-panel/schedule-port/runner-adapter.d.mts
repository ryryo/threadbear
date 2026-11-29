import type { BotScheduleTarget, Schedule } from '../../../protocol.ts';
import type { BotTiming } from '../../ported/schedule-timing.js';

export type TaskTiming =
  | { kind: 'at'; at: string }
  | { kind: 'daily'; time: string; timeZone?: string }
  | { kind: 'weekly'; time: string; weekdays: readonly number[]; timeZone?: string }
  | { kind: 'every'; minutes: number }
  | { kind: 'cron'; expression: string; timeZone?: string };
export type TaskTimingView = {
  kind: TaskTiming['kind'] | 'after' | 'rrule';
  scheduledAt?: string;
  onceAt?: string;
  time?: string;
  timeZone?: string;
  weekdays?: readonly number[];
  everySeconds?: number;
  expression?: string;
  exactTiming?: true;
};
export type Task = TaskTimingView & {
  id: string;
  title: string;
  prompt: string;
  status: 'active' | 'paused' | 'ended' | 'inactive';
  state?: 'scheduled' | 'overdue' | 'paused' | 'finished';
  updatedAt: string;
  botTarget: BotScheduleTarget;
  botId?: string;
  roomId?: string;
  targetLabel?: string;
  runs?: number;
  runRequestedAt?: string;
  lastRun?: Pick<NonNullable<Schedule['lastRun']>, 'at' | 'outcome' | 'note'>;
};
export type Catalog = { available: boolean; canPause?: boolean; tasks: readonly Task[] };
export type TaskPatch = { title?: string; prompt?: string; when?: TaskTiming };
export type ScheduleActions = {
  schedules: () => Promise<Catalog>;
  scheduleCreate?: (input: { target: BotScheduleTarget; title: string; prompt: string; when: TaskTiming }) => Promise<Task>;
  scheduleUpdate?: (task: Task, patch: TaskPatch) => Promise<Task>;
  schedulePause?: (task: Task, active: boolean) => Promise<Task>;
  scheduleDelete?: (task: Task) => Promise<unknown>;
  scheduleRun?: (task: Task) => Promise<Task>;
  openSettings?: (page: 'schedules', start: string) => void;
  openAvailability?: () => void;
};
export type RunnerScheduleRow = Pick<Schedule, 'id' | 'title' | 'text' | 'at' | 'cron' | 'timezone' | 'paused' | 'finishedAt' | 'nextRunAt' | 'updatedAt' | 'runs' | 'lastRun' | 'runRequestedAt' | 'botTarget' | 'botTiming'> & { botTargetLabel?: string };
type RunnerTiming = { at: string } | { cron: string; timezone?: string } | { botTiming: BotTiming };
type Identity = { scheduleId: string };
type Result = { schedule: RunnerScheduleRow };
export type RunnerSchedulePorts = {
  list: () => Promise<{ schedules: readonly RunnerScheduleRow[] }>;
  create?: (input: RunnerTiming & { title: string; text: string; botTarget: BotScheduleTarget }) => Promise<Result>;
  update?: (input: Identity & { expectedUpdatedAt: string; paused?: boolean; title?: string; text?: string; at?: string; cron?: string; timezone?: string; botTiming?: BotTiming }) => Promise<Result>;
  remove?: (input: Identity & { expectedUpdatedAt: string }) => Promise<unknown>;
  run?: (input: Identity | (Identity & { operationId: string; expectedUpdatedAt: string })) => Promise<Result>;
  openSettings?: ScheduleActions['openSettings'];
};
export function runnerTiming(when: Extract<TaskTiming, { kind: 'cron' }>, now?: number): { cron: string; timezone?: string };
export function runnerTiming(when: Extract<TaskTiming, { kind: 'daily' | 'weekly' | 'every' }>, now?: number): { botTiming: BotTiming };
export function runnerTiming(when: Extract<TaskTiming, { kind: 'at' }>, now?: number): { at: string };
export function runnerTiming(when: TaskTiming, now?: number): RunnerTiming;
export function sameScheduleTarget(a?: BotScheduleTarget, b?: BotScheduleTarget): boolean;
export function toScheduleTask(row: RunnerScheduleRow): Task | undefined;
export function createRunnerScheduleActions(ports: RunnerSchedulePorts, options?: {
  timing?: (when: TaskTiming, now: number) => RunnerTiming;
  project?: (row: RunnerScheduleRow) => Task | undefined;
  isConflict?: (error: unknown) => boolean;
  now?: () => number;
  makeRunOperationId?: () => string;
  isRunRejected?: (error: unknown) => boolean;
}): ScheduleActions;

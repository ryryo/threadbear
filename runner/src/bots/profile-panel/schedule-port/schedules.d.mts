import type { BotScheduleTarget } from '../../../protocol.ts';
import type { ScheduleActions, Task, TaskTimingView } from './runner-adapter.mjs';

export const SCHEDULE_CSS: string;
export type TargetOption = { id: string; name: string; botTarget: BotScheduleTarget };
type Named = { id: string; name: string };
type Roster = { bots: readonly Named[]; rooms: readonly Named[]; byId?: Record<string, Named>; roomsById?: Record<string, Named> };
type Scoped = { actions: ScheduleActions; targets?: readonly TargetOption[]; start?: string; scope?: BotScheduleTarget };
type Mutation = (id: string | null, perform: () => Promise<Task | null>) => Promise<Task | null>;
type Label = (key: string, params?: Record<string, string | number>) => string;
// Structural bridge to the panel's React instance; import no new package here.
type ReactView = {
  createElement: (...args: any[]) => any;
  Fragment: unknown;
  useEffect: (run: () => void | (() => void), deps: readonly unknown[]) => void;
  useRef: <T>(initial: T) => { current: T };
  useState: <T>(initial: T | (() => T)) => [T, (next: T | ((current: T) => T)) => void];
};
export function createScheduleViews(deps: {
  React: ReactView;
  BotAvatar?: unknown; RoomAvatar?: unknown; ClockIcon?: unknown; PauseIcon?: unknown;
  PlusIcon?: unknown; ResumeIcon?: unknown; TrashIcon?: unknown; Segmented?: unknown;
  t?: Label; dateLocale?: () => string; hostText?: (text: string) => string;
  tip?: (title: string) => Record<string, unknown>; localZone?: () => string; now?: () => number;
}): {
  BotSchedules(props: Scoped & { bot: Named; roster: Roster }): any;
  SchedulesPage(props: Scoped & { roster: Roster }): any;
  ScheduleSummary(props: Scoped & { bot: Named }): any;
  TaskRow(props: {
    task: Task; actions: ScheduleActions; roster: Roster; canPause?: boolean; showBot?: boolean; targetLabel?: string;
    onEdit?: (task: Task) => void; onView?: (task: Task | null) => void; onRefresh?: () => unknown; mutate?: Mutation;
  }): any;
  TaskForm(props: {
    targets: readonly TargetOption[]; actions: ScheduleActions; start?: string; task?: Task; latestTask?: Task | null;
    onDone: (task: Task) => void; onCancel: () => void; onFailure?: () => unknown; mutate?: Mutation;
  }): any;
  timingText(task: TaskTimingView): string;
  nextText(task: Pick<Task, 'scheduledAt' | 'status' | 'state'>): string;
};

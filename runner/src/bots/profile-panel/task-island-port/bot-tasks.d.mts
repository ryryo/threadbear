import type { ReactElement, ReactNode } from 'react';

export type Task = {
  id: string; title: string; status: string; roomId?: string; startedAt?: number; updatedAt?: number;
  endedAt?: number; summary?: string; brief?: string; error?: string; origin?: string;
};
export type Bot = { id: string; name: string; sessionId?: string; color?: string; tasks?: readonly (Task | null)[] };
export type Room = { id: string; sessionId?: string; members?: readonly string[] };
export type Roster = { byId?: Record<string, Bot | undefined>; prefs?: { enterToSend?: boolean } };
type Entry = { id: string; bot?: Bot; at?: number };
export type Approval = Entry & (
  | { kind: 'tool'; approval: { id: string; taskId?: string; taskTitle?: string; detail?: { text?: string; code?: string }; tool?: string; reason?: string } }
  | { kind: 'computer-app'; ask: { id: string; appName: string } }
);
export type ReaderItem = {
  kind: string; seq?: number; sessionId?: string; name?: string; text?: string;
  tools?: readonly { name?: string; label?: string; ok?: boolean }[];
};
export type ReaderPage = { items: readonly ReaderItem[]; cursor?: string | null; sessionId?: string; visibilityEpoch?: string;
  throughSeq?: number; unchanged?: true };
export type ActionPorts = {
  toggleTaskDeck?: (targetId: string) => void;
  openTaskDeck?: (targetId: string) => void;
  closeTaskDeck?: () => void;
  openTask?: (subjectId: string, botId: string, taskId: string) => void;
  closeTask?: () => void;
  sendTask?: (botId: string, taskId: string, text: string) => unknown;
  stopTask?: (botId: string, taskId: string) => unknown;
  answerApproval?: (approvalId: string, choice: 'allow' | 'reject') => unknown;
  computerAppAnswer?: (askId: string, choice: 'deny' | 'once' | 'always') => unknown;
  readTask?: (botId: string, taskId: string, cursor: string | undefined, showSteps: boolean,
    known?: { visibilityEpoch: string; throughSeq: number }) => ReaderPage | Promise<ReaderPage>;
};
type Scope = { bot?: Bot; room?: Room; roster?: Roster };
type Translate = (key: string, params?: Record<string, string | number>) => string;
type Deck = Scope & { approvals?: readonly Approval[]; focusTaskId?: string | null };
type Panel = Deck & { targetId: string; actions: ActionPorts };
type ScopedTask = Task & { bot: Bot; botId: string };
export const ACTIVE_TASK_STATUSES: ReadonlySet<string>;
export function isActiveTask(task?: Task | null): boolean;
export function tasksForChat(scope: Scope): ScopedTask[];
export function taskCountsOf(scope: Scope): { active: number; waitingApproval: number; total: number };
export function taskDeckItems(scope: Deck & { t?: Translate }): ({ key: string; bot?: Bot; title: string; at?: number } & (
  { kind: 'approval'; approvalItem: Approval; task?: ScopedTask } | { kind: 'task'; task: ScopedTask }
))[];
export function taskStatusLabel(status?: string, t?: Translate): string;
export function taskOriginLabel(origin?: string, t?: Translate): string;
export function TaskIslandPod(props: Panel & { tasks?: readonly Task[]; open?: boolean }): ReactElement | null;
export function TaskIslandPanel(props: Panel): ReactElement | null;
export function TaskReaderView(props: { bot?: Bot; task?: Task; actions: ActionPorts }): ReactElement | null;
export function TaskIslandLocale(props: { locale?: string; translate?: Translate; hostText?: (message: string) => string; children?: ReactNode }): ReactElement;
export const TASKS_CSS: string;

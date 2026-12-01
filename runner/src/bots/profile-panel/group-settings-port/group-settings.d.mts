import type { ReactElement } from 'react';

export type GroupMode = 'admin' | 'everyone';
export type GroupCeiling = 'plan' | 'ask' | 'auto' | 'full';
export type GroupMember = { id: string; name: string; color?: unknown; avatar?: unknown };
export type Room = {
  id: string; revision: number; name: string; named: boolean; notice: string;
  members: string[]; admin: string | null; mode: GroupMode; workFolder?: string | null;
  pinned: boolean; hidden: boolean; ceiling?: GroupCeiling; autoMemory?: boolean;
};
export type Roster = {
  bots: GroupMember[]; byId: Record<string, GroupMember>; mainBotIds?: string[]; memory?: boolean;
};
export type GroupSettingsSnapshot = { room: Room; roster: Roster; adminOptional: boolean; canSetFlags?: boolean };
export type GroupSettingsChanges =
  | { name: string } | { notice: string } | { mode: GroupMode } | { workFolder: null }
  | { admin: string | null } | { add: [string] } | { remove: [string] }
  | { pinned: boolean } | { hidden: boolean } | { ceiling: GroupCeiling } | { autoMemory: boolean };
type Awaitable<T> = T | Promise<T>;
type Rejection = { status: 'rejected'; message: string; snapshot?: GroupSettingsSnapshot };
type Revision = { expectedRevision: number };
export type GroupSettingsActions = {
  save?: (command: Revision & { changes: GroupSettingsChanges }) => Awaitable<{ status: 'saved'; snapshot: GroupSettingsSnapshot } | Rejection>;
  archive?: (command: Revision) => Awaitable<{ status: 'archived' } | Rejection>;
  onArchived?: () => Awaitable<void>;
  pickFolder?: (command: Revision) => Awaitable<
    { status: 'saved'; snapshot: GroupSettingsSnapshot } | { status: 'cancelled' } | Rejection
  >;
  memoryCount?: () => Awaitable<number>;
  openMemory?: () => Awaitable<void>;
  openMember?: (id: string) => Awaitable<void>;
};
type Translate = (key: string, fields?: Record<string, string | number>) => string;
export const GROUP_SETTINGS_CSS: string;
export const ROOM_MODES: readonly (readonly [GroupMode, string, string])[];
export function groupSettingsText(language?: 'en' | 'ja'): Translate;
export function shownMode(room: Room, roster: Roster): GroupMode;
export function GroupSettingsPanel(props: {
  initial: GroupSettingsSnapshot; actions: GroupSettingsActions;
  language?: 'en' | 'ja'; t?: Translate; memoryRefresh?: number;
}): ReactElement;
export function GroupMemoryRow(props: {
  room: Pick<Room, 'id' | 'name'>; memoryCount?: GroupSettingsActions['memoryCount'];
  open: () => Awaitable<void>; busy?: boolean; refresh?: number; t: Translate;
}): ReactElement;

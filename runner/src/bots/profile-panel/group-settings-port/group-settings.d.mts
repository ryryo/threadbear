import type { ReactElement } from 'react';

export type GroupMode = 'admin' | 'everyone';
export type GroupFolder = { ref: string; label: string };
export type GroupMember = { id: string; name: string; avatar?: object };
export type Room = {
  id: string; revision: number; name: string; named: boolean; notice: string;
  members: string[]; admin: string | null; mode: GroupMode; folder?: GroupFolder | null;
  pinned: boolean; hidden: boolean; permission?: string;
};
export type Roster = {
  bots: GroupMember[]; byId: Record<string, GroupMember>; mainBotIds?: string[]; memory?: boolean;
  permissions?: { defaultPreset?: string; options: { value: string; name: string; description?: string }[] };
};
export type GroupSettingsSnapshot = { room: Room; roster: Roster; adminOptional: boolean; nativeFolder?: true };
export type GroupSettingsChanges =
  | { name: string } | { notice: string } | { mode: GroupMode } | { folderRef: string | null }
  | { admin: string | null } | { add: [string] } | { remove: [string] }
  | { pinned: boolean } | { hidden: boolean } | { permission: string | null };
type Awaitable<T> = T | Promise<T>;
type Rejection = { status: 'rejected'; message: string; snapshot?: GroupSettingsSnapshot };
type Revision = { expectedRevision: number };
export type GroupSettingsActions = {
  save?: (command: Revision & { changes: GroupSettingsChanges }) => Awaitable<{ status: 'saved'; snapshot: GroupSettingsSnapshot } | Rejection>;
  editMembership?: boolean;
  archive?: (command: Revision) => Awaitable<{ status: 'archived' } | Rejection>;
  onArchived?: () => Awaitable<void>;
  folders?: () => Awaitable<GroupFolder[]>;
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
  language?: 'en' | 'ja'; t?: Translate; memoryRefresh?: number; permissionNote?: string;
}): ReactElement | null;
export function GroupMemoryRow(props: {
  room: Pick<Room, 'id' | 'name'>; memoryCount?: GroupSettingsActions['memoryCount'];
  open: () => Awaitable<void>; busy?: boolean; refresh?: number; t: Translate;
}): ReactElement | null;

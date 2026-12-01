import { z } from 'zod';
import { PERMISSION_MODES } from '../protocol.ts';
import type { GroupSettingsSnapshot } from './profile-panel/group-settings-port/group-settings.mjs';

const id = z.uuid();
export const groupPanelTarget = z.strictObject({ groupId: id, details: z.boolean().optional() });
const changes = z.union([
  z.strictObject({ name: z.string().trim().max(120) }),
  z.strictObject({ notice: z.string().trim().max(2000) }),
  z.strictObject({ mode: z.enum(['admin', 'everyone']) }),
  z.strictObject({ workFolder: z.null() }),
  z.strictObject({ admin: id.nullable() }),
  z.strictObject({ add: z.tuple([id]) }),
  z.strictObject({ remove: z.tuple([id]) }),
  z.strictObject({ pinned: z.boolean() }),
  z.strictObject({ hidden: z.boolean() }),
  z.strictObject({ ceiling: z.enum(PERMISSION_MODES) }),
  z.strictObject({ autoMemory: z.boolean() }),
]);
export const groupPanelRevision = z.strictObject({ expectedRevision: z.int().positive() });
export const groupPanelEdit = groupPanelRevision.extend({ changes });
export const groupPanelDestination = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('member'), memberId: id }),
  z.strictObject({ action: z.literal('memory') }),
]);
type Navigation = z.infer<typeof groupPanelDestination> | { action: 'archived' };
export type GroupPanelNavigation = Navigation & { id: string; groupId: string };
export type GroupPanelFolderRequest = { id: string; groupId: string; requestId: string; purpose: 'work' };
export type GroupPanelConnection = {
  owner: symbol;
  folder: (request: GroupPanelFolderRequest) => void;
  navigate: (request: GroupPanelNavigation) => void;
};
export type GroupDetails = {
  todos: { id: string; text: string; done: boolean }[];
  activity: { memberId: string; state: 'waiting' | 'speaking' | 'done' | 'failed' | 'stopped' }[];
  tasks: { id: string; title: string; status: string }[];
};
export type GroupPanelSnapshot = GroupSettingsSnapshot & {
  canSetFlags: boolean;
  detail: GroupDetails;
};
export type GroupPanelPorts = {
  read: () => GroupPanelSnapshot | undefined;
  write: (revision: number, change: z.infer<typeof changes>) => Promise<void>;
  pick: (revision: number, folder: string) => Promise<void>;
  archive: (revision: number) => Promise<void>;
};

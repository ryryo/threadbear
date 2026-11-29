import type { FunctionReturnType } from 'convex/server';
import type { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { sameGroup, type GroupLocator } from './route-path.ts';

type Detail = FunctionReturnType<typeof api.phone.groupDetail>;
type Ready = Extract<Detail, { status: 'ready' }>;
type Group = Ready['group'];
export type GroupMemory = NonNullable<Ready['memory']>;
export type GroupCommand = FunctionReturnType<typeof api.phone.command>;
const groupStatuses = new Set(['idle', 'running', 'finalizing', 'done', 'stopped']);

export function groupCapability(me: { groupDetail?: unknown } | undefined): 'checking' | 'legacy' | 'paired' | 'unavailable' {
  if (!me) return 'checking';
  if (!Object.hasOwn(me, 'groupDetail')) return 'legacy';
  return me.groupDetail === 1 ? 'paired' : 'unavailable';
}

export function resolveGroupDetail(reply: Detail | undefined, locator: GroupLocator, requestId: string, expired: boolean):
  { status: 'waiting' | 'unavailable' } | { status: 'ready'; group: Group; memory?: GroupMemory } {
  if (!reply || reply.requestId !== requestId) return { status: 'waiting' };
  if (reply.status !== 'ready' || expired || !sameGroup(reply, locator) || reply.group?.id !== locator.groupId ||
      typeof reply.group.title !== 'string' || !groupStatuses.has(reply.group.status) ||
      !Number.isSafeInteger(reply.group.queued) || reply.group.queued < 0 || !validGroupEvents(reply.group.events) ||
      !Number.isFinite(reply.checkedAt) || reply.checkedAt <= 0 || !Number.isFinite(reply.expiresAt) || reply.expiresAt <= reply.checkedAt) {
    return { status: 'unavailable' };
  }
  const memory = reply.memory?.scope === 'group' && reply.memory.scopeId === locator.groupId ? reply.memory : undefined;
  return { status: 'ready', group: reply.group, memory };
}

function validGroupEvents(events: Group['events']): boolean {
  if (!Array.isArray(events) || events.length > 20) return false;
  const ids = new Set<string>();
  for (const row of events) {
    if (typeof row?.id !== 'string' || !row.id || typeof row.text !== 'string' || ids.has(row.id)) return false;
    ids.add(row.id);
  }
  return true;
}

export function groupPostProgress(reply: GroupCommand | undefined, events: Group['events']):
  { state: 'waiting' | 'unknown' | 'failed' } | { state: 'saved'; eventId: string; mirrored: boolean } {
  if (!reply || reply.state === 'pending' || reply.state === 'taken') return { state: 'waiting' };
  if (reply.state === 'failed') return { state: reply.delivery === 'not-delivered' ? 'failed' : 'unknown' };
  if (reply.state !== 'done') return { state: 'unknown' };
  const receipt = reply.result as { outcome?: unknown; eventId?: unknown } | undefined;
  if (receipt?.outcome !== 'saved' || typeof receipt.eventId !== 'string' || !receipt.eventId ||
      receipt.eventId.length > 128 || receipt.eventId.trim() !== receipt.eventId) return { state: 'unknown' };
  return { state: 'saved', eventId: receipt.eventId, mirrored: events.some(event => event.id === receipt.eventId) };
}

export type GroupDraft = { operationId: string; text: string; submitted: boolean; commandId?: Id<'commands'>; priorMayHaveSaved?: true };

export function groupDraftKey({ runnerId, workspaceId, epoch, groupId }: GroupLocator, pairing: string): string {
  return `group-post-draft:${JSON.stringify([pairing, runnerId, workspaceId, epoch, groupId])}`;
}

export function readGroupDraft(value: unknown): GroupDraft | null {
  if (!value || typeof value !== 'object') return null;
  const draft = value as { operationId?: unknown; text?: unknown; submitted?: unknown; commandId?: unknown; priorMayHaveSaved?: unknown };
  if (typeof draft.operationId !== 'string' || !draft.operationId || draft.operationId.length > 128 ||
      (draft.commandId !== undefined && (typeof draft.commandId !== 'string' || !draft.commandId))) return null;
  const { text } = draft;
  if (typeof text !== 'string' || text.length > 30_000) return null;
  return { operationId: draft.operationId, text, submitted: Boolean(draft.commandId || draft.submitted),
    ...(draft.priorMayHaveSaved === true && { priorMayHaveSaved: true }),
    ...(draft.commandId && { commandId: draft.commandId as Id<'commands'> }) };
}

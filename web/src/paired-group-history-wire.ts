import type { ConvexReactClient } from 'convex/react';
import { ConvexError } from 'convex/values';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { GroupLocator } from './route-path';
import type { PairedGroupHistoryFailure, PairedGroupHistoryPage } from './paired-group-history-state';

export type HistoryTicket = Id<'pairedGroupHistoryTickets'>;
export type HistoryRow = { id: string; seq: number; at: string } & (
  { kind: 'owner' | 'scheduled'; text: string } |
  { kind: 'member'; memberId: string; text: string } |
  { kind: 'stopped' }
);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const shape = /^[a-z][\w-]{0,31}$/;
const color = /^(?:[a-z][a-z0-9-]{0,31}|#[0-9a-fA-F]{6})$/;
const statuses = new Set(['idle', 'running', 'finalizing', 'done', 'stopped']);
const record = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const text = (value: unknown, length: number): value is string => typeof value === 'string' && value.length <= length && !/[\uD800-\uDFFF]/u.test(value);
const isId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);
export const isTicket = (value: unknown): value is HistoryTicket => typeof value === 'string' && value.length > 0 && value.length <= 128;
export const frame = record;

export function decodeHistoryPage(value: unknown, locator: GroupLocator, ticket: HistoryTicket):
  { page: PairedGroupHistoryPage<HistoryRow>; members: string } | null {
  const result = record(value);
  const page = record(result?.page);
  const info = record(page?.info);
  if (result?.state !== 'ready' || !page || 'older' in page || !info || info.id !== locator.groupId ||
      !text(info.title, 120) || typeof info.status !== 'string' || !statuses.has(info.status) ||
      !Number.isSafeInteger(info.queued) || Number(info.queued) < 0 ||
      (info.mode !== 'admin' && info.mode !== 'everyone') || (info.notice !== undefined && !text(info.notice, 2000)) ||
      !Array.isArray(info.members) || info.members.length < 1 || info.members.length > 12 ||
      !Array.isArray(page.events) || page.events.length > 20 || !Number.isSafeInteger(page.through) || Number(page.through) < 0 ||
      (result.older !== undefined && (result.older !== ticket || !page.events.length)) ||
      new TextEncoder().encode(JSON.stringify(result)).length > 64 * 1024) return null;
  const members = new Set<string>();
  for (const value of info.members) {
    const bot = record(value);
    if (!bot || !isId(bot.id) || members.has(bot.id) || !text(bot.name, 120) || !text(bot.role, 120) ||
        (bot.shape !== undefined && (typeof bot.shape !== 'string' || !shape.test(bot.shape))) ||
        (bot.color !== undefined && (typeof bot.color !== 'string' || !color.test(bot.color)))) return null;
    members.add(bot.id);
  }
  if (info.adminId === null ? info.mode !== 'everyone' : !isId(info.adminId) || !members.has(info.adminId)) return null;
  const events: HistoryRow[] = [];
  const through = Number(page.through);
  for (const value of page.events) {
    const row = record(value);
    if (!row || !isId(row.id) || !Number.isSafeInteger(row.seq) ||
        !text(row.at, 40) || !/^\d{4}-\d\d-\d\dT.*Z$/.test(row.at) || !Number.isFinite(Date.parse(row.at))) return null;
    // Retain only display fields. No images, full replies or member Thread routes.
    const base = { id: row.id, seq: Number(row.seq), at: row.at };
    if (row.kind === 'stopped' && !('text' in row)) events.push({ ...base, kind: 'stopped' });
    else if ((row.kind === 'owner' || row.kind === 'scheduled') && text(row.text, 2000)) events.push({ ...base, kind: row.kind, text: row.text });
    else if (row.kind === 'member' && isId(row.memberId) && members.has(row.memberId) && text(row.text, 2000)) {
      events.push({ ...base, kind: 'member', memberId: row.memberId, text: row.text });
    } else return null;
  }
  const oldest = events[0];
  return { page: { through, events, ...(result.older && oldest ? { older: {
    through, beforeSeq: oldest.seq, beforeId: oldest.id, token: ticket,
  } } : {}) }, members: [...members].sort().join(':') };
}

export function wireFailure(state: unknown): PairedGroupHistoryFailure {
  return state === 'try-again' || state === 'pending' ? 'network' : state === 'invalid-cursor' ? 'invalid-cursor' :
    state === 'unavailable' ? 'access-lost' : 'malformed';
}
export function readFailure(error: unknown): PairedGroupHistoryFailure {
  return (error instanceof ConvexError && (error.data as { kind?: unknown } | null)?.kind === 'auth') ||
    (error instanceof Error && /(?:No registered function|Could not find public function)/i.test(error.message)) ? 'access-lost' : 'network';
}

export function historyWire(convex: ConvexReactClient, token: string, locator: GroupLocator) {
  const address = { token, locator };
  return {
    authority: () => convex.watchQuery(api.pairedGroupHistory.authority, address),
    request: (generation: string, requestId: string, cursor?: HistoryTicket) =>
      convex.mutation(api.pairedGroupHistory.request, { ...address, generation, requestId, ...(cursor && { cursor }) }),
    status: (id: HistoryTicket) => convex.watchQuery(api.pairedGroupHistory.status, { ...address, id }),
    consume: (id: HistoryTicket) => convex.mutation(api.pairedGroupHistory.consume, { ...address, id }),
    cancel: (id: HistoryTicket) => convex.mutation(api.pairedGroupHistory.cancel, { ...address, id }),
  };
}

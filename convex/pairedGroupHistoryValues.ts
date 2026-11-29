import { v, type Infer } from 'convex/values';
import { docBytes } from './runnerAccess';

export const historyLocator = v.object({ runnerId: v.string(), workspaceId: v.string(), epoch: v.number(), groupId: v.string() });
export const historyCursor = v.object({ through: v.number(), beforeSeq: v.number(), beforeId: v.string() });
const historyMember = v.object({
  id: v.string(), name: v.string(), role: v.string(), shape: v.optional(v.string()), color: v.optional(v.string()),
});
const historyInfo = v.object({
  id: v.string(), title: v.string(), members: v.array(historyMember), adminId: v.union(v.string(), v.null()),
  mode: v.union(v.literal('admin'), v.literal('everyone')),
  status: v.union(v.literal('idle'), v.literal('running'), v.literal('finalizing'), v.literal('done'), v.literal('stopped')),
  queued: v.number(), notice: v.optional(v.string()),
});
const event = { id: v.string(), seq: v.number(), at: v.string() };
const historyEvent = v.union(
  v.object({ ...event, kind: v.literal('owner'), text: v.string() }),
  v.object({ ...event, kind: v.literal('scheduled'), text: v.string() }),
  v.object({ ...event, kind: v.literal('member'), memberId: v.string(), text: v.string() }),
  v.object({ ...event, kind: v.literal('stopped') }),
);
export const historyPage = v.object({ info: historyInfo, through: v.number(), events: v.array(historyEvent), older: v.optional(historyCursor) });
export type HistoryLocator = Infer<typeof historyLocator>;
export type HistoryCursor = Infer<typeof historyCursor>;
export type HistoryPage = Infer<typeof historyPage>;

export const historyUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const status = new Set(['idle', 'running', 'finalizing', 'done', 'stopped']);
const shape = /^[a-z][\w-]{0,31}$/;
const color = /^(?:[a-z][a-z0-9-]{0,31}|#[0-9a-fA-F]{6})$/;

function knownKeys(value: object, fields: readonly string[]) {
  return Object.keys(value).every(field => fields.includes(field));
}

function text(value: string, limit: number) {
  return typeof value === 'string' && value.length <= limit && !/[\uD800-\uDFFF]/u.test(value);
}

// Structural validation at the boundary uses historyPage. Recheck relationships
// and bounds before retaining the body, even when the issuing Runner is trusted.
export function validHistoryPage(page: HistoryPage, groupId: string, cursor?: HistoryCursor): boolean {
  const { info, events, through, older } = page;
  if (!knownKeys(page, ['info', 'events', 'through', 'older']) ||
      !knownKeys(info, ['id', 'title', 'members', 'adminId', 'mode', 'status', 'queued', 'notice']) ||
      info.id !== groupId || !text(info.title, 120) || !status.has(info.status) ||
      (info.mode !== 'admin' && info.mode !== 'everyone') ||
      (info.notice !== undefined && !text(info.notice, 2000)) ||
      !Number.isSafeInteger(info.queued) || info.queued < 0 ||
      info.members.length < 1 || info.members.length > 12 ||
      events.length > 20 || !Number.isSafeInteger(through) || through < 0 ||
      (cursor && through !== cursor.through)) return false;

  const members = new Set<string>();
  for (const member of info.members) {
    if (!knownKeys(member, ['id', 'name', 'role', 'shape', 'color']) ||
        !historyUuid.test(member.id) || members.has(member.id) || !text(member.name, 120) || !text(member.role, 120) ||
        (member.shape !== undefined && !shape.test(member.shape)) ||
        (member.color !== undefined && !color.test(member.color))) return false;
    members.add(member.id);
  }
  if (info.adminId === null ? info.mode !== 'everyone' : !members.has(info.adminId)) return false;

  let last = 0;
  const ids = new Set<string>();
  for (const row of events) {
    if (!historyUuid.test(row.id) || ids.has(row.id) || !Number.isSafeInteger(row.seq) ||
        row.seq <= last || row.seq > through || (cursor && row.seq >= cursor.beforeSeq) ||
        !text(row.at, 40) || !/^\d{4}-\d\d-\d\dT.*Z$/.test(row.at) || !Number.isFinite(Date.parse(row.at))) return false;
    switch (row.kind) {
      case 'member':
        if (!knownKeys(row, ['id', 'seq', 'at', 'kind', 'text', 'memberId']) ||
            !members.has(row.memberId) || !text(row.text, 2000)) return false;
        break;
      case 'owner':
      case 'scheduled':
        if (!knownKeys(row, ['id', 'seq', 'at', 'kind', 'text']) || !text(row.text, 2000)) return false;
        break;
      case 'stopped':
        if (!knownKeys(row, ['id', 'seq', 'at', 'kind'])) return false;
        break;
      default:
        return false;
    }
    ids.add(row.id);
    last = row.seq;
  }
  return (!older || (knownKeys(older, ['beforeId', 'beforeSeq', 'through']) && older.through === through &&
    older.beforeId === events[0]?.id && older.beforeSeq === events[0]?.seq)) && docBytes(page) <= 64 * 1024;
}

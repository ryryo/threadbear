import { readGroupPost } from './group-post.ts';
import type { GroupBook, GroupEvent } from './group-store.ts';
import { headOf, TEXT_KEPT } from './ported/result-text.js';
import { groupHistoryBadge, type Bot } from './repository.ts';

const MAX_EVENTS = 20;
const MAX_BYTES = 64 * 1024;
const ENVELOPE_SPACE = 256;
const eventId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export type PairedGroupCursor = { through: number; beforeSeq: number; beforeId: string };
export type PairedGroupLocator = { runnerId: string; workspaceId: string; epoch: number; groupId: string };
export type PairedPageBook = Readonly<Pick<GroupBook, 'group' | 'frozen'> & {
  events: readonly GroupEvent[];
  round?: Pick<NonNullable<GroupBook['round']>, 'status'>;
  posts: { readonly length: number };
}>;
type BaseRow = { id: string; seq: number; at: string };
type GroupRow = BaseRow & (
  { kind: 'owner' | 'scheduled'; text: string } |
  { kind: 'member'; memberId: string; text: string } |
  { kind: 'stopped' }
);

function rowForDevice(event: GroupEvent, members: ReadonlySet<string>, scrub: (text: string) => string): GroupRow | undefined {
  if (!eventId.test(event.id)) return;
  const base = { id: event.id, seq: event.seq, at: event.at };
  const post = readGroupPost(event);
  if (post) return { ...base, kind: post.schedule ? 'scheduled' : 'owner', text: headOf(scrub(post.text), TEXT_KEPT).toWellFormed() };
  if (event.kind === 'stopped') return { ...base, kind: 'stopped' };
  const reply = (event.kind === 'result' && (event.outcome === 'done' || event.outcome === 'step')) ||
    (event.kind === 'summary' && event.outcome === 'done');
  if (!reply || typeof event.memberId !== 'string' || !members.has(event.memberId) || typeof event.text !== 'string') return;
  const saved = event.result as { text?: unknown } | undefined;
  if (saved?.text !== event.text) return;
  return { ...base, kind: 'member', memberId: event.memberId, text: headOf(scrub(event.text), TEXT_KEPT).toWellFormed() };
}

export function pairedGroupMembers({ group }: Pick<GroupBook, 'group'>, visible: ReadonlyMap<string, Bot>): Bot[] | undefined {
  if (group.archivedAt) return;
  const members: Bot[] = [];
  const seen = new Set<string>();
  for (const id of group.memberIds) {
    const bot = visible.get(id);
    if (!bot || bot.id !== id || bot.archivedAt || bot.privacy || seen.has(id)) return;
    seen.add(id);
    members.push(bot);
  }
  return members;
}

export function readPairedGroupPage(book: PairedPageBook, visible: ReadonlyMap<string, Bot>, scrub: (text: string) => string, cursor?: PairedGroupCursor) {
  const publicMembers = pairedGroupMembers(book, visible);
  if (!publicMembers) return;
  const { group } = book;
  const memberIds = new Set(group.memberIds);
  const members = publicMembers.map(bot => ({
    id: bot.id, name: headOf(scrub(bot.name), 120).toWellFormed(),
    role: headOf(scrub(bot.role), 120).toWellFormed(), ...groupHistoryBadge(bot),
  }));
  const adminId = group.adminId && memberIds.has(group.adminId) ? group.adminId : null;
  const info = { id: group.id, title: headOf(scrub(group.title), 120).toWellFormed(), members, adminId,
    mode: adminId ? group.mode : 'everyone' as const,
    status: book.frozen ? 'stopped' as const : book.round?.status ?? 'idle' as const, queued: book.posts.length,
    ...(group.notice !== undefined && { notice: headOf(scrub(group.notice), TEXT_KEPT).toWellFormed() }) };
  const latest = book.events.at(-1)?.seq ?? 0;
  const through = cursor?.through ?? latest;
  let start = book.events.length - 1;
  if (cursor) {
    if (!Number.isSafeInteger(through) || through > latest || !Number.isSafeInteger(cursor.beforeSeq) ||
        cursor.beforeSeq < 1 || cursor.beforeSeq > through) return;
    // The ledger has strictly increasing, possibly sparse event sequences.
    let lo = 0, hi = book.events.length;
    while (lo < hi) {
      const mid = lo + Math.floor((hi - lo) / 2);
      if (book.events[mid]!.seq < cursor.beforeSeq) lo = mid + 1;
      else hi = mid;
    }
    const boundary = book.events[lo];
    if (boundary?.seq !== cursor.beforeSeq || boundary.id !== cursor.beforeId ||
        !rowForDevice(boundary, memberIds, scrub)) return;
    start = lo - 1;
  }

  const events: GroupRow[] = [];
  let bytesLeft = MAX_BYTES - Buffer.byteLength(JSON.stringify({ info, through, events })) - ENVELOPE_SPACE;
  let older: PairedGroupCursor | undefined;
  for (let i = start; i >= 0; i--) {
    const row = rowForDevice(book.events[i], memberIds, scrub);
    if (!row) continue;
    const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
    if (events.length === MAX_EVENTS || bytes > bytesLeft) {
      const last = events.at(-1);
      if (!last) return;
      older = { through, beforeSeq: last.seq, beforeId: last.id };
      break;
    }
    bytesLeft -= bytes;
    events.push(row);
  }
  return { info, through, events: events.reverse(), ...(older && { older }) };
}

export function boundedPairedGroupReply(text: string): { text: string; whole: true } | undefined {
  if (!text.trim() || !text.isWellFormed()) return;
  const reply = { text, whole: true } as const;
  if (Buffer.byteLength(JSON.stringify(reply)) <= MAX_BYTES - ENVELOPE_SPACE) return reply;
  return undefined;
}

import { sameGroup, type GroupLocator } from './route-path.ts';

// Local adapter types, not a transport envelope. Pairing is an opaque identity,
// not a credential. Bump generation on return/reconnect or authority change;
// select null immediately when the selection is no longer authorized or visible.
export type PairedGroupHistoryContext = Readonly<{
  locator: Readonly<GroupLocator>;
  pairing: string;
  generation: number;
}>;
export type PairedGroupHistoryEvent = Readonly<{ id: string; seq: number }>;
export type PairedGroupHistoryCursor = Readonly<{
  through: number;
  beforeSeq: number;
  beforeId: string;
  token?: string; // Carry any opaque cursor proof/reference unchanged.
}>;
export type PairedGroupHistoryPage<Row extends PairedGroupHistoryEvent> = Readonly<{
  through: number;
  events: readonly Row[]; // Oldest first; only already-validated display rows.
  older?: PairedGroupHistoryCursor;
}>;

type Attempt = Readonly<{ context: PairedGroupHistoryContext; requestId: string }>;
export type PairedGroupHistoryRequest = Attempt & (
  | Readonly<{ kind: 'head'; reload: boolean }>
  | Readonly<{ kind: 'older'; cursor: PairedGroupHistoryCursor }>
);
export type PairedGroupHistoryFailure = 'network' | 'invalid-cursor' | 'access-lost' | 'malformed';
export type PairedGroupHistoryState<Row extends PairedGroupHistoryEvent> = Readonly<{
  context: PairedGroupHistoryContext | null;
  pending: PairedGroupHistoryRequest | null;
  failure: PairedGroupHistoryFailure | null;
  events: readonly Row[];
  through: number | null; // Frozen watermark for paging; null means no accepted head.
  latestThrough: number | null;
  gapThrough: number | null; // Observed without an overlap; no rows or count.
  older: PairedGroupHistoryCursor | null;
  olderAnchor: Readonly<{ eventId: string; requestId: string }> | null;
  appendedCount: number; // Last accepted refresh's new rows, never a prepend or rollover.
}>;
export type PairedGroupHistoryAction<Row extends PairedGroupHistoryEvent> =
  | { kind: 'select'; context: PairedGroupHistoryContext | null }
  | ({ kind: 'begin'; load: 'head' | 'older' | 'reload' } & Attempt)
  | { kind: 'resolve'; request: PairedGroupHistoryRequest; page: PairedGroupHistoryPage<Row> }
  | { kind: 'fail'; request: PairedGroupHistoryRequest; failure: PairedGroupHistoryFailure };

export function createPairedGroupHistory<Row extends PairedGroupHistoryEvent>(
  context: PairedGroupHistoryContext | null = null,
): PairedGroupHistoryState<Row> {
  return { context, pending: null, failure: null, events: [], through: null, latestThrough: null, gapThrough: null,
    older: null, olderAnchor: null, appendedCount: 0 };
}

function sameContext(a: PairedGroupHistoryContext | null, b: PairedGroupHistoryContext | null): boolean {
  return a === null || b === null ? a === b :
    a.pairing === b.pairing && a.generation === b.generation && sameGroup(a.locator, b.locator);
}

function sameRequest(a: PairedGroupHistoryRequest | null, b: PairedGroupHistoryRequest): boolean {
  if (!a || a.requestId !== b.requestId || !sameContext(a.context, b.context)) return false;
  if (a.kind === 'head') return b.kind === 'head' && a.reload === b.reload;
  return b.kind === 'older' && a.cursor.through === b.cursor.through && a.cursor.beforeSeq === b.cursor.beforeSeq &&
    a.cursor.beforeId === b.cursor.beforeId && a.cursor.token === b.cursor.token;
}

function validPage(page: PairedGroupHistoryPage<PairedGroupHistoryEvent>, before?: PairedGroupHistoryCursor): boolean {
  if (!page || !Number.isSafeInteger(page.through) || page.through < 0 || (before && page.through !== before.through) ||
      !Array.isArray(page.events) || page.events.length > 20) return false;
  let lastSeq = 0;
  const ids = new Set<string>();
  for (const row of page.events) {
    if (typeof row?.id !== 'string' || !row.id || ids.has(row.id) || !Number.isSafeInteger(row.seq) ||
        row.seq <= lastSeq || row.seq > page.through || (before && row.seq >= before.beforeSeq)) return false;
    ids.add(row.id);
    lastSeq = row.seq;
  }
  const oldest = page.events[0];
  const next = page.older;
  return next === undefined || (!!next && !!oldest && next.through === page.through &&
    next.beforeSeq === oldest.seq && next.beforeId === oldest.id &&
    (next.token === undefined || (typeof next.token === 'string' && next.token.length > 0)));
}

function sameRow<Row extends PairedGroupHistoryEvent>(a: Row, b: Row): boolean {
  return a === b || (Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) =>
    Object.hasOwn(b, key) && Object.is(value, b[key as keyof Row])));
}

function acceptHead<Row extends PairedGroupHistoryEvent>(state: PairedGroupHistoryState<Row>, page: PairedGroupHistoryPage<Row>,
  reload: boolean): PairedGroupHistoryState<Row> | null {
  const { events, latestThrough, gapThrough } = state;
  const nextById = new Map(page.events.map(row => [row.id, row]));
  const nextBySeq = new Map(page.events.map(row => [row.seq, row.id]));
  const first = page.events[0];
  const oldest = events[0];
  if (page.through < (gapThrough ?? latestThrough ?? 0)) return null;
  if (oldest && (!first || (!page.older && first.seq > oldest.seq))) return null;

  // In an overlapping range, each sequence and ID must still name the same row.
  // Gaps in seq are normal (hidden ledger records), but disappearing rows aren't.
  const oldBySeq = new Map(events.map(row => [row.seq, row.id]));
  for (const row of events) {
    const next = nextById.get(row.id);
    if ((next && next.seq !== row.seq) || (first && row.seq >= first.seq && nextBySeq.get(row.seq) !== row.id)) return null;
  }
  if (oldest && latestThrough !== null && page.events.some(row =>
    row.seq >= oldest.seq && row.seq <= latestThrough && oldBySeq.get(row.seq) !== row.id)) return null;

  const appended = latestThrough === null ? [] : page.events.filter(row => row.seq > latestThrough);
  const tail = events.at(-1);
  if (reload || !tail) {
    return { ...state, events: page.events.slice(), through: page.through, latestThrough: page.through,
      gapThrough: null, older: page.older ?? null, olderAnchor: null,
      appendedCount: !reload && !oldest && !page.older ? appended.length : 0 };
  }
  // Hold the reading window at a gap until the reader asks for the latest head.
  // Advancing the observed watermark doesn't advance the frozen older cursor.
  if (gapThrough !== null || !nextById.has(tail.id)) {
    return { ...state, gapThrough: page.through, appendedCount: 0 };
  }
  const refreshed = events.map(row => {
    const next = nextById.get(row.id);
    return next && !sameRow(row, next) ? next : row;
  });
  return { ...state, events: appended.length || refreshed.some((row, index) => row !== events[index]) ?
    [...refreshed, ...appended] : events, latestThrough: page.through, appendedCount: appended.length };
}

// Each begin uses a fresh ID, including retry. Dispatch the emitted pending
// request once and carry that exact request back on resolve/fail. All stale
// actions are no-ops; the adapter owns cancellation and maps transport errors.
export function reducePairedGroupHistory<Row extends PairedGroupHistoryEvent>(
  state: PairedGroupHistoryState<Row>, action: PairedGroupHistoryAction<Row>,
): PairedGroupHistoryState<Row> {
  switch (action.kind) {
    case 'select':
      return sameContext(state.context, action.context) ? state : createPairedGroupHistory<Row>(action.context);
    case 'begin': {
      const { context, pending, older, failure } = state;
      if (!context || !sameContext(context, action.context) || !action.requestId || pending ||
          failure === 'access-lost' || failure === 'malformed') return state;
      const attempt = { context, requestId: action.requestId };
      if (action.load === 'older' && !older) return state;
      return { ...state, failure: null, appendedCount: 0,
        pending: action.load === 'older' && older ? { ...attempt, kind: 'older', cursor: older } :
          { ...attempt, kind: 'head', reload: action.load === 'reload' } };
    }
    case 'fail':
      if (!sameRequest(state.pending, action.request)) return state;
      if (action.failure === 'network') return { ...state, pending: null, failure: 'network' };
      return { ...createPairedGroupHistory<Row>(state.context), failure: action.failure };
    case 'resolve': {
      const request = state.pending;
      if (!request || !sameRequest(request, action.request)) return state;
      const settled = { ...state, pending: null };
      const malformed = () => ({ ...createPairedGroupHistory<Row>(state.context), failure: 'malformed' as const });
      const { page } = action;
      if (!validPage(page, request.kind === 'older' ? request.cursor : undefined)) return malformed();
      if (request.kind === 'head') return acceptHead(settled, page, request.reload) ?? malformed();
      const knownIds = new Set(state.events.map(row => row.id));
      if (page.events.some(row => knownIds.has(row.id))) return malformed();
      return { ...settled, older: page.older ?? null, events: page.events.length ? [...page.events, ...state.events] : state.events,
        olderAnchor: page.events.length ? { eventId: request.cursor.beforeId, requestId: request.requestId } : null };
    }
  }
}

// A successful post receipt supplies the durable ID. Text, sequence, names,
// and IDs from a different selection cannot stand in for it.
export function hasPairedGroupHistoryEvent<Row extends PairedGroupHistoryEvent>(state: PairedGroupHistoryState<Row>,
  context: PairedGroupHistoryContext, eventId: string): boolean {
  return sameContext(state.context, context) && state.events.some(row => row.id === eventId);
}

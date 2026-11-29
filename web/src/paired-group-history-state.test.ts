import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createPairedGroupHistory, hasPairedGroupHistoryEvent, reducePairedGroupHistory,
  type PairedGroupHistoryContext, type PairedGroupHistoryPage, type PairedGroupHistoryState,
} from './paired-group-history-state.ts';

type Row = { id: string; seq: number; text: string };
const here: PairedGroupHistoryContext = {
  pairing: 'paired-client', locator: { runnerId: 'runner', workspaceId: 'workspace', epoch: 1, groupId: 'group' }, generation: 1,
};
const row = (seq: number, id = `event-${seq}`): Row => ({ id, seq, text: 'same text' });
const page = (through: number, events: Row[], token?: string): PairedGroupHistoryPage<Row> => ({
  through, events, ...(token && { older: { through, beforeSeq: events[0].seq, beforeId: events[0].id, token } }),
});
const reduce = reducePairedGroupHistory<Row>;
type State = PairedGroupHistoryState<Row>;
const begin = (state: State, kind: 'head' | 'older' | 'reload', requestId: string, context = here) =>
  reduce(state, { kind: 'begin', load: kind, requestId, context });
const selected = () => reduce(createPairedGroupHistory<Row>(), { kind: 'select', context: here });
function response(state: State, value: PairedGroupHistoryPage<Row>) {
  assert.ok(state.pending);
  return reduce(state, { kind: 'resolve', request: state.pending, page: value });
}
const head = () => response(begin(selected(), 'head', 'head'), page(30, [row(21), row(29)], 'opaque-head-cursor'));
const ids = (state: State) => state.events.map(row => row.id);

test('loads one previous page at a time until the oldest message, preserving the older edge', () => {
  const start = selected();
  assert.equal(begin(start, 'older', 'too-early'), start);
  const loadingHead = begin(start, 'head', 'head');
  assert.equal(loadingHead.pending?.kind, 'head');
  assert.equal(begin(loadingHead, 'head', 'double-head'), loadingHead);
  const current = head();
  const loading = begin(current, 'older', 'older');
  assert.deepEqual(loading.pending, { kind: 'older', requestId: 'older', context: here, cursor: current.older });
  assert.equal(begin(loading, 'older', 'double-older'), loading);
  assert.equal(begin(loading, 'head', 'no-overlap'), loading);
  const older = response(loading, page(30, [row(2), row(20)], 'further-cursor'));
  assert.deepEqual(ids(older), ['event-2', 'event-20', 'event-21', 'event-29']);
  assert.equal(older.through, 30);
  assert.deepEqual(older.older, { through: 30, beforeSeq: 2, beforeId: 'event-2', token: 'further-cursor' });
  assert.equal(older.pending, null);
  assert.equal(older.appendedCount, 0);
  assert.deepEqual(older.olderAnchor, { eventId: 'event-21', requestId: 'older' });
  const oldest = response(begin(older, 'older', 'oldest'), page(30, [row(1)]));
  assert.deepEqual(ids(oldest), ['event-1', 'event-2', 'event-20', 'event-21', 'event-29']);
  assert.deepEqual(oldest.olderAnchor, { eventId: 'event-2', requestId: 'oldest' });
  assert.equal(begin(oldest, 'older', 'already-exhausted'), oldest);
});

test('a same-window head refresh appends without moving the frozen cursor or promoting a prepend to new activity', () => {
  const current = head();
  const refreshed = response(begin(current, 'head', 'refresh'), page(34, [row(29), row(33)], 'newer-head-cursor'));
  assert.deepEqual(ids(refreshed), ['event-21', 'event-29', 'event-33']);
  assert.equal(refreshed.events[0], current.events[0]);
  assert.equal(refreshed.events[1], current.events[1]);
  assert.equal(refreshed.through, 30);
  assert.equal(refreshed.latestThrough, 34);
  assert.deepEqual(refreshed.older, current.older);
  assert.equal(refreshed.appendedCount, 1);
  const loading = begin(refreshed, 'older', 'older');
  assert.ok(loading.pending?.kind === 'older');
  assert.deepEqual(loading.pending.cursor, current.older);
  const prepended = response(loading, page(30, [row(20)]));
  assert.deepEqual(ids(prepended), ['event-20', 'event-21', 'event-29', 'event-33']);
  assert.equal(prepended.appendedCount, 0);
  const again = response(begin(prepended, 'head', 'refresh-again'), page(35, [row(29), row(33), row(35)], 'newer-again'));
  assert.deepEqual(ids(again), ['event-20', 'event-21', 'event-29', 'event-33', 'event-35']);
  assert.equal(again.older, null);
  assert.equal(again.appendedCount, 1);
  assert.deepEqual(again.olderAnchor, prepended.olderAnchor);
});

test('live refresh still appends when it overlaps the visible tail beyond the frozen head', () => {
  const current = response(begin(head(), 'older', 'older'), page(30, [row(20)]));
  const reload = response(begin(current, 'reload', 'reload'), page(31, [row(29), row(31)], 'new-snapshot'));
  assert.deepEqual(ids(reload), ['event-29', 'event-31']);
  assert.equal(reload.through, 31);
  assert.equal(reload.older?.beforeId, 'event-29');
  assert.equal(reload.olderAnchor, null);
  const reading = response(begin(current, 'head', 'append'), page(31, [row(29), row(31)], 'appending'));
  const refreshed = response(begin(reading, 'head', 'new-head'), page(45, [row(31), row(45)], 'newer-head-cursor'));
  assert.deepEqual(ids(refreshed), ['event-20', 'event-21', 'event-29', 'event-31', 'event-45']);
  assert.equal(refreshed.through, 30);
  assert.equal(refreshed.latestThrough, 45);
  assert.equal(refreshed.older, null);
  assert.equal(refreshed.appendedCount, 1);
  assert.deepEqual(refreshed.olderAnchor, current.olderAnchor);
});

test('a gap keeps the loaded window and cursor until an explicit latest reload succeeds', () => {
  const current = head();
  const gap = response(begin(current, 'head', 'gap'), page(90, [row(75), row(89)], 'opaque-new-head'));
  assert.equal(gap.events, current.events);
  assert.equal(gap.older, current.older);
  assert.equal(gap.through, 30);
  assert.equal(gap.latestThrough, 30);
  assert.equal(gap.gapThrough, 90);
  assert.equal(gap.appendedCount, 0);
  const earlier = response(begin(gap, 'older', 'earlier'), page(30, [row(2), row(20)]));
  assert.deepEqual(ids(earlier), ['event-2', 'event-20', 'event-21', 'event-29']);
  assert.equal(earlier.gapThrough, 90);
  assert.equal(earlier.older, null);
  const jumping = begin(earlier, 'reload', 'jump');
  assert.ok(jumping.pending);
  const failed = reduce(jumping, { kind: 'fail', request: jumping.pending, failure: 'network' });
  assert.equal(failed.events, earlier.events);
  assert.equal(failed.gapThrough, 90);
  const ready = response(begin(failed, 'reload', 'retry-jump'), page(92, [row(89), row(92)], 'head'));
  assert.deepEqual(ids(ready), ['event-89', 'event-92']);
  assert.equal(ready.gapThrough, null);
  assert.equal(ready.through, 92);
  assert.equal(ready.older?.beforeId, 'event-89');
  const replaced = reduce(gap, { kind: 'select', context: { ...here, generation: 2 } });
  assert.deepEqual(replaced.events, []);
  assert.equal(replaced.gapThrough, null);
});

test('a gap cannot make a backward or contradictory head valid', () => {
  const gap = response(begin(head(), 'head', 'gap'), page(90, [row(75), row(89)], 'head'));
  for (const next of [page(89, [row(88)], 'older'), page(91, [row(90, 'event-29')], 'older')]) {
    const invalid = response(begin(gap, 'head', 'refresh'), next);
    assert.equal(invalid.failure, 'malformed');
    assert.deepEqual(invalid.events, []);
    assert.equal(invalid.gapThrough, null);
  }
});

test('empty head and a valid exhausted previous page are ready, not failures', () => {
  const empty = response(begin(selected(), 'head', 'head'), page(4, []));
  assert.equal(empty.through, 4);
  assert.equal(empty.failure, null);
  assert.equal(empty.older, null);
  const first = response(begin(empty, 'head', 'first'), page(5, [row(5)]));
  assert.deepEqual(ids(first), ['event-5']);
  assert.equal(first.appendedCount, 1);
  const current = head();
  const exhausted = response(begin(current, 'older', 'older'), page(30, []));
  assert.deepEqual(ids(exhausted), ids(current));
  assert.equal(exhausted.failure, null);
  assert.equal(exhausted.older, null);
  assert.equal(exhausted.olderAnchor, null);
});

test('timeouts can retry exactly the old cursor with a new request; cursor loss requires a new head', () => {
  const current = head();
  const loading = begin(current, 'older', 'first-attempt');
  assert.ok(loading.pending?.kind === 'older');
  const retryable = reduce(loading, { kind: 'fail', request: loading.pending, failure: 'network' });
  assert.equal(retryable.failure, 'network');
  assert.equal(retryable.events, current.events);
  assert.equal(retryable.older, current.older);
  const retry = begin(retryable, 'older', 'retry-attempt');
  assert.ok(retry.pending?.kind === 'older');
  assert.equal(retry.pending.cursor, loading.pending.cursor);
  assert.equal(reduce(retry, { kind: 'resolve', request: loading.pending, page: page(30, [row(20)]) }), retry);
  const wrongCursor = { ...retry.pending, cursor: { ...retry.pending.cursor, token: 'wrong-token' } };
  assert.equal(reduce(retry, { kind: 'resolve', request: wrongCursor, page: page(30, [row(20)]) }), retry);
  const invalid = reduce(retry, { kind: 'fail', request: retry.pending, failure: 'invalid-cursor' });
  assert.equal(invalid.failure, 'invalid-cursor');
  assert.deepEqual(ids(invalid), []);
  assert.equal(invalid.older, null);
  assert.equal(begin(invalid, 'older', 'cannot-retry'), invalid);
  assert.equal(begin(invalid, 'head', 'fresh-head').pending?.kind, 'head');
});

test('exact route, pairing, generation, and request identity matter even when event IDs repeat', () => {
  const loading = begin(head(), 'older', 'same-request-id');
  assert.ok(loading.pending);
  const variants = [
    { ...here, pairing: 'other-pairing' }, { ...here, generation: 2 },
    ...(['runnerId', 'workspaceId', 'groupId'] as const).map(field => ({ ...here, locator: { ...here.locator, [field]: 'different' } })),
    { ...here, locator: { ...here.locator, epoch: 2 } },
  ];
  for (const context of variants) {
    const switched = reduce(loading, { kind: 'select', context });
    assert.deepEqual(ids(switched), []);
    const replacement = begin(response(begin(switched, 'head', 'head', context), page(30, [row(21)], 'same-cursor')), 'older', 'same-request-id', context);
    assert.ok(replacement.pending);
    assert.equal(reduce(replacement, { kind: 'resolve', request: loading.pending, page: page(30, [row(20)]) }), replacement);
    assert.equal(reduce(replacement, { kind: 'fail', request: loading.pending, failure: 'access-lost' }), replacement);
    assert.equal(hasPairedGroupHistoryEvent(replacement, here, 'event-21'), false);
    assert.equal(hasPairedGroupHistoryEvent(replacement, context, 'event-21'), true);
  }
  const hidden = reduce(loading, { kind: 'select', context: null });
  assert.deepEqual(ids(hidden), []);
  assert.equal(reduce(hidden, { kind: 'resolve', request: loading.pending, page: page(30, [row(20)]) }), hidden);
  assert.equal(begin(hidden, 'head', 'not-active'), hidden);
  const revoked = reduce(loading, { kind: 'fail', request: loading.pending, failure: 'access-lost' });
  assert.equal(revoked.failure, 'access-lost');
  assert.deepEqual(ids(revoked), []);
  assert.equal(begin(revoked, 'head', 'not-authorized'), revoked);
});

test('current malformed pages fail closed instead of accepting overlaps, conflated identities, or backward watermarks', () => {
  const sameId = row(20, 'event-29');
  const wrongAnchor = { ...page(30, [row(20)], 'next'), older: { through: 30, beforeSeq: 20, beforeId: 'other-id' } };
  for (const invalid of [
    page(31, [row(20)]), page(30, [row(22)]), page(30, [row(21, 'different-id')]),
    page(30, [sameId]), page(30, [row(19), row(19, 'conflicted-seq')]),
    page(30, [row(19), row(20, 'event-19')]), page(30, [row(20), row(19)]), wrongAnchor,
  ]) {
    const rejected = response(begin(head(), 'older', 'older'), invalid);
    assert.equal(rejected.failure, 'malformed');
    assert.deepEqual(ids(rejected), []);
    assert.equal(rejected.older, null);
    assert.equal(begin(rejected, 'head', 'fail-closed'), rejected);
  }
  for (const invalid of [
    page(29, [row(21), row(29)]), page(31, [row(21), row(29, 'replacement'), row(31)]),
    page(31, [row(21), row(31)]), page(31, [row(29), row(31)]), page(31, []),
  ]) {
    const rejected = response(begin(head(), 'head', 'head-again'), invalid);
    assert.equal(rejected.failure, 'malformed');
    assert.deepEqual(ids(rejected), []);
  }
});

test('post receipts reconcile only against the exact durable event ID, not same text or same sequence', () => {
  const current = head();
  assert.equal(hasPairedGroupHistoryEvent(current, here, 'event-29'), true);
  assert.equal(hasPairedGroupHistoryEvent(current, here, 'same text'), false);
  assert.equal(hasPairedGroupHistoryEvent(current, here, '29'), false);
  assert.equal(hasPairedGroupHistoryEvent(current, here, 'pending-event'), false);
  const echoed = response(begin(current, 'head', 'after-post'), page(35, [row(29), row(35, 'pending-event')], 'older'));
  assert.equal(hasPairedGroupHistoryEvent(echoed, here, 'pending-event'), true);
  assert.deepEqual(ids(echoed), ['event-21', 'event-29', 'pending-event']);
});

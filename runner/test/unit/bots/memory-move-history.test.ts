import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { expandMemoryMoveHistory, type MemoryHistoryRow, type MemoryHistorySnapshot, type MemoryMoveLink } from '../../../src/bots/memory-move-history.ts';
import { teamLayerEntryFingerprint } from '../../../src/bots/ported/memory-layer.js';
import { PersonalMemory, type MemoryChange } from '../../../src/bots/ported/personal-memory.js';

const bot = { kind: 'bot', id: 'b' } as const;
const team = { kind: 'team', id: 't' } as const;
const group = { kind: 'group', id: 'g' } as const;
const main = 'MEMORY.md';
const shared = 'shared.md';
const topic = 'reference.md';
const id = 'abcd';
const original = '- Original wording [id: abcd; added: 2026-01-01]';
const edited = '- Edited wording [id: abcd; added: 2026-01-01]';
const pinned = '- Edited wording [id: abcd; added: 2026-01-01; pinned: user]';
const final = '- Group wording [id: abcd; added: 2026-01-01; pinned: user]';
const other = '- Another note [id: abce]';
const time = '2026-11-28T00:00:00Z';
type Scope = MemoryHistoryRow['scope'];
type Change = Omit<MemoryChange, 'time' | 'scope'> & { tidy?: unknown };
const row = (scope: Scope, file: string, line: string, entryId = id): MemoryHistoryRow =>
  ({ scope, target: { file, entryId, fingerprint: teamLayerEntryFingerprint(line) } });
const scope = (scope: Scope, changes: Change[], live: Record<string, string[]> = {}): Extract<MemoryHistorySnapshot, { state: 'available' }> => ({
  scope, state: 'available', revision: changes.at(-1)?.id ?? 'empty',
  files: Object.entries({ [main]: [], ...live }).map(([file, lines]) => ({ file, content: lines.join('\n') })),
  history: changes.map(change => ({ scope: scope.kind === 'bot' ? 'own' as const : scope.kind, time, ...change })).reverse(),
});
const add = (id: string, after: string, file = main) => ({ id, file, op: 'add' as const, after });
const remove = (id: string, before: string, file = main) => ({ id, file, op: 'remove' as const, before });
const replace = (id: string, before: string, after: string, file = main) => ({ id, file, op: 'replace' as const, before, after });
const link = (operationId: string, from: MemoryHistoryRow, to: MemoryHistoryRow, destination: MemoryMoveLink['destination'] = 'added',
  destinationRevision = `${operationId}-to`): MemoryMoveLink => ({ operationId, from, to, sourceRevision: `${operationId}-from`, destinationRevision, destination });
const from = (move: MemoryMoveLink, raw: string) => ({ ...remove(move.sourceRevision, raw, move.from.target.file),
  transaction: { operationId: `memory-move:${move.operationId}:from`, hash: 'verified by caller' } });
const to = (move: MemoryMoveLink, raw: string) => ({ ...add(move.destinationRevision, raw, move.to.target.file),
  transaction: { operationId: `memory-move:${move.operationId}:to`, hash: 'verified by caller' } });
const tidy = (id: string, files: { file: string; before: string | null; after: string | null }[], retired: unknown[] = []): Change =>
  ({ id, op: 'tidy', file: main, tidy: { files, retired } });
const reason = (result: ReturnType<typeof expandMemoryMoveHistory>) => result.status === 'blocked' ? result.reason : result.status;

const out = link('out', row(bot, main, original), row(team, shared, original));

test('traces Bot → Team → Group across body edits, pin and a journaled layer move in either direction', () => {
  const onward = link('onward', row(team, main, pinned), row(group, main, pinned));
  const snapshots = [
    scope(bot, [add('birth', original), from(out, original)]),
    scope(team, [to(out, original), replace('edit', original, edited, shared), replace('pin', edited, pinned, shared),
      { id: 'layer', op: 'move', file: shared, to: main, after: pinned }, from(onward, pinned)]),
    scope(group, [to(onward, pinned), replace('review', pinned, final)], { [main]: [final] }),
  ];
  const forward = expandMemoryMoveHistory({ start: out.from, snapshots, moves: [out, onward] });
  const backward = expandMemoryMoveHistory({ start: row(group, main, final), snapshots, moves: [onward, out] });
  assert.deepEqual(forward, backward);
  assert.equal(forward.status, 'exact');
  if (forward.status !== 'exact') return;
  assert.deepEqual(new Set(forward.rows.map(({ target }) => target.fingerprint + target.file)), new Set([
    out.from, out.to, row(team, shared, edited), row(team, shared, pinned), onward.from, onward.to, row(group, main, final),
  ].map(({ target }) => target.fingerprint + target.file)));
  assert.equal(forward.rows.length, 7);
  assert.deepEqual(forward.origins, [{ row: out.from, revision: 'birth' }]);
  assert.equal(JSON.stringify(forward).includes('wording'), false);
});

test('same raw row in an unrelated scope does not become a link', () => {
  const snapshots = [scope(bot, [add('birth', original), from(out, original)]), scope(team, [to(out, original)], { [shared]: [original] }),
    scope(group, [add('independent', original)], { [main]: [original] })];
  const result = expandMemoryMoveHistory({ start: out.to, snapshots, moves: [out] });
  assert.equal(result.status, 'exact');
  if (result.status === 'exact') assert.equal(result.rows.some(row => row.scope.kind === 'group'), false);
});

test('a separate birth in the same scope blocks even if the entire raw line is reused', () => {
  for (const reused of [original, edited]) {
    const snapshots = [scope(bot, [add('birth', original), from(out, original), add('reuse', reused)], { [main]: [reused] }),
      scope(team, [to(out, original)], { [shared]: [original] })];
    for (const start of [out.to, row(bot, main, reused)]) {
      assert.equal(reason(expandMemoryMoveHistory({ start, snapshots, moves: [out] })), 'ambiguous-id');
    }
  }
});

test('an exact recorded return to the original scope is not a second independent birth', () => {
  const back = link('back', row(team, shared, edited), row(bot, main, edited));
  const snapshots = [scope(bot, [add('birth', original), from(out, original), to(back, edited)], { [main]: [edited] }),
    scope(team, [to(out, original), replace('edit', original, edited, shared), from(back, edited)])];
  const result = expandMemoryMoveHistory({ start: back.to, snapshots, moves: [back, out] });
  assert.equal(result.status, 'exact');
  if (result.status === 'exact') assert.deepEqual(result.origins, [{ row: out.from, revision: 'birth' }]);
});

test('adoption needs an explicit confirmation and includes the adopted row’s independently proved origin', () => {
  const adopted = link('adopt', out.from, out.to, 'adopted', 'previous-head');
  const snapshots = [scope(bot, [add('birth', original), from(adopted, original)]), scope(team, [add('team-birth', edited, shared),
    replace('prior-edit', edited, original, shared), add('previous-head', other), replace('later-pin', original, pinned, shared)],
  { [main]: [other], [shared]: [pinned] })];
  const input = { start: row(team, shared, pinned), snapshots, moves: [adopted] };
  assert.deepEqual(expandMemoryMoveHistory(input), { status: 'blocked', reason: 'adoption-confirmation-required', adoptions: [adopted] });
  assert.equal(reason(expandMemoryMoveHistory({ ...input, confirmedAdoptions: new Set(['wrong']) })), 'adoption-confirmation-required');
  const result = expandMemoryMoveHistory({ ...input, confirmedAdoptions: new Set(['adopt']) });
  assert.equal(result.status, 'exact');
  if (result.status !== 'exact') return;
  assert.deepEqual(result.origins, [{ row: out.from, revision: 'birth' }, { row: row(team, shared, edited), revision: 'team-birth' }]);
  assert.deepEqual(result.moves, [adopted]);
});

test('adoption links do not make two independent births in the same scope safe to erase', () => {
  const adoptOut = link('adopt-out', out.from, out.to, 'adopted', 'team-birth');
  const onward = link('onward', out.to, row(group, main, original));
  const adoptBack = link('adopt-back', onward.to, out.from, 'adopted', 'second-birth');
  const snapshots = [scope(bot, [add('birth', original), from(adoptOut, original), add('second-birth', original)], { [main]: [original] }),
    scope(team, [add('team-birth', original, shared), from(onward, original)]),
    scope(group, [to(onward, original), from(adoptBack, original)])];
  assert.equal(reason(expandMemoryMoveHistory({ start: out.from, snapshots, moves: [adoptOut, onward, adoptBack],
    confirmedAdoptions: new Set(['adopt-out', 'adopt-back']) })), 'ambiguous-id');
});

test('adoption at a revision without the target is not proof of a later identical row', () => {
  const adopted = link('adopt', out.from, out.to, 'adopted', 'too-early');
  const snapshots = [scope(bot, [add('birth', original), from(adopted, original)]),
    scope(team, [add('too-early', other), add('later', original, shared)], { [main]: [other], [shared]: [original] })];
  assert.equal(reason(expandMemoryMoveHistory({ start: out.to, snapshots, moves: [adopted], confirmedAdoptions: new Set(['adopt']) })), 'unproven-move');
});

test('unavailable and discarded linked scopes are not treated as empty', () => {
  for (const state of ['unavailable', 'discarded'] as const) {
    const snapshots = [{ scope: bot, state }, scope(team, [to(out, original)], { [shared]: [original] })];
    assert.equal(reason(expandMemoryMoveHistory({ start: out.to, snapshots, moves: [out] })),
      state === 'discarded' ? 'scope-discarded' : 'history-unavailable');
  }
});

test('complete tidy diffs prove byte-identical relocation, retirement and exact batch Undo', () => {
  const snapshots = [scope(bot, [add('birth', original),
    tidy('moved', [{ file: main, before: original, after: '' }, { file: topic, before: null, after: original }]),
    tidy('retired', [{ file: topic, before: original, after: null }], [{ file: topic, line: original, why: 'ended' }]),
    { id: 'undo', op: 'tidy', file: main, restored: 'retired' }, replace('after-undo', original, edited, topic)], { [topic]: [edited] })];
  const result = expandMemoryMoveHistory({ start: row(bot, topic, edited), snapshots, moves: [] });
  assert.equal(result.status, 'exact');
  if (result.status === 'exact') assert.equal(result.rows.length, 3);
});

test('tidy merge blocks both sources and the resulting note; incomplete tidy or Undo never guesses', () => {
  const combined = '- Combined [id: abcd; merged: abcd abce]';
  const merge = tidy('merge', [{ file: main, before: `${original}\n${other}`, after: combined }],
    [{ file: main, line: original, into: id }, { file: main, line: other, into: id }]);
  for (const start of [row(bot, main, original), row(bot, main, combined), row(bot, main, other, 'abce')]) {
    assert.equal(reason(expandMemoryMoveHistory({ start, snapshots: [scope(bot, [add('birth', original), add('other', other), merge],
      { [main]: [combined] })], moves: [] })), 'merge');
  }
  for (const [op, expected] of [
    [{ id: 'legacy-tidy', op: 'tidy', file: main }, 'unproven-tidy'],
    [{ id: 'legacy-undo', op: 'tidy', file: main, restored: 'missing' }, 'unproven-undo'],
    [{ ...add('ordinary-undo', original, shared), restored: 'missing' }, 'unproven-undo'],
  ] as const) {
    assert.equal(reason(expandMemoryMoveHistory({ start: row(bot, shared, original),
      snapshots: [scope(bot, [add('birth', original), op], { [shared]: [original] })], moves: [] })), expected);
  }
});

test('undo of an exact recorded removal restores the same origin, including undo of undo', () => {
  const snapshots = [scope(bot, [add('birth', original), remove('remove', original), { ...add('undo', original), restored: 'remove' },
    { ...remove('undo-undo', original), restored: 'undo' }])];
  const result = expandMemoryMoveHistory({ start: row(bot, main, original), snapshots, moves: [] });
  assert.equal(result.status, 'exact');
  if (result.status === 'exact') assert.deepEqual(result.origins, [{ row: row(bot, main, original), revision: 'birth' }]);
});

test('an unrecorded layer side effect needs a validated exact pair bound to its journal revision', () => {
  const older = row(team, main, original);
  const newer = row(team, topic, original);
  const current = scope(team, [add('birth', original), add('other', other, shared),
    { id: 'layer-with-overflow', op: 'move', file: shared, to: main, after: other }], { [main]: [other], [topic]: [original] });
  const input = { start: newer, moves: [], snapshots: [current] };
  assert.equal(reason(expandMemoryMoveHistory(input)), 'unproven-lineage');
  const validated = { ...current, fileMoves: [{ revision: 'layer-with-overflow', previous: older.target, next: newer.target }] };
  const result = expandMemoryMoveHistory({ ...input, snapshots: [validated] });
  assert.equal(result.status, 'exact');
  if (result.status === 'exact') assert.equal(result.rows.length, 2);
  assert.equal(reason(expandMemoryMoveHistory({ ...input, snapshots: [{ ...validated,
    fileMoves: [{ ...validated.fileMoves[0], revision: 'no-receipt' }] }] })), 'unproven-file-move');
});

test('replays the shapes written by PersonalMemory for edit, pin, tidy and tidy Undo', t => {
  const root = mkdtempSync(join(tmpdir(), 'tb-move-history-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const memory = new PersonalMemory(root);
  const saved = memory.add('Seed note', { until: '2026-12-01' }, time);
  const birth = memory.revision();
  let target = memory.panelEntries(time.slice(0, 10), true).entries[0].target;
  assert.ok(target);
  assert.equal(saved.id, target.entryId);
  const start = { scope: bot, target };
  const change = (mutation: Parameters<PersonalMemory['change']>[0], operation: string) =>
    memory.change(mutation, operation, memory.revision(), time);
  change({ op: 'pin', entryId: saved.id, pinned: false, target }, 'unpin');
  change({ op: 'edit', entryId: saved.id, text: 'Updated note' }, 'edit');
  const input = memory.tidyInput(time.slice(0, 10));
  assert.ok(input);
  const moved = memory.tidy(input, JSON.stringify({ changes: [{ op: 'move', entry: 1, topic: 'reference' }] }), 'tidy', time);
  assert.equal(moved.counts.moved, 1);
  const botScope = { ...bot, private: false };
  const snapshot = () => ({ ...memory.snapshotForMove(botScope), state: 'available' as const, revision: memory.revision(), history: memory.history() });
  const beforeUndo = expandMemoryMoveHistory({ start, snapshots: [snapshot()], moves: [] });
  change({ op: 'restore', changeId: moved.revision }, 'undo-tidy');
  target = memory.panelEntries(time.slice(0, 10), true).entries[0].target;
  assert.ok(target);
  const afterUndo = expandMemoryMoveHistory({ start: { scope: bot, target }, snapshots: [snapshot()], moves: [] });
  assert.deepEqual(beforeUndo, afterUndo);
  assert.equal(afterUndo.status, 'exact');
  if (afterUndo.status === 'exact') {
    assert.equal(afterUndo.rows.length, 4);
    assert.deepEqual(afterUndo.origins, [{ row: start, revision: birth }]);
  }
});

test('an overflow receipt with only a moved line and candidate files is not exact provenance', () => {
  const overflow = { ...add('legacy-overflow', other), moved: [original], movedTo: [topic, 'other.md'] };
  const snapshot = scope(bot, [add('birth', original), overflow], { [main]: [other], [topic]: [original] });
  const start = row(bot, topic, original);
  assert.equal(reason(expandMemoryMoveHistory({ start, snapshots: [snapshot], moves: [] })), 'unproven-file-move');
  assert.equal(reason(expandMemoryMoveHistory({ start, snapshots: [{ ...snapshot,
    fileMoves: [{ revision: overflow.id, previous: row(bot, main, original).target, next: start.target }] }], moves: [] })), 'exact');
});

test('an incomplete snapshot or malformed selected journal record returns a typed block', () => {
  const start = row(bot, main, original);
  const normal = scope(bot, [add('birth', original)], { [main]: [original] });
  assert.equal(reason(expandMemoryMoveHistory({ start, snapshots: [{ ...normal, files: [] }], moves: [] })), 'history-unavailable');
  const malformed = { ...normal, history: [{ ...normal.history[0], transaction: {} } as typeof normal.history[number]] };
  assert.equal(reason(expandMemoryMoveHistory({ start, snapshots: [malformed], moves: [] })), 'history-unavailable');
});

test('hand edits, duplicate live IDs, and missing move or journal evidence fail closed', () => {
  const start = row(bot, main, original);
  for (const [snapshot, expected] of [
    [scope(bot, [], { [main]: [original] }), 'unproven-lineage'],
    [scope(bot, [add('birth', original)], { [main]: [edited] }), 'unproven-lineage'],
    [scope(bot, [add('birth', original)], { [main]: [original], [topic]: [edited] }), 'ambiguous-id'],
    [scope(bot, [add('birth', original), { id: 'layer', op: 'move', file: main, after: original }], { [topic]: [original] }), 'unproven-file-move'],
  ] as const) assert.equal(reason(expandMemoryMoveHistory({ start, snapshots: [snapshot], moves: [] })), expected);
  assert.equal(reason(expandMemoryMoveHistory({ start: out.to, snapshots: [scope(team, [to(out, original)], { [shared]: [original] })], moves: [] })), 'unproven-move');
  assert.equal(reason(expandMemoryMoveHistory({ start, snapshots: [{ ...scope(bot, [add('birth', original)], { [main]: [original] }),
    revision: 'newer-head' }], moves: [] })), 'history-unavailable');
});

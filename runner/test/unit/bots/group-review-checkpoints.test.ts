import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import * as checkpoints from '../../../src/bots/review-checkpoints.ts';
import type { GroupReviewEvidence, GroupReviewWriteBoundary, ReviewEvidence } from '../../../src/bots/review-checkpoints.ts';

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'tb-group-review-checkpoint-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const groupId = randomUUID();
  const source: GroupReviewEvidence = {
    purpose: 'group-memory-review', groupId, groupName: '設計', scope: { kind: 'group', id: groupId },
    groupRevision: 2, keeperId: randomUUID(), configRevision: 3, scopeRevision: 'notes-1',
    provider: 'claude', model: 'fixture-model', accountId: 'fixture-account', language: 'ja',
    since: 4, first: 5, through: 10, settledThrough: 21, more: true,
    post: { id: randomUUID(), seq: 7 }, inputHash: 'a'.repeat(64),
  };
  const storage = new checkpoints.ReviewCheckpoints(home);
  const file = join(home, `group-${groupId}.json`);
  const boundary = (verified: GroupReviewEvidence | undefined = source): GroupReviewWriteBoundary => ({
    verify: () => verified && { evidence: verified, notes: [] },
    protect: () => true,
  });
  return { home, storage, file, groupId, source, boundary };
}

const empty = { rejected: 0, changes: [] };
const full = { rejected: 2, usage: { outputTokens: 24 }, changes: Array.from({ length: 9 }, (_, i) =>
  ({ op: 'add' as const, text: `覚書 ${i + 1}` })) };

test('Group erasure clears the interrupted first save without a final checkpoint', t => {
  const { home, storage, file, groupId } = fixture(t);
  const other = join(home, `.group-${randomUUID()}.json.2147483647.1234abcd.tmp`);
  const pending = join(home, `.group-${groupId}.json.2147483647.1234abcd.tmp`);
  writeFileSync(other, 'unrelated memory');
  writeFileSync(pending, 'erased memory candidate');
  assert.throws(() => storage.eraseGroupMemoryCopies(groupId, [], () => { throw new Error('old reader'); }), /old reader/);
  assert.ok(existsSync(pending));
  let protects = 0;
  storage.eraseGroupMemoryCopies(groupId, [], () => { protects++; });
  assert.equal(protects, 1);
  assert.ok(!existsSync(pending));
  assert.ok(!existsSync(file));
  assert.equal(readFileSync(other, 'utf8'), 'unrelated memory');
});

for (const newerPost of [false, true]) test(`an automatic Group batch accounts for a lost reply ${newerPost ? 'after a newer post' : 'without a newer post'}`, t => {
  const { home, storage, file, groupId, source, boundary } = fixture(t);
  const batchId = randomUUID();
  storage.recordGroup(groupId, 0, source, full, { batchId, applyThrough: 21 }, boundary());
  let revision = source.scopeRevision;
  const journal = new Map<string, string>();
  let loseReply = true;
  const ports: Parameters<checkpoints.ReviewCheckpoints['applyGroupBatch']>[2] = {
    authorize: () => newerPost && !loseReply ? 'stale' : 'current',
    revision: () => revision,
    hasReceipt: operationId => journal.has(operationId),
    protect: () => true,
    apply: (candidate, operationId, replayOnly) => {
      assert.equal(candidate.op, 'add');
      const previous = journal.get(operationId);
      if (previous) return { outcome: 'changed', revision: previous };
      assert.equal(replayOnly, false);
      revision = 'saved-' + (journal.size + 1);
      journal.set(operationId, revision);
      if (loseReply) { loseReply = false; throw new Error('journal reply lost'); }
      return { outcome: 'changed', revision };
    },
  };
  assert.throws(() => storage.applyGroupBatch(groupId, batchId, ports), /journal reply lost/);
  assert.equal(journal.size, 1);
  const reopened = new checkpoints.ReviewCheckpoints(home);
  const written = newerPost ? 1 : 9;
  assert.deepEqual(reopened.applyGroupBatch(groupId, batchId, ports), { state: 'settled', kept: written, changed: written });
  assert.equal(journal.size, written);
  assert.deepEqual(reopened.groupCheckpoint(groupId).batches[0].reports, []);
  const settled = readFileSync(file, 'utf8');
  assert.doesNotMatch(settled, /覚書/);
  assert.equal(checkpoints.scrubArchivedGroupReviewErasure(settled, groupId, [], 'previously-erased-note'), settled,
    'a bodyless batch that followed an unrelated historical erasure does not block a transfer');
  assert.equal(checkpoints.groupBatchFollowup(reopened.groupCheckpoint(groupId).batches[0]), newerPost ? 'advance' : 'reread');
});

test('a conflicting Group write stops all remaining candidates and leaves no copied proposal bodies', t => {
  const { home, storage, file, groupId, source, boundary } = fixture(t);
  const batchId = randomUUID();
  storage.recordGroup(groupId, 0, source, full, { batchId, applyThrough: 21 }, boundary());
  const reopened = new checkpoints.ReviewCheckpoints(home);
  assert.deepEqual(reopened.applyGroupBatch(groupId, batchId, {
    authorize: () => 'current', revision: () => 'edited elsewhere', hasReceipt: () => false,
    protect: () => true, apply: () => assert.fail('outstanding review must not overwrite edited notes'),
  }), { state: 'settled', kept: 0, changed: 0 });
  assert.doesNotMatch(readFileSync(file, 'utf8'), /覚書/);
  assert.equal(checkpoints.groupBatchFollowup(reopened.groupCheckpoint(groupId).batches[0]), 'advance');
});

test('a Group erasure removes all provisional copies after an unconfirmed add', t => {
  const { storage, file, groupId, source, boundary } = fixture(t);
  const batchId = randomUUID();
  storage.recordGroup(groupId, 0, source, full, { batchId, applyThrough: 21 }, boundary());
  assert.throws(() => storage.applyGroupBatch(groupId, batchId, {
    authorize: () => 'current', revision: () => source.scopeRevision, hasReceipt: () => false,
    protect: () => true, apply: () => { throw new Error('accepted in the journal, no reply'); },
  }), /accepted in the journal/);
  const row = { id: randomUUID(), time: '2026-11-29T00:00:00Z', file: 'MEMORY.md',
    scope: 'group' as const, op: 'erase' as const, entryId: 'assigned-after-save' };
  const before = readFileSync(file, 'utf8');
  assert.match(before, /覚書/);
  storage.eraseGroupMemoryCopies(groupId, [row], () => {});
  const after = readFileSync(file, 'utf8');
  assert.doesNotMatch(after, /覚書/);
  assert.equal(checkpoints.groupBatchFollowup(storage.groupCheckpoint(groupId).batches[0]), 'advance');
});

test('Group commit requires exact verified evidence, matching scope, and an ordered page', t => {
  const { storage, file, groupId, source, boundary } = fixture(t);
  const write = (draft: GroupReviewEvidence, hooks = boundary(), key = groupId) =>
    storage.recordGroup(key, 0, draft, empty, { batchId: randomUUID() }, hooks);
  assert.throws(() => write(source, boundary(), randomUUID()), /Group|scope/);
  assert.throws(() => write({ ...source, scope: { kind: 'group', id: randomUUID() } }), /Group|scope/);
  assert.throws(() => write(source, boundary({ ...source, groupId: randomUUID() })), /verified/);
  assert.throws(() => write({ ...source, post: { id: randomUUID(), seq: 7 } }), /verified/);
  assert.throws(() => write({ ...source, post: { id: source.post!.id, seq: 8 } }), /verified/);
  assert.throws(() => write(source, { ...boundary(), verify: () => undefined }), /verified/);
  assert.throws(() => write({ ...source, first: 11 }), /boundary/);
  assert.throws(() => write({ ...source, settledThrough: 9 }), /boundary/);
  assert.throws(() => write({ ...source, post: { id: source.post!.id, seq: 11 } }), /boundary/);
  assert.throws(() => write({ ...source, inputHash: '' }), /inputHash/);
  assert.throws(() => write({ ...source, language: 'arbitrary prompt' } as unknown as GroupReviewEvidence), /language/);
  assert.throws(() => storage.recordGroup(groupId, 0, source, {
    rejected: 0, changes: [{ op: 'add', text: 'No routing', ...{ scope: 'team' } }],
  }, { batchId: randomUUID() }, boundary()), /unrecognized/i);
  assert.throws(() => storage.recordGroup(groupId, 0, source, {
    rejected: 0, changes: [{ op: 'edit', id: 'other-scope', before: 'Private', text: 'New' }],
  }, { batchId: randomUUID() }, boundary()), /verified Group note/);
  assert.equal(existsSync(file), false);
  assert.equal(storage.groupCheckpoint(groupId).cursor, 0);
  const verifiedNotes = {
    ...boundary(), verify: () => ({ evidence: source, notes: [{ id: 'group-note', text: 'Original note', pinned: false }] }),
  };
  const key = { batchId: randomUUID() };
  assert.throws(() => storage.recordGroup(groupId, 0, source, {
    rejected: 0, changes: [{ op: 'remove', id: 'group-note', before: 'Other scope text' }],
  }, key, verifiedNotes), /verified Group note/);
  const kept = storage.recordGroup(groupId, 0, source, {
    rejected: 0, changes: [{ op: 'edit', id: 'group-note', before: 'Original note', text: 'Revised note' }],
  }, key, verifiedNotes);
  assert.equal(kept.reports[0].changes[0].op, 'edit');
});

test('every Group write needs synchronous format protection before the atomic writer', t => {
  const { home, file, groupId, source, boundary } = fixture(t);
  const calls: string[] = [];
  const storage = new checkpoints.ReviewCheckpoints(home, (path, body, mode) => {
    calls.push('write');
    atomicWriteFileSync(path, body, mode);
  });
  const id = { batchId: randomUUID() };
  assert.throws(() => storage.recordGroup(groupId, 0, source, empty, id, { verify: boundary().verify } as GroupReviewWriteBoundary), /format protection/);
  const guard = () => { throw new Error('format upgrade refused'); };
  assert.throws(() => storage.recordGroup(groupId, 0, source, empty, id, { ...boundary(), protect: guard }), /upgrade refused/);
  assert.throws(() => storage.recordGroup(groupId, 0, source, empty, id, {
    ...boundary(), protect: (() => Promise.resolve(true)) as unknown as GroupReviewWriteBoundary['protect'],
  }), /format protection/);
  assert.equal(existsSync(file), false);
  assert.equal(calls.length, 0);
  let verified: GroupReviewEvidence | undefined = source;
  assert.throws(() => storage.recordGroup(groupId, 0, source, empty, id, {
    verify: () => verified && { evidence: verified, notes: [] },
    protect: () => { verified = undefined; return true; },
  }), /verified/);
  assert.equal(existsSync(file), false);
  storage.recordGroup(groupId, 0, source, full, id, { ...boundary(), protect: () => { calls.push('protect'); return true; } });
  assert.deepEqual(calls, ['protect', 'write']);
});

test('Group pages and every candidate are committed together; failure leaves Bot files and the prior Group page intact', t => {
  const { home, storage, file, groupId, source, boundary } = fixture(t);
  const bot: ReviewEvidence = {
    purpose: 'bot-memory-review', conversationId: groupId, threadId: randomUUID(), botId: randomUUID(),
    configRevision: 1, scopeRevision: 'empty', provider: 'claude', model: 'fixture-model', accountId: 'fixture-account', first: 1, through: 2,
  };
  const botFile = join(home, `${groupId}.json`);
  const botReport = storage.record(bot, 0, { rejected: 0, changes: [{ op: 'add', text: 'Direct Bot text' }] });
  const botBefore = readFileSync(botFile, 'utf8');
  const id = { batchId: randomUUID() };
  const first = storage.recordGroup(groupId, 0, source, full, id, boundary());
  const reopened = new checkpoints.ReviewCheckpoints(home);
  assert.deepEqual(first.reports.map(report => report.changes.length), [8, 1]);
  assert.deepEqual(first.reports.flatMap(report => report.changes), full.changes.map(change => ({ ...change, decision: 'pending' })));
  assert.deepEqual(first.rejected, 2);
  assert.deepEqual(first.usage, { outputTokens: 24 });
  assert.deepEqual(reopened.groupCheckpoint(groupId), { groupId, cursor: 10, batches: [first] });
  assert.deepEqual(reopened.groupCheckpoint(randomUUID()).batches, []);
  const second = { ...source, since: 10, first: 12, through: 18, more: false, post: null, inputHash: 'b'.repeat(64) };
  const nextKey = { batchId: randomUUID(), expectedHeadBatchId: first.batchId };
  assert.throws(() => reopened.recordGroup(groupId, 0, second, empty, nextKey, boundary(second)), /checkpoint changed/);
  assert.throws(() => reopened.recordGroup(groupId, 10, { ...second, first: 10, through: 10 }, empty, nextKey, boundary(second)), /boundary|forward/);
  assert.throws(() => reopened.recordGroup(groupId, 10, second, empty, nextKey, boundary(second)), /follow-up/);
  const decided = reopened.groupCheckpoint(groupId);
  for (const card of decided.batches[0].reports) {
    for (const item of card.changes) Object.assign(item, { decision: 'rejected', operationId: randomUUID() });
  }
  writeFileSync(file, JSON.stringify(decided));
  assert.throws(() => reopened.recordGroup(groupId, 10, second, full, nextKey, boundary(second)), /owner post/);
  const before = readFileSync(file, 'utf8');
  const failing = new checkpoints.ReviewCheckpoints(home, () => { throw new Error('atomic write failed'); });
  assert.throws(() => failing.recordGroup(groupId, 10, second, empty, nextKey, boundary(second)), /atomic write failed/);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(reopened.groupCheckpoint(groupId).cursor, 10);
  const next = reopened.recordGroup(groupId, 10, second, empty, nextKey, boundary(second));
  assert.equal(next.pass, 0);
  assert.equal(next.maxRereads, 4);
  assert.deepEqual(next.reports, []);
  assert.equal(reopened.groupCheckpoint(groupId).cursor, 18);
  assert.deepEqual(reopened.recordGroup(groupId, 0, source, full, id, boundary()), decided.batches[0]);
  assert.throws(() => reopened.recordGroup(groupId, 0, source, {
    ...full, changes: [{ op: 'add', text: 'A different answer' }],
  }, id, boundary()), /different Group review/);
  assert.throws(() => reopened.recordGroup(groupId, 0, source, { ...full, rejected: -1 }, id, boundary()), /rejected/);
  assert.equal(readFileSync(botFile, 'utf8'), botBefore);
  assert.deepEqual(reopened.reports(groupId), [botReport]);
  assert.equal(reopened.cursor(groupId), 2);
  assert.deepEqual(checkpoints.inspectReviewCheckpoint(groupId, JSON.parse(botBefore)).reports, [botReport]);
});

test('Group re-read waits for a qualifying decided batch, preserves the range, and replays its durable child', t => {
  const { storage, file, groupId, source, boundary } = fixture(t);
  const first = storage.recordGroup(groupId, 0, source, full, { batchId: randomUUID() }, boundary());
  const read = { ...source, scopeRevision: 'notes-2' };
  const childKey = { batchId: randomUUID(), parentBatchId: first.batchId, expectedHeadBatchId: first.batchId };
  assert.throws(() => storage.recordGroup(groupId, 10, read, empty, childKey, boundary(read)), /pending|eligible/);
  const saved = storage.groupCheckpoint(groupId);
  // Stand in for reconciliation of memory receipts (not part of this checkpoint port).
  for (const report of saved.batches[0].reports) {
    for (const change of report.changes) Object.assign(change, { decision: 'approved', operationId: randomUUID() });
  }
  writeFileSync(file, JSON.stringify(saved));
  const wrongRange = { ...read, inputHash: 'b'.repeat(64) };
  assert.throws(() => storage.recordGroup(groupId, 10, wrongRange, empty, childKey, boundary(wrongRange)), /source range/);
  const wrongKeeper = { ...read, keeperId: randomUUID() };
  assert.throws(() => storage.recordGroup(groupId, 10, wrongKeeper, empty, childKey, boundary(wrongKeeper)), /source range/);
  const child = storage.recordGroup(groupId, 10, read, empty, childKey, boundary(read));
  assert.equal(child.parentBatchId, first.batchId);
  assert.equal(child.pass, 1);
  assert.equal(child.maxRereads, 5);
  assert.equal(storage.groupCheckpoint(groupId).cursor, 10);
  assert.deepEqual(storage.recordGroup(groupId, 10, read, empty, childKey, boundary(read)), child);
  const next = { ...read, since: 10, first: 11, through: 21, more: false, post: { id: randomUUID(), seq: 20 } };
  const stalePage = { batchId: randomUUID(), expectedHeadBatchId: first.batchId };
  assert.throws(() => storage.recordGroup(groupId, 10, next, empty, stalePage, boundary(next)), /checkpoint changed/);
  const nextKey = { batchId: randomUUID(), expectedHeadBatchId: child.batchId };
  storage.recordGroup(groupId, 10, next, empty, nextKey, boundary(next));
  assert.deepEqual(storage.recordGroup(groupId, 10, read, empty, childKey, boundary(read)), child);
  assert.throws(() => storage.recordGroup(groupId, 21, next, empty, {
    batchId: randomUUID(), parentBatchId: child.batchId, expectedHeadBatchId: nextKey.batchId,
  }, boundary(next)), /latest/);
  const history = storage.groupCheckpoint(groupId);
  const erased = structuredClone(history);
  erased.batches[2].reports[0].changes[0] = { op: 'erased', decision: 'erased', operationId: history.batches[2].reports[0].changes[0].operationId };
  assert.deepEqual(checkpoints.inspectGroupReviewCheckpoint(groupId, erased), erased);
  writeFileSync(file, JSON.stringify(erased));
  assert.throws(() => storage.recordGroup(groupId, 0, source, full, { batchId: first.batchId }, boundary()), /permanently erased/);
  const invented = structuredClone(history);
  for (const card of invented.batches[2].reports) {
    for (const item of card.changes) Object.assign(item, { decision: 'rejected' });
  }
  assert.throws(() => checkpoints.inspectGroupReviewCheckpoint(groupId, invented), /invalid automatic/i);
});

test('strict Group inspection rejects wrong keys, hidden fields, cursor and batch corruption', t => {
  const { storage, file, groupId, source, boundary } = fixture(t);
  storage.recordGroup(groupId, 0, source, full, { batchId: randomUUID() }, boundary());
  const raw = storage.groupCheckpoint(groupId);
  assert.deepEqual(checkpoints.inspectGroupReviewCheckpoint(groupId, raw), raw);
  assert.throws(() => checkpoints.inspectGroupReviewCheckpoint(randomUUID(), raw), /Group/);
  assert.throws(() => checkpoints.inspectReviewCheckpoint(groupId, raw));
  assert.throws(() => checkpoints.inspectGroupReviewCheckpoint(groupId, { ...raw, cursor: source.settledThrough }), /cursor/);
  const hidden = structuredClone(raw);
  Object.assign(hidden.batches[0].reports[1].changes[0], { raw: 'Do not copy this field' });
  assert.throws(() => checkpoints.inspectGroupReviewCheckpoint(groupId, hidden), /unrecognized/i);
  const corrupt = structuredClone(raw);
  corrupt.batches[0].reports[1].id = corrupt.batches[0].reports[0].id;
  assert.throws(() => checkpoints.inspectGroupReviewCheckpoint(groupId, corrupt), /duplicate/i);
  const removeWithText = structuredClone(raw);
  removeWithText.batches[0].reports[1].changes[0] = {
    op: 'remove', id: 'note-1', before: 'Original', decision: 'approved', operationId: randomUUID(), acceptedText: 'Unrelated text',
  };
  assert.throws(() => checkpoints.inspectGroupReviewCheckpoint(groupId, removeWithText), /invalid Group review decision/i);
  writeFileSync(file, JSON.stringify(hidden));
  assert.throws(() => storage.groupCheckpoint(groupId), /unrecognized/i);
});

test('a verified new page can follow an unreproducible old input', t => {
  const { storage, groupId, source, boundary } = fixture(t);
  const initial = storage.recordGroup(groupId, 0, source, full, { batchId: randomUUID() }, boundary());
  const next = { ...source, since: 10, first: 12, through: 21, more: false, post: null, inputHash: 'b'.repeat(64) };
  const saved = storage.recordGroup(groupId, 10, next, empty, { batchId: randomUUID(), expectedHeadBatchId: initial.batchId }, {
    ...boundary(), verify: (_source, previous) => {
      assert.deepEqual(previous, source);
      return { evidence: next, notes: [], priorInput: 'unavailable' };
    },
  });
  assert.equal(saved.source.through, 21);
  assert.equal(storage.groupCheckpoint(groupId).cursor, 21);
});

test('the Group digest binds the ordered redacted context, speech roles and event IDs', () => {
  const a = { id: randomUUID(), seq: 4, who: 'bot' as const, text: 'Context' };
  const b = { id: randomUUID(), seq: 7, who: 'user' as const, text: '覚書' };
  const hash = checkpoints.groupReviewInputHash({ earlier: [a], fresh: [b] });
  assert.match(hash, /^[a-f0-9]{64}$/);
  assert.equal(checkpoints.groupReviewInputHash({ earlier: [a], fresh: [b] }), hash);
  assert.notEqual(checkpoints.groupReviewInputHash({ earlier: [b], fresh: [a] }), hash);
  assert.notEqual(checkpoints.groupReviewInputHash({ earlier: [a], fresh: [{ ...b, id: randomUUID() }] }), hash);
  assert.notEqual(checkpoints.groupReviewInputHash({ earlier: [{ ...a, text: 'Changed context' }], fresh: [b] }), hash);
});

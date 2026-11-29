import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import {
  inspectReviewCheckpoint, ReviewCheckpoints, reviewRangeErased, scrubArchivedReviewErasure,
  type ReviewEvidence, type ReviewReport,
} from '../../../src/bots/review-checkpoints.ts';

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'tb-review-checkpoints-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const conversationId = randomUUID();
  const evidence: ReviewEvidence = {
    purpose: 'bot-memory-review', botId: randomUUID(), configRevision: 4, scopeRevision: 'notes-v1',
    conversationId, threadId: randomUUID(), provider: 'claude', model: 'fixture-model', accountId: 'fixture-account',
    first: 20, through: 22,
  };
  return { home, conversationId, evidence };
}

test('the source, candidates and cursor survive restart in the same checkpoint', t => {
  const { home, conversationId, evidence } = fixture(t);
  const storage = new ReviewCheckpoints(home);
  const saved = storage.record(evidence, 0, { rejected: 1, changes: [{ op: 'add', text: '日本語で見出しを短くする' }] });
  const reopened = new ReviewCheckpoints(home);
  assert.equal(reopened.cursor(conversationId), 22);
  assert.deepEqual(reopened.reports(conversationId), [saved]);
  assert.deepEqual(saved?.source, evidence);
  assert.deepEqual(saved?.changes[0], { op: 'add', text: '日本語で見出しを短くする', decision: 'pending' });
  assert.throws(() => reopened.record(evidence, 0, { rejected: 0, changes: [] }), /checkpoint changed/);
});

test('a failed save never advances a review, and a diagnostic keeps only safe fields', t => {
  const { home, conversationId, evidence } = fixture(t);
  const storage = new ReviewCheckpoints(home, () => { throw new Error('fixture write failure'); });
  assert.throws(() => storage.record(evidence, 0, { rejected: 1, changes: [], diagnostic: 'invalid-reply' }), /fixture write failure/);
  assert.equal(storage.cursor(conversationId), 0);
  const reopened = new ReviewCheckpoints(home);
  reopened.record(evidence, 0, {
    rejected: 0, changes: [], diagnostic: 'invalid-reply',
    ...{ raw: 'fixture that must never be stored' },
  });
  assert.doesNotMatch(readFileSync(join(home, `${conversationId}.json`), 'utf8'), /fixture that must never be stored/);
  assert.equal(reopened.cursor(conversationId), 22);
});

test('a retried decision cannot overwrite an earlier, different one', t => {
  const { home, conversationId, evidence } = fixture(t);
  const storage = new ReviewCheckpoints(home);
  const saved = storage.record(evidence, 0, { rejected: 0, changes: [{ op: 'add', text: 'Keep this' }] })!;
  const op = randomUUID();
  storage.reject(conversationId, saved.id, 0, op);
  storage.reject(conversationId, saved.id, 0, op);
  assert.throws(() => storage.reject(conversationId, saved.id, 0, randomUUID()), /already decided/);
  assert.deepEqual(new ReviewCheckpoints(home).reports(conversationId)[0].changes[0], { op: 'add', text: 'Keep this', decision: 'rejected', operationId: op });
});

test('all the proposals in a full answer survive as one checkpoint without changing card size', t => {
  const { home, conversationId, evidence } = fixture(t);
  const result = { rejected: 1, usage: { outputTokens: 50 },
    changes: Array.from({ length: 10 }, (_, index) => ({ op: 'add' as const, text: `Keep example ${index + 1}` })) };
  let attempts = 0;
  const failing = new ReviewCheckpoints(home, () => { attempts++; throw new Error('fixture write failure'); });
  assert.throws(() => failing.record(evidence, 0, result), /fixture write failure/);
  assert.equal(attempts, 1);
  assert.equal(failing.cursor(conversationId), 0);
  assert.deepEqual(failing.reports(conversationId), []);

  const initial = new ReviewCheckpoints(home).record(evidence, 0, result);
  const reopened = new ReviewCheckpoints(home);
  const rows = reopened.reports(conversationId);
  assert.equal(reopened.cursor(conversationId), evidence.through);
  assert.deepEqual(rows.map(row => row.changes.length), [8, 2]);
  assert.deepEqual(rows.flatMap(row => row.changes), result.changes.map(row => ({ ...row, decision: 'pending' })));
  assert.deepEqual(rows.map(row => row.usage), [{ outputTokens: 50 }, undefined]);
  const operation = randomUUID();
  assert.deepEqual(reopened.retry(evidence, result, initial.id, operation), reopened.retry(evidence, result, initial.id, operation));
  assert.equal(reopened.reports(conversationId).length, 4);
  assert.equal(reopened.cursor(conversationId), evidence.through);
  reopened.reconcile(conversationId, [{ ...evidence, reportId: rows[1].id, index: 0, operationId: randomUUID(), erased: true }]);
  assert.throws(() => reopened.retry(evidence, result, initial.id, randomUUID()), /permanently erased/);
});

test('recovery erases the approved proposal and pending edits to the same note without renumbering other proposals', t => {
  const { home, conversationId, evidence } = fixture(t);
  const storage = new ReviewCheckpoints(home);
  const selected = '合成覚書。玄関の目印は青い箱。';
  const report = storage.record(evidence, 0, { rejected: 0, changes: [
    { op: 'add', text: selected },
    { op: 'edit', id: 'selected-note', before: selected, text: '合成の編集案。' },
    { op: 'add', text: '残す別の提案。' },
  ] });
  const receipt = { ...evidence, reportId: report.id, index: 0, operationId: randomUUID(), acceptedText: selected };
  storage.reconcile(conversationId, [receipt]);
  (new ReviewCheckpoints(home)).reconcile(conversationId, [{ ...receipt, acceptedText: undefined, erased: true }], new Set(['selected-note']));
  const reopened = new ReviewCheckpoints(home);
  const [updated] = reopened.reports(conversationId);
  assert.deepEqual(updated.changes, [
    { op: 'erased', decision: 'erased', operationId: receipt.operationId },
    { op: 'erased', decision: 'erased' },
    { op: 'add', text: '残す別の提案。', decision: 'pending' },
  ]);
  reopened.reconcile(conversationId, [receipt]);
  assert.doesNotMatch(readFileSync(join(home, `${conversationId}.json`), 'utf8'), /青い箱|合成の編集案/);
  assert.equal(reopened.cursor(conversationId), evidence.through);
  assert.throws(() => reopened.retry(evidence, { rejected: 0, changes: [] }, report.id, randomUUID()), /permanently erased/);
});

const empty = { rejected: 0, changes: [] };
const full = { rejected: 1, changes: Array.from({ length: 9 }, (_, index) => ({ op: 'add' as const, text: `Keep fixture ${index + 1}` })) };
const hashed = (source: ReviewEvidence): ReviewEvidence => ({ ...source, inputHash: 'ab'.repeat(32) });
const firstBatch = (maxRereads: 4 | 5 = 5) => ({ batchId: randomUUID(), pass: 0, maxRereads });

function settle(storage: ReviewCheckpoints, row: ReviewReport) {
  storage.reconcile(row.source.conversationId, row.changes.map((_, index) => ({
    ...row.source, reportId: row.id, index, operationId: randomUUID(),
  })));
}

test('reread waits for the last split card and commits the extension and all child cards exactly once', t => {
  const { home, conversationId, evidence } = fixture(t);
  const source = hashed(evidence);
  const extended = { ...source, through: 25, inputHash: 'cd'.repeat(32), scopeRevision: 'notes-v2' };
  const automatic = firstBatch();
  const storage = new ReviewCheckpoints(home);
  const initial = storage.record(source, 0, full, automatic);
  const file = join(home, `${conversationId}.json`);
  const oldRows = storage.reports(conversationId);
  assert.equal(oldRows[0].id, initial.id);
  assert.deepEqual(oldRows.map(row => row.automatic), [automatic, automatic]);
  assert.deepEqual(oldRows.map(row => row.source), [source, source]);
  settle(storage, oldRows[0]);
  assert.throws(() => storage.recordReread(extended, 22, full, automatic.batchId), /pending|decided/);
  storage.reject(conversationId, oldRows[1].id, 0, randomUUID());
  const before = readFileSync(file, 'utf8');
  let calls = 0;
  const failing = new ReviewCheckpoints(home, () => { calls++; throw new Error('fixture child write failed'); });
  assert.throws(() => failing.recordReread(extended, 22, full, automatic.batchId), /fixture child write failed/);
  assert.equal(calls, 1);
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(new ReviewCheckpoints(home).cursor(conversationId), 22);

  const reopened = new ReviewCheckpoints(home, (...args) => { calls++; atomicWriteFileSync(...args); });
  const child = reopened.recordReread(extended, 22, { ...full, ...{ raw: 'not stored' } }, automatic.batchId);
  assert.deepEqual(reopened.recordReread(extended, 22, full, automatic.batchId), child);
  assert.equal(calls, 2);
  const loaded = new ReviewCheckpoints(home);
  const batch = loaded.latestAutomatic(conversationId);
  assert.ok(batch);
  const children = loaded.reports(conversationId).slice(0, 2);
  assert.deepEqual(batch, { batchId: child.automatic?.batchId, parentBatchId: automatic.batchId, pass: 1,
    maxRereads: 5, source: extended, reports: children });
  assert.equal(loaded.cursor(conversationId), 25);
  assert.deepEqual(children.map(row => row.automatic), [child.automatic, child.automatic]);
  assert.deepEqual(children.flatMap(row => row.changes), full.changes.map(item => ({ ...item, decision: 'pending' })));
  assert.doesNotMatch(readFileSync(file, 'utf8'), /not stored/);
});

test('a reread may repeat its exact input, not shrink it or reclaim an assigned cursor or newer automatic batch', t => {
  const { home, conversationId, evidence } = fixture(t);
  const storage = new ReviewCheckpoints(home);
  const source = hashed(evidence);
  const automatic = firstBatch(4);
  storage.record(source, 0, empty, automatic);
  const path = join(home, `${conversationId}.json`);
  const before = readFileSync(path, 'utf8');
  assert.throws(() => storage.recordReread(source, 22, empty, randomUUID()), /parent/i);
  assert.throws(() => storage.recordReread(source, 21, empty, automatic.batchId), /checkpoint changed/);
  assert.throws(() => storage.recordReread({ ...source, first: 21 }, 22, empty, automatic.batchId), /range/i);
  assert.throws(() => storage.recordReread({ ...source, through: 21 }, 22, empty, automatic.batchId), /range/i);
  assert.throws(() => storage.recordReread({ ...source, inputHash: 'cd'.repeat(32) }, 22, empty, automatic.batchId), /range/i);
  assert.equal(readFileSync(path, 'utf8'), before);
  const child = storage.recordReread(source, 22, empty, automatic.batchId);
  const manual = storage.retry(source, full, child.id, randomUUID());
  assert.equal(manual.automatic, undefined);
  assert.equal(storage.latestAutomatic(conversationId)?.batchId, child.automatic?.batchId);
  assert.deepEqual(storage.latestAutomatic(conversationId)?.reports, [child]);
  assert.equal(storage.reports(conversationId)[1].automatic, undefined);
  assert.equal(storage.cursor(conversationId), 22);

  storage.advance(conversationId, 22, 25);
  const next = { ...source, through: 28 };
  assert.throws(() => storage.recordReread(next, 25, empty, child.automatic!.batchId), /checkpoint changed/);
  const newer = firstBatch(4);
  const newerCard = storage.record({ ...next, first: 26 }, 25, empty, newer);
  assert.throws(() => storage.recordReread(next, 28, empty, child.automatic!.batchId), /latest/i);
  assert.deepEqual(storage.latestAutomatic(conversationId)?.reports, [newerCard]);
  assert.deepEqual(storage.recordReread(source, 22, empty, automatic.batchId), child);
});

test('both reread limits count the stored passes, not restarts', t => {
  const { home, conversationId, evidence } = fixture(t);
  const storage = new ReviewCheckpoints(home);
  for (const max of [5, 4] as const) {
    const cursor = storage.cursor(conversationId);
    const source = { ...hashed(evidence), first: cursor + 1, through: cursor + 2 };
    let card = storage.record(source, cursor, empty, firstBatch(max));
    for (let pass = 1; pass <= max; pass++) {
      const reopened = new ReviewCheckpoints(home);
      const parent = card.automatic!.batchId;
      card = reopened.recordReread(source, source.through, empty, parent);
      assert.deepEqual(card.automatic, { batchId: card.automatic?.batchId, parentBatchId: parent, pass, maxRereads: max });
    }
    assert.throws(() => storage.recordReread(source, source.through, empty, card.automatic!.batchId), /limit/i);
    assert.equal(storage.cursor(conversationId), source.through);
    assert.deepEqual(storage.reports(conversationId).filter(row => row.source.first === source.first).map(row => row.automatic?.pass),
      Array.from({ length: max + 1 }, (_, index) => max - index));
  }
});

test('unchanged approval persists the matched note, keeps an earlier decision and rejects a different target', t => {
  const { home, conversationId, evidence } = fixture(t);
  const storage = new ReviewCheckpoints(home);
  const matched = { op: 'add' as const, text: '既存の合成覚書', matchedEntryId: 'same-note', until: '2027-01-12' };
  const row = storage.record(evidence, 0, { rejected: 0, changes: [matched, { op: 'add', text: '別の提案' },
    { op: 'edit', id: 'same-note', before: matched.text, text: '編集案' }] });
  const op = randomUUID();
  assert.throws(() => storage.approveUnchanged(conversationId, row.id, 0, op, 'different-note'), /target/i);
  assert.throws(() => storage.approveUnchanged(conversationId, row.id, 2, op, 'same-note'), /add/i);
  const failing = new ReviewCheckpoints(home, () => { throw new Error('no-op write failed'); });
  assert.throws(() => failing.approveUnchanged(conversationId, row.id, 0, op, 'same-note', '既存の合成覚書'), /no-op write failed/);
  assert.deepEqual(storage.reports(conversationId)[0].changes[0], { ...matched, decision: 'pending' });
  storage.approveUnchanged(conversationId, row.id, 0, op, 'same-note', '既存の合成覚書');
  const reopened = new ReviewCheckpoints(home, () => assert.fail('replaying the same approval must not write'));
  reopened.approveUnchanged(conversationId, row.id, 0, op, 'same-note', '既存の合成覚書');
  assert.throws(() => reopened.approveUnchanged(conversationId, row.id, 0, op, 'same-note', '違う承認文'), /already decided/);
  assert.throws(() => reopened.approveUnchanged(conversationId, row.id, 0, randomUUID(), 'same-note'), /already decided/);
  assert.throws(() => reopened.approveUnchanged(conversationId, row.id, 1, op, 'same-note'), /another proposal/);
  assert.throws(() => reopened.reject(conversationId, row.id, 0, op), /already decided/);
  assert.deepEqual(reopened.reports(conversationId)[0].changes[0], {
    ...matched, decision: 'approved', operationId: op, acceptedText: '既存の合成覚書', retainedEntryId: 'same-note',
  });
});

test('erasing matched and retained IDs scrubs the same positions in live and archived reviews without cross-scope erasure', t => {
  const { home, conversationId, evidence } = fixture(t);
  const storage = new ReviewCheckpoints(home);
  const source = hashed(evidence);
  const root = firstBatch();
  const parent = storage.record(source, 0, { rejected: 0, changes: [{ op: 'add', text: 'Approved original', matchedEntryId: 'same-note' }] }, root);
  const op = randomUUID();
  storage.approveUnchanged(conversationId, parent.id, 0, op, 'same-note', 'Approved retained text');
  const childSource = { ...source, through: 31, inputHash: 'ef'.repeat(32) };
  const child = storage.recordReread(childSource, 22, { rejected: 0, changes: [
    { op: 'add', text: 'Pending duplicate', matchedEntryId: 'same-note' },
    { op: 'add', text: 'Unbound original text' },
    { op: 'edit', id: 'same-note', before: 'Sensitive before the edit', text: 'Proposed edit' },
    { op: 'remove', id: 'same-note', before: 'Sensitive before removal' },
    { op: 'add', text: 'Different note and ID', matchedEntryId: 'other-note' },
  ] }, root.batchId);
  const retainedOp = randomUUID();
  storage.approveUnchanged(conversationId, child.id, 1, retainedOp, 'same-note', 'Matching text after editing');
  const manual = storage.retry(childSource, empty, child.id, randomUUID());
  const separate = storage.record({ ...source, first: 32, through: 33 }, 31, {
    rejected: 0, changes: [{ op: 'add', text: 'Independent range', matchedEntryId: 'other-note' }],
  }, firstBatch(4));
  const otherSource = { ...source, conversationId: randomUUID(), botId: randomUUID(), threadId: randomUUID() };
  const other = storage.record(otherSource, 0, { rejected: 0, changes: [{ op: 'add', text: 'Same ID in other Bot', matchedEntryId: 'same-note' }] });
  const path = join(home, `${conversationId}.json`);
  const before = readFileSync(path, 'utf8');
  const link = { id: conversationId, botId: source.botId, threadId: source.threadId, operationId: randomUUID(), configRevision: 4 };
  assert.throws(() => storage.reconcile(conversationId, [], new Set(['same-note']), { ...link, botId: otherSource.botId }), /does not match/);
  assert.equal(readFileSync(path, 'utf8'), before);
  storage.eraseMemoryCopies(link.botId, [link], [{ id: randomUUID(), time: '2026-11-29', file: 'MEMORY.md', scope: 'own', op: 'erase', entryId: 'same-note' }]);

  const reopened = new ReviewCheckpoints(home);
  const erased = { op: 'erased', decision: 'erased' };
  const rows = reopened.reports(conversationId);
  assert.deepEqual(rows, [separate, manual, { ...child, changes: [erased, { ...erased, operationId: retainedOp }, erased, erased, child.changes[4]] },
    { ...parent, changes: [{ ...erased, operationId: op }] }]);
  assert.deepEqual(reopened.reports(otherSource.conversationId), [other]);
  assert.equal(reopened.cursor(conversationId), 33);
  assert.deepEqual(reopened.recordReread(childSource, 22, full, root.batchId), rows[2]);
  assert.equal(inspectReviewCheckpoint(otherSource.conversationId,
    JSON.parse(readFileSync(join(home, `${otherSource.conversationId}.json`), 'utf8'))).modern, true);
  const archived = scrubArchivedReviewErasure(before, link, [], 'same-note');
  assert.equal(readFileSync(path, 'utf8'), archived);
  assert.deepEqual(inspectReviewCheckpoint(conversationId, JSON.parse(archived)), { modern: true, reports: rows });
  assert.doesNotMatch(readFileSync(path, 'utf8'), /Approved|Pending duplicate|Unbound original|Sensitive|Proposed edit|Matching text/);
  assert.throws(() => reopened.retry(childSource, full, manual.id, randomUUID()), /permanently erased/);
  assert.equal(reviewRangeErased(rows, { ...source, first: 31, through: 37 }), true);
  assert.equal(reviewRangeErased(rows, separate.source), false);
  assert.equal(reviewRangeErased(rows, otherSource), false);
});

test('an erasure in an older input blocks a child already in flight and Retry on an extended child', t => {
  const { home, conversationId, evidence } = fixture(t);
  const storage = new ReviewCheckpoints(home);
  const source = hashed(evidence);
  const root = firstBatch();
  const parent = storage.record(source, 0, { rejected: 0, changes: [{ op: 'add', text: 'Source proposal', matchedEntryId: 'to-erase' }] }, root);
  storage.approveUnchanged(conversationId, parent.id, 0, randomUUID(), 'to-erase');
  const childSource = { ...source, through: 27, inputHash: 'cd'.repeat(32) };
  const child = storage.recordReread(childSource, 22, empty, root.batchId);
  storage.reconcile(conversationId, [], new Set(['to-erase']));
  const before = storage.reports(conversationId);
  assert.throws(() => storage.recordReread({ ...childSource, through: 30 }, 27, full, child.automatic!.batchId), /permanently erased/);
  assert.throws(() => storage.retry(childSource, full, child.id, randomUUID()), /permanently erased/);
  assert.deepEqual(storage.reports(conversationId), before);
  assert.equal(storage.cursor(conversationId), 27);
});

test('checkpoint inspection recognizes modern fields and checks every card and the automatic chain', t => {
  const { home, conversationId, evidence } = fixture(t);
  const storage = new ReviewCheckpoints(home);
  const file = join(home, `${conversationId}.json`);
  const inspect = inspectReviewCheckpoint;
  const legacy = storage.record(evidence, 0, full);
  const oldRaw = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(inspect(conversationId, oldRaw), { modern: false, reports: storage.reports(conversationId) });
  const hashOnlySource = { ...hashed(evidence), first: 23, through: 24 };
  storage.retry(evidence, empty, legacy.id, randomUUID());
  storage.record(hashOnlySource, 22, empty);
  assert.equal(inspect(conversationId, JSON.parse(readFileSync(file, 'utf8'))).modern, true);
  const source = { ...hashed(evidence), first: 25, through: 26 };
  const root = firstBatch(4);
  assert.throws(() => storage.record({ ...source, inputHash: undefined }, 24, full, root));
  assert.throws(() => storage.record({ ...source, inputHash: 'not-a-hash' }, 24, full, root));
  assert.throws(() => storage.record(source, 24, full, { ...root, pass: 1 }));
  assert.equal(storage.cursor(conversationId), 24);
  storage.record(source, 24, full, root);
  storage.latestAutomatic(conversationId)?.reports.forEach(row => settle(storage, row));
  storage.recordReread({ ...source, through: 29, inputHash: 'ef'.repeat(32) }, 26, full, root.batchId);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(inspect(conversationId, raw), { modern: true, reports: storage.reports(conversationId) });
  assert.throws(() => inspect(randomUUID(), raw));
  const malformed = [
    { source: { ...raw.reports[1].source, conversationId: randomUUID() } },
    { source: { ...raw.reports[1].source, botId: randomUUID() } },
    { source: { ...raw.reports[1].source, through: 30 } },
    { source: { ...raw.reports[1].source, inputHash: 'cd'.repeat(32) } },
    { automatic: { ...raw.reports[1].automatic, parentBatchId: randomUUID() } },
    { id: raw.reports[0].id },
    { changes: [{ op: 'add', text: 'malformed decision', decision: 'rejected', retainedEntryId: 'same-note' }] },
  ];
  for (const fields of malformed) {
    const bad = structuredClone(raw);
    Object.assign(bad.reports[1], fields);
    assert.throws(() => inspect(conversationId, bad), JSON.stringify(fields));
  }
  const dangling = { ...raw, reports: raw.reports.filter((row: ReviewReport) => row.automatic?.batchId !== root.batchId) };
  assert.throws(() => inspect(conversationId, dangling), /parent/i);
  const link = { id: conversationId, botId: evidence.botId, threadId: evidence.threadId, operationId: randomUUID(), configRevision: 4 };
  const oldText = JSON.stringify(oldRaw) + '\n';
  assert.equal(scrubArchivedReviewErasure(oldText, link, [], 'absent-note'), oldText);
  oldRaw.reports[1].changes[0].unknown = 'unrecognized field';
  assert.throws(() => inspect(conversationId, oldRaw), /unrecognized Bot review/);
  assert.throws(() => scrubArchivedReviewErasure(JSON.stringify(oldRaw), link, [], 'absent-note'), /unrecognized Bot review/);
});

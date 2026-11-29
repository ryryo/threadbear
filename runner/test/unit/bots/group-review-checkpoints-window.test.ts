import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { ReviewCheckpoints, inspectArchivedGroupReview, inspectGroupReviewCheckpoint, type GroupReviewEvidence } from '../../../src/bots/review-checkpoints.ts';

test('the Group first window is verified, protected, archived with its own ledger, and consumed atomically', t => {
  const root = mkdtempSync(join(tmpdir(), 'tb-group-first-window-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const groupId = randomUUID();
  const post = { id: randomUUID(), seq: 2 };
  const range = { since: 1, first: 2, through: 3, settledThrough: 4, more: false, post, inputHash: 'a'.repeat(64) };
  const window = { ...range, ownerTextHash: 'b'.repeat(64) };
  const source: GroupReviewEvidence = { ...range, purpose: 'group-memory-review', groupId, groupName: 'Desk',
    scope: { kind: 'group', id: groupId }, groupRevision: 1, keeperId: randomUUID(), configRevision: 2, scopeRevision: 'v1',
    language: 'ja', provider: 'claude', model: 'fixture-model', accountId: 'fixture-account' };
  const file = join(root, `group-${groupId}.json`);
  const log: string[] = [];
  const protect = () => { log.push('protect'); return true as const; };
  const storage = new ReviewCheckpoints(root, (file, body, mode) => {
    log.push('write');
    atomicWriteFileSync(file, body, mode);
  });
  assert.throws(() => storage.openGroupFirstWindow(groupId, window, { verify: () => undefined, protect }), /verified/);
  assert.throws(() => storage.openGroupFirstWindow(groupId, window, { verify: () => window, protect: () => { throw new Error('format refused'); } }), /format refused/);
  assert.deepEqual(log, []);
  assert.equal(existsSync(file), false);
  storage.openGroupFirstWindow(groupId, window, { verify: () => window, protect });
  storage.openGroupFirstWindow(groupId, window, { verify: () => window, protect });
  assert.deepEqual(log, ['protect', 'write']);
  const raw = readFileSync(file, 'utf8');
  const reopened = new ReviewCheckpoints(root);
  assert.deepEqual(reopened.groupCheckpoint(groupId), { groupId, cursor: 0, batches: [], firstWindow: window });
  assert.throws(() => inspectGroupReviewCheckpoint(groupId, { ...JSON.parse(raw), firstWindow: { ...window, text: 'private' } }), /unrecognized/i);
  assert.throws(() => inspectGroupReviewCheckpoint(groupId, { ...JSON.parse(raw), cursor: range.through }), /cursor|first window/i);
  assert.throws(() => inspectGroupReviewCheckpoint(randomUUID(), JSON.parse(raw)), /Group/);
  const at = '2026-11-27T00:00:00.000Z';
  const state = { group: { id: groupId, title: 'Desk', revision: 1, adminId: source.keeperId, memberIds: [source.keeperId], teamId: randomUUID() },
    frozen: false, posts: [], batches: [], threads: {} };
  const threadId = randomUUID();
  const events = [
    { seq: 1, id: randomUUID(), kind: 'group-created', at },
    { ...post, kind: 'post', at, operationId: 'human-operation', text: 'Keep the checklist', calleeIds: [source.keeperId], ordered: false },
    { seq: 3, id: randomUUID(), kind: 'result', outcome: 'done', at, threadId, memberId: source.keeperId,
      result: { text: 'Understood', source: { threadId, seq: 8 } } },
    { seq: 4, id: randomUUID(), kind: 'stopped', at },
    { seq: 5, id: groupId, kind: 'state', state },
  ];
  const ledger = (rows: unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
  assert.deepEqual(inspectArchivedGroupReview(groupId, raw, ledger(events)).firstWindow, window);
  assert.throws(() => inspectArchivedGroupReview(groupId, raw, ledger(events.map(row => row.seq === post.seq ? { ...row, id: randomUUID() } : row))), /ledger/);
  const archived = (firstWindow: unknown) => inspectArchivedGroupReview(groupId, JSON.stringify({ ...JSON.parse(raw), firstWindow }), ledger(events));
  assert.throws(() => archived({ ...window, through: 4 }), /ledger/, 'a stop event is not a selected review line');
  assert.throws(() => archived({ ...window, through: post.seq, post: null }), /ledger/, 'a human endpoint cannot be bound to no post');
  const key = { batchId: randomUUID() };
  const result = { rejected: 0, changes: [] };
  const wrong = { ...source, inputHash: 'c'.repeat(64) };
  assert.throws(() => reopened.recordGroup(groupId, 0, wrong, result, key, { verify: () => ({ evidence: wrong, notes: [], firstWindow: window }), protect }), /first window/i);
  assert.throws(() => reopened.recordGroup(groupId, 0, source, result, key, { verify: () => ({ evidence: source, notes: [] }), protect }), /first window/i);
  const boundary = { verify: () => ({ evidence: source, notes: [], firstWindow: window }), protect };
  const failing = new ReviewCheckpoints(root, () => { throw new Error('atomic commit failed'); });
  assert.throws(() => failing.recordGroup(groupId, 0, source, result, key, boundary), /atomic commit failed/);
  assert.equal(readFileSync(file, 'utf8'), raw);
  const batch = reopened.recordGroup(groupId, 0, source, result, key, boundary);
  assert.deepEqual(reopened.groupCheckpoint(groupId), { groupId, cursor: range.through, batches: [batch] });
  assert.throws(() => inspectGroupReviewCheckpoint(groupId, { ...reopened.groupCheckpoint(groupId), firstWindow: window }), /first window/i);
});

test('a replacement reads from the saved first position and commits only after its authority is verified again', t => {
  const root = mkdtempSync(join(tmpdir(), 'tb-group-first-replacement-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const groupId = randomUUID();
  const post = { id: randomUUID(), seq: 3 };
  const range = { since: 1, first: 2, through: 6, settledThrough: 7, more: false, post, inputHash: 'a'.repeat(64) };
  const firstWindow = { ...range, ownerTextHash: 'b'.repeat(64) };
  const storage = new ReviewCheckpoints(root);
  const yes = () => true as const;
  storage.openGroupFirstWindow(groupId, firstWindow, { verify: () => firstWindow, protect: yes });
  const file = join(root, `group-${groupId}.json`);
  const saved = readFileSync(file, 'utf8');
  const source: GroupReviewEvidence = { ...range, since: 2, first: 3, through: 5, inputHash: 'c'.repeat(64),
    purpose: 'group-memory-review', groupId, groupName: 'Desk', scope: { kind: 'group', id: groupId },
    groupRevision: 2, keeperId: randomUUID(), configRevision: 2, scopeRevision: 'empty',
    language: 'en', provider: 'claude', model: 'fixture', accountId: 'fixture' };
  const changes = { rejected: 0, changes: [] };
  const key = { batchId: randomUUID() };
  const proof = (old = firstWindow) => ({ evidence: source, notes: [], replacesFirstWindow: old });
  assert.throws(() => storage.recordGroup(groupId, 0, source, changes, key, {
    protect: yes, verify: () => proof({ ...firstWindow, inputHash: 'd'.repeat(64) }),
  }), /first window/i);
  let authorized = true;
  assert.throws(() => storage.recordGroup(groupId, 0, source, changes, key, {
    protect: () => { authorized = false; return true; },
    verify: () => authorized ? proof() : undefined,
  }), /could not be verified/);
  assert.equal(readFileSync(file, 'utf8'), saved);
  const failWrite = new ReviewCheckpoints(root, () => { throw new Error('restart during commit'); });
  assert.throws(() => failWrite.recordGroup(groupId, 0, source, changes, key, { protect: yes, verify: () => proof() }), /restart during commit/);
  assert.equal(readFileSync(file, 'utf8'), saved);
  storage.recordGroup(groupId, 0, source, changes, key, { protect: yes, verify: () => proof() });
  const reopened = new ReviewCheckpoints(root).groupCheckpoint(groupId);
  assert.equal(reopened.firstWindow, undefined);
  assert.equal(reopened.cursor, 5, 'the cursor stops at the page actually read, not the old end');
  assert.deepEqual(reopened.batches[0].source, source);
});

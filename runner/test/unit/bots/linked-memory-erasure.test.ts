import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { LinkedMemoryErasure, type LinkedMemoryErasureOptions, type LinkedMemoryErasureConfirmation } from '../../../src/bots/linked-memory-erasure.ts';
import type { MemoryHistoryRow, MemoryMoveLink, MemoryMoveHistoryResult } from '../../../src/bots/memory-move-history.ts';

const owner = { workspaceId: '00000000-0000-4000-8000-000000000001', ownerRunnerId: 'runner-1', epoch: 4 };
const bot = { kind: 'bot', id: '00000000-0000-4000-8000-000000000002' } as const;
const team = { kind: 'team', id: '00000000-0000-4000-8000-000000000003' } as const;
const unrelated = { kind: 'group', id: bot.id } as const;
const row = (scope: MemoryHistoryRow['scope'], fingerprint: string): MemoryHistoryRow => ({
  scope, target: { file: 'MEMORY.md', entryId: 'same-id', fingerprint: fingerprint.repeat(64) },
});
const selection = row(bot, 'a');
const earlier = row(bot, 'b');
const destination = row(team, 'c');
const adopted: MemoryMoveLink = { operationId: 'adoption', from: earlier, to: destination, sourceRevision: 'from',
  destinationRevision: 'to', destination: 'adopted' };
const allAcks = { localCopies: true, managedBackups: true, mirror: true, retiredSources: true, devices: true };
const parentId = 'confirmed-erasure';
const time = '2026-11-28T12:00:00.000Z';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'linked-erasure-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'linked-memory-erasures.json');
  const key = (scope: MemoryHistoryRow['scope']) => `${scope.kind}:${scope.id}`;
  const heads = new Map([[key(bot), 'bot-head'], [key(team), 'team-head'], [key(unrelated), 'other-head']]);
  const notes = new Map([[key(bot), 'source-private-body'], [key(team), 'destination-private-body'], [key(unrelated), 'untouched-private-body']]);
  const calls: Parameters<LinkedMemoryErasureOptions['eraseLocal']>[0][] = [];
  const receipts = new Map<string, { revision: string; scope: string }>();
  let ownerNow = { ...owner };
  let available = true;
  let lineageAvailable = true;
  let loseAck = false;
  let localFailure: string | undefined;
  let runFence: (() => void) | undefined;
  let acks = { ...allAcks };
  let protecting = 0;
  let consulted = 0;
  const options: LinkedMemoryErasureOptions = {
    root, now: () => time, identity: () => ownerNow, canWrite: () => available, protect: () => { protecting++; },
    historyForErasure: (start, confirmations): MemoryMoveHistoryResult => {
      consulted++;
      if (!lineageAvailable) return { status: 'blocked', reason: 'history-unavailable', scope: team };
      if (start.scope.kind === unrelated.kind) return { status: 'exact', rows: [row(unrelated, 'a')],
        origins: [{ row: row(unrelated, 'a'), revision: 'other-origin' }], moves: [] };
      if (!confirmations.has(adopted.operationId)) return { status: 'blocked', reason: 'adoption-confirmation-required', adoptions: [adopted] };
      return { status: 'exact', rows: [selection, destination, earlier], origins: [{ row: earlier, revision: 'origin-bot' },
        { row: destination, revision: 'origin-team' }], moves: [adopted] };
    },
    revision: (scope) => heads.get(key(scope))!,
    validateLocal: child => {
      if (!receipts.has(child.operationId)) {
        assert.equal(heads.get(key(child.scope)), child.expectedRevision, 'the ordinary erase checks the expected revision');
      }
    },
    eraseLocal: (child, beforeWrite) => {
      calls.push(child);
      const k = key(child.scope);
      const saved = receipts.get(child.operationId);
      if (saved) {
        assert.equal(saved.scope, k);
        return saved;
      }
      assert.equal(heads.get(k), child.expectedRevision, 'the ordinary erase checks the expected revision');
      assert.ok(readFileSync(file, 'utf8').includes(child.operationId), 'child must already be on disk');
      if (localFailure === k) throw new Error('journal disk failure');
      runFence?.();
      beforeWrite();
      assert.ok(notes.delete(k), 'only erase each live child once');
      const receipt = { scope: k, revision: `erased-${k}` };
      heads.set(k, receipt.revision);
      receipts.set(child.operationId, receipt);
      if (loseAck) { loseAck = false; throw new Error('lost child acknowledgement'); }
      return receipt;
    },
    confirmAcknowledgements: async (children, assertOwner) => {
      assertOwner();
      assert.deepEqual(children.map(c => c.revision), children.map(c => receipts.get(c.operationId)?.revision));
      return acks;
    },
  };
  const create = (overrides: Partial<LinkedMemoryErasureOptions> = {}) => new LinkedMemoryErasure({ ...options, ...overrides });
  const confirmation = (service: LinkedMemoryErasure, start = selection) => {
    const preview = service.prepare(start, start.scope.kind === unrelated.kind ? [] : [adopted.operationId]);
    assert.equal(preview.status, 'ready');
    return preview.confirmation;
  };
  const begin = (service: LinkedMemoryErasure, approved: LinkedMemoryErasureConfirmation = confirmation(service), operationId = parentId) =>
    service.begin({ operationId, confirmation: approved });
  return { root, file, create, options, calls, receipts, notes, heads, key, begin, confirmation,
    protecting: () => protecting, consulted: () => consulted,
    setIdentity: (value: typeof owner) => { ownerNow = value; }, setAvailable: (value: boolean) => { available = value; },
    setLineageAvailable: (value: boolean) => { lineageAvailable = value; }, loseNextAck: () => { loseAck = true; },
    failLocal: (scope?: MemoryHistoryRow['scope']) => { localFailure = scope && key(scope); },
    beforeChildWrite: (fn: () => void) => { runFence = fn; }, setAcks: (value: typeof allAcks) => { acks = value; },
  };
}

test('binds the owner confirmation to every revision, exact scope, and adopted move', (t) => {
  const f = fixture(t);
  const service = f.create();
  assert.equal(service.prepare(selection).status, 'blocked');
  assert.throws(() => service.prepare(selection, ['adoption', 'unrelated-adoption']), /adopted rows/i);
  const approved = f.confirmation(service);
  assert.throws(() => f.begin(service, { ...approved, confirmedAdoptions: [] }), /confirm/i);
  assert.throws(() => f.begin(service, { ...approved, start: row(unrelated, 'a'), confirmedAdoptions: [] }), /confirm/i);
  f.heads.set(f.key(team), 'team-changed-after-preview');
  assert.throws(() => f.begin(service, approved), /confirm/i);
  assert.equal(f.protecting(), 0);
  assert.throws(() => readFileSync(f.file), { code: 'ENOENT' });
  assert.deepEqual(f.calls, []);
});

test('rejects foreign workspace, owner Runner, stale epoch, and operation ID reuse even when completed', async (t) => {
  const f = fixture(t);
  const service = f.create();
  const approved = f.confirmation(service);
  for (const identity of [{ ...owner, workspaceId: bot.id }, { ...owner, ownerRunnerId: 'wrong' }, { ...owner, epoch: 5 }]) {
    f.setIdentity(identity);
    assert.throws(() => f.begin(service, approved), /owner/i);
  }
  f.setIdentity(owner);
  assert.deepEqual(f.begin(service, approved), { done: false });
  const different = f.confirmation(service, row(unrelated, 'a'));
  assert.throws(() => f.begin(service, different), /operation ID/i);
  f.setIdentity({ ...owner, workspaceId: bot.id });
  await assert.rejects(service.resume(parentId), /owner/i);
  assert.deepEqual(f.calls, []);
  f.setIdentity(owner);
  assert.deepEqual(await service.resume(parentId), { done: true });
  const reopened = f.create();
  assert.deepEqual(f.begin(reopened, approved), { done: true });
  assert.throws(() => f.begin(reopened, different), /operation ID/i);
  f.setIdentity({ ...owner, epoch: 5 });
  assert.throws(() => f.begin(reopened, f.confirmation(reopened, row(unrelated, 'a'))), /operation ID/i);
  assert.deepEqual(reopened.pendingOperations(), []);
});

test('does not erase after a failed initial write or when a newly stale child has no receipt', async (t) => {
  const f = fixture(t);
  const blockedRoot = join(f.root, 'not-a-directory');
  writeFileSync(blockedRoot, 'x');
  const service = f.create({ root: blockedRoot });
  assert.throws(() => f.begin(service), { code: 'ENOTDIR' });
  const failing = f.create({ writeFile: () => { throw new Error('initial write failed'); } });
  assert.throws(() => f.begin(failing), /initial write failed/);
  assert.equal(await f.create().resume(parentId), undefined);
  assert.deepEqual(f.calls, []);
  const reopened = f.create();
  f.begin(reopened);
  f.heads.set(f.key(bot), 'changed-after-admission');
  await assert.rejects(reopened.resume(parentId), /expected revision/);
  assert.equal(f.receipts.size, 0);
  assert.deepEqual(reopened.pendingOperations(), [parentId]);
});

test('restarts from the saved exact children after local disk failure and lost child acknowledgement', async (t) => {
  const f = fixture(t);
  const service = f.create();
  const approved = f.confirmation(service);
  f.begin(service, approved);
  const saved = readFileSync(f.file, 'utf8');
  assert.doesNotMatch(saved, /private-body/);
  assert.match(saved, new RegExp(earlier.target.fingerprint));
  assert.match(saved, new RegExp(destination.target.fingerprint));
  assert.throws(() => service.assertSettled(team), /erasure/i);
  service.assertSettled(unrelated);
  f.loseNextAck();
  await assert.rejects(service.resume(parentId), /lost child acknowledgement/);
  assert.equal(f.receipts.size, 1);
  assert.deepEqual(service.pendingOperations(), [parentId]);
  f.setLineageAvailable(false);
  f.failLocal(team);
  const beforeRecovery = f.consulted();
  const reopened = f.create();
  assert.deepEqual(f.begin(reopened, approved), { done: false });
  await assert.rejects(reopened.resume(parentId), /journal disk failure/);
  assert.equal(f.calls[0].operationId, f.calls[1].operationId);
  assert.equal(f.calls[0].expectedRevision, f.calls[1].expectedRevision);
  f.failLocal();
  assert.deepEqual(await f.create().resume(parentId), { done: true });
  assert.equal(f.consulted(), beforeRecovery, 'do not reconstruct or expand lineage on replay');
  assert.deepEqual(f.calls.map(c => c.scope), [bot, bot, team, team]);
  assert.equal(f.calls[2].operationId, f.calls[3].operationId);
  assert.notEqual(f.calls[0].operationId, f.calls[2].operationId);
  assert.equal(f.notes.get(f.key(unrelated)), 'untouched-private-body');
  f.create().assertSettled(team);
});

test('preflights all children before touching any local copy, even when an edit leaves revision unchanged', async (t) => {
  const f = fixture(t);
  const file = join(f.root, 'team-MEMORY.md');
  const selected = '- Exact selected row\n';
  writeFileSync(file, selected);
  const service = f.create({ validateLocal: child => {
    if (child.scope.kind === 'team' && readFileSync(file, 'utf8') !== selected) {
      throw new Error('The approved note row changed.');
    }
    f.options.validateLocal(child);
  } });
  f.begin(service);
  writeFileSync(file, '- Hand-edited row with the same ID\n');
  await assert.rejects(service.resume(parentId), /approved note row changed/i);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(service.pendingOperations(), [parentId]);
  assert.equal(f.notes.get(f.key(bot)), 'source-private-body');
  writeFileSync(file, selected);
  assert.deepEqual(await service.resume(parentId), { done: true });
});

test('recovers if the child or completion progress write fails; a local receipt is not completion', async (t) => {
  const f = fixture(t);
  f.begin(f.create());
  const failProgress = f.create({ writeFile: () => { throw new Error('progress write failed'); } });
  await assert.rejects(failProgress.resume(parentId), /progress write failed/);
  assert.equal(f.receipts.size, 1);
  f.setAcks({ ...allAcks, managedBackups: false });
  assert.deepEqual(await f.create().resume(parentId), { done: false });
  assert.deepEqual(f.calls.map(c => c.scope), [bot, bot, team]);
  f.setAcks({ ...allAcks });
  await assert.rejects(failProgress.resume(parentId), /progress write failed/);
  assert.deepEqual(failProgress.pendingOperations(), [parentId]);
  // A fresh attempt still asks the authority; an earlier unrecorded answer does not count.
  f.setAcks({ ...allAcks, retiredSources: false });
  assert.deepEqual(await f.create().resume(parentId), { done: false });
  f.setAcks({ ...allAcks });
  assert.deepEqual(await f.create().resume(parentId), { done: true });
  assert.equal(f.calls.length, 3);
});

test('requires fresh explicit acknowledgements for all copies, including dynamically available sources', async (t) => {
  const f = fixture(t);
  const service = f.create();
  f.begin(service);
  f.setAvailable(false);
  await assert.rejects(service.resume(parentId), /owner/i);
  assert.deepEqual(f.calls, []);
  f.setAvailable(true);
  for (const waitingFor of Object.keys(allAcks)) {
    f.setAcks({ ...allAcks, [waitingFor]: false });
    assert.deepEqual(await service.resume(parentId), { done: false });
    assert.deepEqual(service.pendingOperations(), [parentId]);
  }
  f.setAcks({ ...allAcks });
  assert.deepEqual(await service.resume(parentId), { done: true });
  assert.equal(f.calls.length, 2);
});

test('fences child writes and completion across ownership changes and coalesces simultaneous resumes', async (t) => {
  const f = fixture(t);
  const service = f.create();
  f.begin(service);
  f.beforeChildWrite(() => f.setAvailable(false));
  await assert.rejects(service.resume(parentId), /owner/i);
  assert.equal(f.receipts.size, 0);
  f.beforeChildWrite(() => {});
  f.setAvailable(true);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let count = 0;
  const reopened = f.create({ confirmAcknowledgements: async () => {
    count++;
    entered.resolve();
    await release.promise;
    return allAcks;
  } });
  const first = reopened.resume(parentId);
  const second = reopened.resume(parentId);
  assert.equal(first, second);
  await entered.promise;
  f.setIdentity({ ...owner, epoch: owner.epoch + 1 });
  release.resolve();
  await assert.rejects(first, /owner/i);
  assert.equal(count, 1);
  assert.deepEqual(reopened.pendingOperations(), [parentId]);
  f.setIdentity(owner);
  assert.deepEqual(await f.create().resume(parentId), { done: true });
});

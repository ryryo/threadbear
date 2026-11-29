import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { GroupStore, groupBookHasReviewKeeperChange, readGroupBook, type GroupReviewKeeperChangeOptions } from '../../../src/bots/group-store.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';

const hashes = { oldWindowHash: 'a'.repeat(64), replacementWindowHash: 'b'.repeat(64) };
const at = '2026-11-29T00:00:00Z';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'tb-group-keeper-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = new BotRepository(root, 'runner');
  const first = repo.create({ name: 'First' });
  const admin = repo.create({ name: 'Admin' });
  const extra = repo.create({ name: 'Extra' });
  const owner = repo.workspaceIdentity();
  const binding = { owner, assertCurrent: () => true as const };
  const open = (options?: GroupReviewKeeperChangeOptions,
    write: ConstructorParameters<typeof GroupStore>[3] = atomicWriteFileSync) =>
    new GroupStore(root, repo, () => {}, write, () => true, undefined, options);
  const legacy = open();
  const group = legacy.create({ title: 'Launch', teamId: owner.workspaceId, memberIds: [first.id, admin.id, extra.id], adminId: admin.id });
  const disk = () => readFileSync(join(root, 'groups', `${group.id}.jsonl`), 'utf8');
  const departure = { memberIds: [first.id, extra.id] };
  const marker = { owner, groupId: group.id, fromRevision: group.revision, revision: group.revision + 1,
    previousKeeperId: admin.id, keeperId: first.id, ...hashes };
  return { repo, first, admin, extra, owner, binding, open, legacy, group, disk, departure, marker };
}

test('a verified keeper departure saves bodyless evidence in the same snapshot as the new roster', t => {
  const f = fixture(t);
  const { id, revision } = f.group;
  const before = f.disk();
  const order: string[] = [];
  const store = f.open({ prove(previous, next, owner) {
    order.push('prove');
    assert.deepEqual(previous, readGroupBook(id, before));
    assert.deepEqual(next.group, { ...f.group, ...f.departure, adminId: null, revision: revision + 1 });
    assert.deepEqual(owner, f.owner);
    assert.equal(f.disk(), before);
    return hashes;
  }, protect() { order.push('protect'); return true; } }, (path, body, mode) => {
    order.push('write');
    const saved = readGroupBook(id, body);
    assert.deepEqual(saved.group.memberIds, f.departure.memberIds);
    assert.deepEqual(saved.reviewKeeperChange, f.marker);
    assert.equal(f.disk(), before);
    atomicWriteFileSync(path, body, mode);
  });

  const changed = store.update(id, revision, f.departure);
  assert.deepEqual(order, ['prove', 'protect', 'write']);
  assert.equal(store.reviewKeeper(f.group)?.id, f.admin.id);
  assert.equal(store.reviewKeeper(changed)?.id, f.first.id);
  assert.deepEqual(store.currentReviewKeeperChange(store.get(id), f.owner), f.marker);
  assert.equal(groupBookHasReviewKeeperChange(store.get(id)), true);
  assert.equal(groupBookHasReviewKeeperChange(readGroupBook(id, before)), false);
  assert.deepEqual(store.list(), [changed]);
  assert.ok(!JSON.stringify([changed, store.list(true), store.get(id).events]).includes(hashes.oldWindowHash));
});

test('withholding cannot impersonate a verified departure and settings, journal edits and expiry cannot mint evidence', t => {
  const f = fixture(t);
  const { id, revision } = f.group;
  let proves = 0;
  const store = f.open({ prove() { proves++; return undefined; }, protect() { assert.fail('no evidence to protect'); } });
  const setting = store.updateSettings(id, { expectedRevision: revision, operationId: randomUUID(), changes: { admin: f.extra.id } }, f.binding);
  assert.equal(setting.status, 'saved'); // Admin changed, but the old keeper did not leave.
  assert.equal(proves, 0);
  store.change(id, book => store.append(book, 'withheld', at, { withheldSeqs: [1] }));
  const renamed = store.update(id, setting.group.revision, { title: 'Still here' });
  assert.equal(proves, 0);
  // A real departure lets the trusted verifier check the windows. An unavailable
  // source/withheld reply still cannot authorize a replacement window.
  const removed = store.update(id, renamed.revision, { memberIds: [f.first.id, f.admin.id] });
  assert.equal(proves, 1);
  assert.deepEqual(readGroupBook(id, f.disk()).group, removed);
  assert.equal(store.currentReviewKeeperChange(store.get(id), f.owner), undefined);
  assert.equal(readGroupBook(id, f.disk()).reviewKeeperChange, undefined);

  // The new first member becomes ineligible outside the Group book. Removing
  // this already ineligible member is not another review keeper change.
  f.repo.archive(f.first.id, f.first.revision, at);
  const next = store.update(id, removed.revision, { memberIds: [f.admin.id] });
  assert.equal(store.reviewKeeper(next)?.id, f.admin.id);
  assert.equal(proves, 1);
  assert.equal(readGroupBook(id, f.disk()).reviewKeeperChange, undefined);
});

test('a refused guard or a disk error before the atomic write exposes neither membership nor evidence', t => {
  const f = fixture(t);
  const { id, revision } = f.group;
  const before = f.disk();
  let writes = 0;
  const refused = f.open({ prove: () => hashes, protect: () => false as unknown as true }, () => { writes++; });
  assert.throws(() => refused.update(id, revision, f.departure), /updated Runner supervisor/);
  assert.equal(writes, 0);
  assert.equal(f.disk(), before);
  assert.deepEqual(refused.get(id).group, f.group);
  assert.equal(refused.get(id).reviewKeeperChange, undefined);

  let fail = true;
  const store = f.open({ prove: () => hashes, protect: () => true }, (path, body, mode) => {
    writes++;
    assert.deepEqual(readGroupBook(id, body).reviewKeeperChange, f.marker);
    if (fail) throw new Error('disk failed before rename');
    atomicWriteFileSync(path, body, mode);
  });
  assert.throws(() => store.update(id, revision, f.departure), /disk failed before rename/);
  assert.equal(writes, 1);
  assert.equal(f.disk(), before);
  assert.deepEqual(store.get(id).group, f.group);
  assert.equal(store.get(id).reviewKeeperChange, undefined);
  fail = false;
  store.update(id, revision, f.departure);
  assert.equal(writes, 2);
  assert.deepEqual(f.open().get(id).reviewKeeperChange, f.marker);
});

test('reopen and same-revision recovery retain evidence, while the next revision cannot use it', t => {
  const f = fixture(t);
  const { id, revision } = f.group;
  let protects = 0;
  const protect = () => { protects++; return true as const; };
  f.open({ prove: () => hashes, protect }).update(id, revision, f.departure);
  const reopened = f.open({ prove() { assert.fail('no new keeper departure'); }, protect });
  const book = reopened.get(id);
  assert.deepEqual(reopened.currentReviewKeeperChange(book, f.owner), f.marker);
  for (const owner of [{ ...f.owner, workspaceId: randomUUID() }, { ...f.owner, epoch: f.owner.epoch + 1 },
    { ...f.owner, ownerRunnerId: 'other-runner' }]) {
    assert.equal(reopened.currentReviewKeeperChange(book, owner), undefined);
  }
  assert.deepEqual(reopened.freeze(id, at).reviewKeeperChange, f.marker);
  const before = f.disk();
  assert.throws(() => f.open().post(id, 'legacy-write', 'No write without the format guard', at), /updated Runner supervisor/);
  assert.equal(f.disk(), before);
  assert.throws(() => reopened.change(id, book => { delete book.reviewKeeperChange; }), /keeper/i);
  assert.equal(f.disk(), before);

  const settings = reopened.updateSettings(id, { expectedRevision: revision + 1, operationId: randomUUID(), changes: { pinned: true } }, f.binding);
  assert.equal(settings.status, 'saved');
  assert.ok(!JSON.stringify(settings).includes(hashes.oldWindowHash));
  assert.equal(protects, 3);
  const after = reopened.get(id);
  assert.deepEqual(after.reviewKeeperChange, f.marker);
  assert.equal(after.group.revision, revision + 2);
  assert.equal(reopened.currentReviewKeeperChange(after, f.owner), undefined);
  assert.equal(reopened.currentReviewKeeperChange(book, f.owner), undefined);
  assert.deepEqual(readGroupBook(id, f.disk()).reviewKeeperChange, f.marker);
});

test('evidence cannot be supplied by a generic mutation or persist with extra fields or invalid bindings', t => {
  const f = fixture(t);
  const { id, revision } = f.group;
  const before = f.disk();
  const store = f.open({ prove: () => hashes, protect: () => true });
  assert.throws(() => store.change(id, book => {
    book.group = { ...book.group, ...f.departure, revision: revision + 1, adminId: null };
    book.reviewKeeperChange = f.marker;
  }), /keeper/i);
  assert.equal(f.disk(), before);
  store.update(id, revision, f.departure);
  const after = f.disk();
  const rows = after.trimEnd().split('\n');
  const row = JSON.parse(rows.at(-1)!);
  for (const patch of [
    { text: 'private body' }, { owner: { ...f.owner, text: 'private body' } }, { keeperId: 'Not a UUID' },
    { keeperId: f.admin.id }, { keeperId: randomUUID() }, { previousKeeperId: f.extra.id }, { oldWindowHash: 'private body' },
    { groupId: randomUUID() }, { revision: f.marker.revision + 1 }, { fromRevision: f.marker.revision },
    { fromRevision: f.marker.fromRevision + 1, revision: f.marker.revision + 1 },
  ]) {
    row.state.reviewKeeperChange = { ...f.marker, ...patch };
    assert.throws(() => readGroupBook(id, [...rows.slice(0, -1), JSON.stringify(row), ''].join('\n')));
  }
});

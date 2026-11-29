import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BOT_GROUP_FORMAT, BOT_GROUP_OPTIONAL_ADMIN_FORMAT, checkBotDataFormat } from '../../../src/bots/format.ts';
import { GroupStore, groupBookNeedsSettingsFormat, readGroupBook } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { BotRepository, rehomeBotWorkspaceState } from '../../../src/bots/repository.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';

const at = '2026-11-27T00:00:00Z';

function fixture() {
  const home = tmpDir();
  const root = join(home, 'bots');
  const marker = join(home, 'bots-format.json');
  const rosterPath = join(root, 'state.json');
  const repo = new BotRepository(root, 'runner');
  const chief = repo.create({ name: 'Chief' });
  const writer = repo.create({ name: 'Writer' });
  const draft = { title: 'Ops', teamId: repo.workspaceId(), memberIds: [chief.id, writer.id], adminId: chief.id,
    mode: 'everyone' as const, ceiling: 'plan' as const };
  const log: string[] = [];
  atomicWriteFileSync(marker, `${BOT_GROUP_FORMAT}\n`, 0o600);
  const open = (protectOptionalAdmin?: () => true, repository = repo, write = atomicWriteFileSync) =>
    new GroupStore(root, repository, () => {}, (path, body, mode) => {
      log.push('write');
      write(path, body, mode);
    }, protectOptionalAdmin);
  const protect = () => {
    log.push('protect');
    atomicWriteFileSync(marker, `${BOT_GROUP_OPTIONAL_ADMIN_FORMAT}\n`, 0o600);
    return true as const;
  };
  const legacy = open();
  const group = legacy.create(draft);
  const disk = () => readFileSync(join(root, 'groups', `${group.id}.jsonl`), 'utf8');
  const binding = { owner: repo.workspaceIdentity(), assertCurrent: () => true as const };
  return { home, repo, chief, writer, draft, legacy, group, disk, log, open, protect, binding, rosterPath };
}

function saved(result: ReturnType<GroupStore['updateSettings']>) {
  assert.equal(result.status, 'saved');
  return result;
}

function command(expectedRevision: number, changes: Parameters<GroupStore['updateSettings']>[1]['changes'], operationId = randomUUID()) {
  return { expectedRevision, operationId, changes };
}

test('legacy shape stays readable and unaffected writes need no format-22 guard; all new values and receipts are protected', () => {
  const f = fixture();
  const { id, revision } = f.group;
  const old = readGroupBook(id, f.disk());
  assert.deepEqual(old.group, f.group);
  assert.equal(old.settingsReceipts, undefined);
  assert.equal(groupBookNeedsSettingsFormat(old), false);
  for (const patch of [{ adminId: null }, { named: false as const }, { notice: '' }, { pinned: false }, { hidden: false }]) {
    assert.equal(groupBookNeedsSettingsFormat({ ...old, group: { ...old.group, ...patch } }), true);
  }
  assert.equal(checkBotDataFormat(f.home, BOT_GROUP_FORMAT), true);
  assert.equal(f.legacy.update(id, revision, { title: 'Still legacy' }).mode, 'everyone');
  f.legacy.post(id, 'legacy-post', 'Hello', at);
  const before = f.disk();
  const edit = command(revision + 1, { mode: 'admin' }); // A receipt alone needs the new marker.
  assert.throws(() => f.legacy.updateSettings(id, edit, f.binding), /updated.*supervisor/i);
  assert.equal(f.disk(), before);
  assert.throws(() => f.open(() => { throw Error('Format protection refused'); }).updateSettings(id, edit, f.binding), /Format protection refused/);
  assert.equal(f.disk(), before);
  assert.equal(checkBotDataFormat(f.home, BOT_GROUP_FORMAT), true);

  f.log.length = 0;
  const store = f.open(f.protect);
  const applied = saved(store.updateSettings(id, edit, f.binding));
  assert.deepEqual(f.log, ['protect', 'write']);
  assert.throws(() => checkBotDataFormat(f.home, BOT_GROUP_FORMAT), /does not support/);
  assert.equal(checkBotDataFormat(f.home, BOT_GROUP_OPTIONAL_ADMIN_FORMAT), true);
  const [receipt] = readGroupBook(id, f.disk()).settingsReceipts ?? [];
  assert.deepEqual(receipt, { ...f.binding.owner, operationId: edit.operationId, expectedRevision: edit.expectedRevision,
    revision: applied.group.revision, fingerprint: receipt?.fingerprint });
  assert.match(receipt?.fingerprint ?? '', /^[a-f0-9]{64}$/);
  const after = f.disk();
  assert.throws(() => f.open().post(id, 'no-format-guard', 'Do not strip the receipt', at), /updated.*supervisor/i);
  assert.equal(f.disk(), after);
  store.post(id, 'newer-runner', 'Preserve the receipt', at);
  assert.deepEqual(readGroupBook(id, f.disk()).settingsReceipts, [receipt]);
});

test('name and notice follow original normalization and limits; pin and hide stay independent after reopen', () => {
  const f = fixture();
  const { id } = f.group;
  const store = f.open(f.protect);
  let current = f.group;
  const save = (changes: Parameters<typeof command>[1]) => (current = saved(store.updateSettings(id, command(current.revision, changes), f.binding)).group);
  assert.equal(save({ name: '　「  新しい\t  名前  」 ' }).title, '新しい 名前');
  assert.equal(save({ name: '名'.repeat(61) }).title, '名'.repeat(60));
  assert.equal(save({ name: `${'名'.repeat(59)}😀` }).title, '名'.repeat(59));
  assert.equal(save({ name: '　 \t' }).title, 'You, Chief, Writer');
  assert.equal(current.named, false);
  const notice = `最初の行\n  ${'共'.repeat(1993)}`;
  assert.equal(notice.length, 2000);
  assert.equal(save({ notice: `\n\t ${notice}　 ` }).notice, notice);
  const before = f.disk();
  assert.throws(() => save({ notice: `${notice}余` }), /2000/);
  assert.equal(f.disk(), before);
  save({ pinned: true });
  save({ hidden: true });
  save({ hidden: false });
  assert.equal(save({ notice: ' \n\t ' }).notice, '');
  const reopened = f.open(f.protect);
  assert.deepEqual(reopened.get(id).group, { ...current, pinned: true, hidden: false, mode: 'everyone', ceiling: 'plan' });
  f.repo.update(f.writer.id, f.writer.revision, { name: 'Editor' });
  assert.equal(reopened.get(id).group.title, 'You, Chief, Editor');
  const renamed = saved(reopened.updateSettings(id, command(current.revision, { name: '選択した名前' }), f.binding)).group;
  assert.notEqual(renamed.named, false);
  assert.equal(f.open(f.protect).get(id).group.title, '選択した名前');
});

test('a response lost across reopen reconciles to the latest profile; changed intent and stale concurrent edits cannot reapply', () => {
  const f = fixture();
  const { id, revision } = f.group;
  const first = command(revision, { notice: '  Keep  spaces\n第二行 ' });
  const concurrent = command(revision, { pinned: true });
  const store = f.open(f.protect);
  const committed = saved(store.updateSettings(id, first, f.binding));
  assert.deepEqual(store.updateSettings(id, concurrent, f.binding), { status: 'conflict', group: committed.group });
  const afterOther = f.open(f.protect);
  const latest = saved(afterOther.updateSettings(id, { ...concurrent, expectedRevision: committed.group.revision }, f.binding)).group;
  const reopened = f.open(f.protect);
  const before = f.disk();
  f.log.length = 0;
  assert.deepEqual(reopened.updateSettings(id, { ...first, changes: { notice: 'Keep  spaces\n第二行' } }, f.binding),
    { status: 'saved', group: latest, committedRevision: revision + 1, replayed: true });
  assert.throws(() => reopened.updateSettings(id, { ...first, expectedRevision: latest.revision }, f.binding), /different.*operation|operation ID.*different/i);
  assert.throws(() => reopened.updateSettings(id, { ...first, changes: { pinned: true } }, f.binding), /different.*operation|operation ID.*different/i);
  assert.equal(f.disk(), before);
  assert.deepEqual(f.log, []);
});

test('a revoked lease, another workspace, owner or old epoch cannot receive a saved or conflict projection', () => {
  const f = fixture();
  const { id, revision } = f.group;
  const op = command(revision, { pinned: true });
  const store = f.open(f.protect);
  const before = f.disk();
  let checks = 0;
  assert.throws(() => store.updateSettings(id, op, { ...f.binding, assertCurrent(groupId) {
    assert.equal(groupId, id);
    if (++checks > 1) throw new Error('Lease ended');
    return true;
  } }), /Lease ended/);
  assert.equal(f.disk(), before);
  assert.equal(checkBotDataFormat(f.home, BOT_GROUP_FORMAT), true);
  const group = saved(store.updateSettings(id, op, f.binding)).group;
  assert.throws(() => store.updateSettings(id, op, { ...f.binding, assertCurrent() { throw new Error('Lease ended'); } }), /Lease ended/);
  for (const owner of [
    { ...f.binding.owner, workspaceId: randomUUID() },
    { ...f.binding.owner, ownerRunnerId: 'someone-else' },
    { ...f.binding.owner, epoch: f.binding.owner.epoch + 1 },
  ]) assert.throws(() => store.updateSettings(id, op, { ...f.binding, owner }), /ownership changed/i);

  const sourceState = readFileSync(f.rosterPath, 'utf8');
  atomicWriteFileSync(f.rosterPath, rehomeBotWorkspaceState(sourceState, f.binding.owner, 'new-owner'), 0o600);
  const newRepo = new BotRepository(join(f.home, 'bots'), 'new-owner');
  const adopted = f.open(f.protect, newRepo);
  assert.throws(() => adopted.updateSettings(id, op, f.binding), /ownership changed/i);
  const current = { ...f.binding, owner: newRepo.workspaceIdentity() };
  assert.deepEqual(adopted.updateSettings(id, op, current), { status: 'conflict', group });
  assert.equal(saved(adopted.updateSettings(id, { ...op, expectedRevision: group.revision, changes: { pinned: false } }, current)).replayed, false);
});

test('strict settings never replace a saved mode or ceiling; only eligible members may become admin', async t => {
  const f = fixture();
  const { id, revision } = f.group;
  const store = f.open(f.protect);
  const h = makeHarness(f.home);
  const groups = new BotGroups({ store, runner: h.runner, owns: () => true });
  t.after(() => h.runner.shutdown());
  const recover = t.mock.method(groups, 'recover', () => { throw new Error('Recovery failed after save'); });
  const unset = command(revision, { admin: null });
  const changed = await groups.updateSettings(id, unset, f.binding);
  assert.equal(changed.status, 'saved');
  assert.ok('recoveryFailed' in changed);
  assert.equal(changed.recoveryFailed, true);
  assert.equal(changed.group.adminId, null);
  assert.equal(changed.group.mode, 'everyone');
  assert.equal(changed.group.ceiling, 'plan');
  assert.equal((await groups.updateSettings(id, unset, f.binding)).status, 'saved');
  assert.equal(recover.mock.callCount(), 1);
  const before = f.disk();
  for (const changes of [{}, { pinned: false, notice: '' }, { ceiling: 'full' }, { folderRef: 'docs' }, { permission: null }, { admin: undefined }, { add: [f.writer.id] }]) {
    assert.throws(() => store.updateSettings(id, command(changed.group.revision, changes as Parameters<typeof command>[1]), f.binding));
  }
  assert.throws(() => store.updateSettings(id, { ...unset, groupId: id } as typeof unset, f.binding));
  const outsider = f.repo.create({ name: 'Outsider' });
  assert.throws(() => store.updateSettings(id, command(changed.group.revision, { admin: outsider.id }), f.binding), /admin from those members/);
  assert.equal(f.disk(), before);
  const selected = saved(store.updateSettings(id, command(changed.group.revision, { admin: f.writer.id }), f.binding)).group;
  const adminMode = saved(store.updateSettings(id, command(selected.revision, { mode: 'admin' }), f.binding)).group;
  const withoutAdmin = saved(store.updateSettings(id, command(adminMode.revision, { admin: null }), f.binding)).group;
  assert.equal(withoutAdmin.mode, 'admin');
  assert.equal(f.open(f.protect).get(id).group.mode, 'admin');
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { checkBotDataFormat } from '../../../src/bots/format.ts';
import { GroupStore, readGroupBook, type GroupFolderSettingsBinding } from '../../../src/bots/group-store.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { BotWorkspaceTransfer } from '../../../src/bots/workspace-transfer.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { archive, sha256, unarchive } from '../../../src/move-pack.ts';
import { makeHarness } from '../../helpers/fakes.ts';

const at = '2026-11-27T00:00:00Z';
const moveId = 'local-group-test';

test('a private conversion cannot take an unused folder already selected by a Group', async t => {
  const h = makeHarness();
  t.after(() => h.runner.shutdown());
  const f = fixture(t);
  const repo = new BotRepository(f.root, 'source');
  const bot = repo.create({ name: 'Independent author' });
  const outside = repo.create({ name: 'Independent reviewer' });
  const store = f.open(f.protect);
  const selected = join(f.base, 'Group shared work');
  const child = join(selected, 'nested');
  mkdirSync(child, { recursive: true });
  store.setWorkFolder(f.group.id, f.command(selected), f.binding);
  assert.deepEqual(store.get(f.group.id).threads, {});
  const runtime = new BotRuntime({
    home: f.home, runner: () => h.runner, owner: () => 'source',
    enabled: () => true, guarded: () => true, owns: () => true, canChangePrivacy: () => true,
    protectPrivacy: () => {},
  });
  let groupsAvailable = true;
  t.mock.method(runtime, 'groupsAvailable', () => groupsAvailable);
  t.mock.method(runtime, 'groups', () => new BotGroups({ runner: h.runner, owns: () => true, store }));
  const choose = (botId: string, expectedRevision: number, folder: string) =>
    runtime.methods['bots.settings.privacy']({ botId, expectedRevision, folder, operationId: randomUUID() }) as Promise<unknown>;
  for (const folder of [selected, child, f.base]) {
    await assert.rejects(choose(bot.id, bot.revision, folder), /overlap.*Group.*folder/i);
  }
  groupsAvailable = false;
  await assert.rejects(choose(bot.id, bot.revision, child), /overlap.*Group.*folder/i);
  assert.equal(new BotRepository(f.root, 'source').get(bot.id).privacy, undefined);
  const available = join(f.base, 'available');
  mkdirSync(available);
  await choose(outside.id, outside.revision, available);
  assert.equal(new BotRepository(f.root, 'source').get(outside.id).privacy?.folder, realpathSync.native(available));
});

function fixture(t: TestContext) {
  const base = mkdtempSync(join(import.meta.dirname, '.group-folder-test-'));
  t.after(() => {
    assert.equal(dirname(base), import.meta.dirname);
    rmSync(base, { recursive: true, force: true });
  });
  const home = join(base, 'runner');
  const root = join(home, 'bots');
  const cli = join(base, 'cli', 'protected');
  const selected = join(base, process.platform === 'win32' ? 'work folder' : 'work folder ');
  const privateFolder = join(base, 'private', 'bot');
  for (const dir of [home, cli, selected, privateFolder]) mkdirSync(dir, { recursive: true });
  const marker = join(home, 'bots-format.json');
  const repo = new BotRepository(root, 'source');
  const bot = repo.create({ name: 'Editor' });
  const secret = repo.create({ name: 'Private' });
  // Keep the transfer fixtures portable except for the Group folder itself.
  const makePrivate = () => repo.setPrivate(secret.id, secret.revision, privateFolder, randomUUID(), [], () => {});
  const log: string[] = [];
  atomicWriteFileSync(marker, '22\n', 0o600);
  const open = (guard?: () => true) => new GroupStore(root, repo, () => {}, (path, body, mode) => {
    log.push('write');
    if (guard) assert.equal(checkBotDataFormat(home, 23), true);
    atomicWriteFileSync(path, body, mode);
  }, () => true, guard);
  const legacy = open();
  const group = legacy.create({ title: 'Desk', teamId: repo.workspaceId(), memberIds: [bot.id], adminId: bot.id });
  const bookPath = join(root, 'groups', `${group.id}.jsonl`);
  const disk = () => readFileSync(bookPath, 'utf8');
  const protect = () => {
    log.push('protect23');
    atomicWriteFileSync(marker, '23\n', 0o600);
    return true as const;
  };
  const owner = repo.workspaceIdentity();
  const binding: GroupFolderSettingsBinding = {
    owner, assertCurrent: () => true, protectedRoots: () => [cli],
    assertNativeFolder(id, path) {
      assert.equal(id, group.id);
      assert.ok(path === null || typeof path === 'string');
      return true;
    },
  };
  const command = (folder: string | null = selected, expectedRevision = group.revision) => ({ folder, expectedRevision, operationId: randomUUID() });
  log.length = 0;
  return { home, root, base, cli, selected, privateFolder, makePrivate, group, owner, binding, marker, bookPath, disk, protect, open, command, log };
}

test('only the dedicated native command can save; failed authorization, stale revisions and old supervisors never write', t => {
  const f = fixture(t);
  const { id, revision } = f.group;
  const store = f.open(f.protect);
  const op = f.command();
  const before = f.disk();
  assert.throws(() => store.updateSettings(id, { expectedRevision: revision, operationId: op.operationId, changes: { folder: op.folder } } as never, f.binding));
  // Legacy update strips unknown fields rather than installing native execution authority.
  const generic = f.open().update(id, revision, { workFolderBinding: { canonicalPath: op.folder } } as never);
  assert.deepEqual(generic, { ...f.group, revision: revision + 1 });
  assert.equal(readGroupBook(id, f.disk()).workFolderBinding, undefined);
  assert.notEqual(f.disk(), before);
  const unchanged = f.disk();
  f.log.length = 0;
  op.expectedRevision = generic.revision;
  assert.throws(() => store.setWorkFolder(id, op, { owner: f.owner, assertCurrent: () => true } as never), /native/i);
  assert.throws(() => store.setWorkFolder(id, { ...op, groupId: id } as typeof op, f.binding));
  assert.throws(() => store.setWorkFolder(id, op, { ...f.binding, assertNativeFolder: () => { throw Error('Native owner required'); } }), /Native owner required/);
  for (const owner of [{ ...f.owner, workspaceId: randomUUID() }, { ...f.owner, ownerRunnerId: 'different' }, { ...f.owner, epoch: f.owner.epoch + 1 }]) {
    assert.throws(() => store.setWorkFolder(id, op, { ...f.binding, owner }), /ownership changed/);
  }
  assert.equal(store.setWorkFolder(id, { ...op, expectedRevision: revision }, f.binding).status, 'conflict');
  assert.throws(() => f.open().setWorkFolder(id, op, f.binding), /updated.*supervisor/i);
  assert.throws(() => f.open(() => { throw Error('Old supervisor'); }).setWorkFolder(id, op, f.binding), /Old supervisor/);
  assert.deepEqual(f.log, []);
  let live = true;
  const losingOwner = f.open(() => { live = false; return f.protect(); });
  assert.throws(() => losingOwner.setWorkFolder(id, op, { ...f.binding, assertNativeFolder() {
    if (!live) throw Error('Native connection ended');
    return true;
  } }), /Native connection ended/);
  assert.equal(f.disk(), unchanged);
  assert.deepEqual(f.log, ['protect23']);
  assert.equal(readFileSync(f.marker, 'utf8'), '23\n');
});

test('resolves exact native paths; refuses files, missing folders and overlap in both directions', async t => {
  const f = fixture(t);
  f.makePrivate();
  const { id } = f.group;
  const store = f.open(f.protect);
  const file = join(f.base, 'not-directory');
  writeFileSync(file, 'fixture');
  for (const path of ['relative', '', `${f.selected}\u0000`, `${f.selected}\uD800`, join(f.base, 'absent'), file]) {
    assert.throws(() => store.setWorkFolder(id, f.command(path), f.binding));
  }
  for (const dir of [f.home, f.cli, f.privateFolder]) {
    const child = join(dir, 'child');
    mkdirSync(child);
    for (const path of [dirname(dir), dir, child]) assert.throws(() => store.setWorkFolder(id, f.command(path), f.binding), /overlap/i);
  }
  const alias = join(f.base, 'picked-link');
  const deniedAlias = join(f.base, 'private-link');
  symlinkSync(f.selected, alias, 'junction');
  symlinkSync(f.privateFolder, deniedAlias, 'junction');
  assert.throws(() => store.setWorkFolder(id, f.command(deniedAlias), f.binding), /overlap/i);
  assert.deepEqual(f.log, []);
  const { requireGroupFolder } = await import('../../../src/bots/group-folder.ts');
  const changed = store.setWorkFolder(id, f.command(alias), f.binding);
  assert.equal(changed.status, 'saved');
  assert.equal('workFolderBinding' in changed.group, false);
  assert.deepEqual(f.log, ['protect23', 'write']);
  const canonicalPath = realpathSync.native(f.selected);
  const { dev, ino, birthtimeNs } = statSync(canonicalPath, { bigint: true });
  const { workFolderBinding } = readGroupBook(id, f.disk());
  assert.deepEqual(workFolderBinding, { canonicalPath, device: String(dev), inode: String(ino), birthtimeNs: String(birthtimeNs), owner: f.owner });
  assert.ok(workFolderBinding);
  assert.equal(requireGroupFolder(workFolderBinding, f.owner), canonicalPath);
  assert.throws(() => requireGroupFolder(workFolderBinding, { ...f.owner, epoch: f.owner.epoch + 1 }), /ownership changed/i);
  const old = join(f.base, 'old');
  renameSync(f.selected, old);
  assert.throws(() => requireGroupFolder(workFolderBinding, f.owner), /choose.*again/i);
  symlinkSync(old, f.selected, 'junction');
  assert.throws(() => requireGroupFolder(workFolderBinding, f.owner), /choose.*again/i);
  renameSync(f.selected, join(f.base, 'canonical-link'));
  mkdirSync(f.selected);
  assert.throws(() => requireGroupFolder(workFolderBinding, f.owner), /choose.*again/i);
});

test('a filesystem change during format protection cannot commit a stale binding', t => {
  const f = fixture(t);
  const before = f.disk();
  const store = f.open(() => {
    renameSync(f.selected, join(f.base, 'replaced'));
    mkdirSync(f.selected);
    return f.protect();
  });
  assert.throws(() => store.setWorkFolder(f.group.id, f.command(), f.binding), /choose.*again/i);
  assert.equal(f.disk(), before);
  assert.deepEqual(f.log, ['protect23']);
});

test('receipts are atomic and replay after restart and clear; post, round and archive rewrites cannot drop the fence', t => {
  const f = fixture(t);
  const { id, revision } = f.group;
  const set = f.command();
  const first = f.open(f.protect).setWorkFolder(id, set, f.binding);
  assert.equal(first.status, 'saved');
  assert.throws(() => checkBotDataFormat(f.home, 22), /does not support/);
  const store = f.open(f.protect);
  const clear = f.command(null, first.group.revision);
  const cleared = store.setWorkFolder(id, clear, f.binding);
  assert.equal(cleared.status, 'saved');
  const state = readGroupBook(id, f.disk());
  assert.equal(state.workFolderBinding, undefined);
  assert.equal(state.localFolderUsed, true);
  assert.deepEqual(state.settingsReceipts?.map(receipt => receipt.operationId), [set.operationId, clear.operationId]);
  renameSync(f.selected, join(f.base, 'removed'));
  const before = f.disk();
  f.log.length = 0;
  const reopened = f.open(f.protect);
  assert.deepEqual(reopened.setWorkFolder(id, set, f.binding), { status: 'saved', group: cleared.group, committedRevision: revision + 1, replayed: true });
  assert.deepEqual(reopened.setWorkFolder(id, clear, f.binding), { ...cleared, replayed: true });
  assert.throws(() => reopened.setWorkFolder(id, { ...set, folder: null }, f.binding), /operation ID.*different/i);
  assert.throws(() => reopened.updateSettings(id, { ...set, changes: { hidden: true }, folder: undefined } as never, f.binding));
  assert.throws(() => reopened.updateSettings(id, { expectedRevision: revision, operationId: set.operationId, changes: { hidden: true } }, f.binding), /operation ID.*different/i);
  assert.throws(() => reopened.change(id, book => { delete book.localFolderUsed; }), /native/i);
  assert.throws(() => f.open().post(id, 'old-post', 'No old write', at), /updated.*supervisor/i);
  assert.equal(f.disk(), before);
  assert.deepEqual(f.log, []);
  reopened.post(id, 'new-post', 'Protected', at);
  reopened.startNext(id);
  reopened.freeze(id, at, cleared.group.revision);
  assert.deepEqual(f.log, ['protect23', 'write', 'protect23', 'write', 'protect23', 'write']);
  assert.equal(readGroupBook(id, f.disk()).localFolderUsed, true);
  assert.throws(() => reopened.setWorkFolder(id, f.command(null, cleared.group.revision + 1), f.binding), /archived/i);
});

test('active bindings and cleared history fence off workspace packs on both ends before writes', t => {
  const f = fixture(t);
  const { id } = f.group;
  const move = { moveId, identity: f.owner, target: 'target', idle: () => true, threadFiles: [] };
  const legacyHome = join(f.base, 'before-folder');
  mkdirSync(join(legacyHome, 'bots', 'groups'), { recursive: true });
  const source = new BotWorkspaceTransfer(legacyHome, 'source', () => {});
  writeFileSync(join(legacyHome, 'bots', 'state.json'), readFileSync(join(f.root, 'state.json')));
  writeFileSync(join(legacyHome, 'bots', 'groups', `${id}.jsonl`), f.disk());
  const [header, ...entries] = unarchive(source.freeze(move).packed);
  const dest = join(f.base, 'receiver');
  mkdirSync(dest);
  const guards: (number | undefined)[] = [];
  const sender = new BotWorkspaceTransfer(f.home, 'source', format => guards.push(format));
  const receiver = new BotWorkspaceTransfer(dest, 'target', format => guards.push(format));
  const store = f.open(f.protect);
  const set = store.setWorkFolder(id, f.command(), f.binding);
  const rejectTransfer = () => {
    assert.throws(() => sender.prepare(move), /local Group folder/i);
    assert.throws(() => sender.freeze(move), /local Group folder/i);
    assert.equal(sender.progress(), undefined);
    const changed = entries.map(entry => entry.path === `bots/groups/${id}.jsonl` ? { ...entry, data: Buffer.from(f.disk()) } : entry);
    const description = JSON.parse(header.data.toString('utf8')) as object;
    for (const format of [1, 13]) {
      const files = changed.map(({ path, data }) => ({ path, bytes: data.length, checksum: sha256(data) }));
      const packed = archive([{ ...header, data: Buffer.from(JSON.stringify({ ...description, format, files })) }, ...changed]);
      assert.throws(() => receiver.stage({ moveId, packed, checksum: sha256(packed) }), /local Group folder/i);
    }
    assert.deepEqual(readdirSync(dest), []);
    assert.deepEqual(guards, []);
  };
  rejectTransfer();
  store.setWorkFolder(id, f.command(null, set.group.revision), f.binding);
  rejectTransfer();
});

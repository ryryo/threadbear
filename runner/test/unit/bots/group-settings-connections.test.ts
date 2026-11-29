import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { RunnerClient } from '../../../src/client.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { nullLogger } from '../../../src/log.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { threadKey } from '../../../src/rpc-auth.ts';
import { CallerGate } from '../../../src/rpc-gate.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';

type Lease = { id: string; url: string };

test('Group settings lease isolates two desktop connections and confirms one durable save', async t => {
  const protectedConfig = tmpDir();
  t.after(() => rmSync(protectedConfig, { recursive: true, force: true }));
  const h = makeHarness(tmpDir(), { claudeMainJson: join(protectedConfig, 'main.json') });
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const admin = repo.create({ name: 'Editor' });
  const writer = repo.create({ name: 'Writer' });
  const canary = repo.create({ name: 'Unrelated Bot canary' });
  let owner = true;
  let writable = true;
  const groups = new BotGroups({ runner: h.runner, owns: () => owner,
    store: new GroupStore(root, repo, () => {}, atomicWriteFileSync, () => true, () => true) });
  const create = (title: string) => groups.create({ title, teamId: repo.workspaceId(), memberIds: [admin.id, writer.id],
    adminId: admin.id, mode: 'everyone', ceiling: 'plan' });
  const selected = create('Selected');
  const sibling = create('Unrelated Group canary');
  const runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'runner',
    enabled: () => true, guarded: () => true, owns: () => owner, canChangePrivacy: () => writable });
  t.mock.method(runtime, 'groupsAvailable', () => owner);
  t.mock.method(runtime, 'groups', () => groups);
  // This fixture runs outside the managed IPC launcher; storage guard behavior
  // is exercised by the format and transfer specs.
  t.mock.method(runtime, 'groupSettingsAvailable', () => owner && writable);
  t.mock.method(runtime, 'groupFolderAvailable', () => owner && writable);
  const token = 'isolated-group-settings-owner';
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger,
    gate: new CallerGate({ runner: h.runner }), botProfilePanel: runtime.profilePanelControl(),
    methods: runtime.methods });
  const connections: RunnerClient[] = [];
  t.after(async () => {
    connections.forEach(client => client.close());
    await server.close();
    await h.runner.shutdown();
  });
  const { port } = await server.listen();
  const connect = async (threadId?: string) => {
    const client = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, threadId ? threadKey(token, threadId) : token, { threadId });
    connections.push(client);
    await client.call('hello', { client: 'threadbear-desktop' });
    return client;
  };
  const open = (client: RunnerClient, groupId: string) =>
    client.call<Lease>('bots.profilePanel.open', { groupSettings: { groupId } });
  const post = (lease: Lease, path: string, input: object = {}, origin?: string) => {
    const { origin: base } = new URL(lease.url);
    return fetch(base + path, { method: 'POST', body: JSON.stringify(input),
      headers: { Origin: origin ?? base, 'Content-Type': 'application/json', 'X-Threadbear-Profile': lease.id } });
  };
  const left = await connect();
  const right = await connect();
  const limited = await connect(h.runner.makeThread({ text: '', worktree: false }).st.rec.id);
  const roster = (client: RunnerClient) => client.call<{ groups: { id: string; activityAtMs?: number }[] }>(
    'bots.groups.list', { optionalAdmin: true, activity: true });
  assert.equal((await roster(left)).groups.find(group => group.id === selected.id)?.activityAtMs, h.clock.now());
  const userAt = '2026-11-29T00:00:00Z';
  groups.store.post(selected.id, 'owner-post', 'User post', userAt);
  groups.store.post(selected.id, 'scheduled-post', 'Scheduled post', '2026-12-01T00:00:00Z',
    { id: randomUUID(), ceiling: 'ask', settingsRevision: 1 });
  assert.equal((await roster(left)).groups.find(group => group.id === selected.id)?.activityAtMs, Date.parse(userAt));
  await right.call('hello', { client: 'threadbear-feature-spec' });
  assert.equal((await roster(right)).groups.find(group => group.id === selected.id)?.activityAtMs, undefined);
  await right.call('hello', { client: 'threadbear-desktop' });
  await assert.rejects(roster(limited), /only the owner/i);
  await assert.rejects(open(limited, selected.id), /only the owner/i);
  const first = await open(left, selected.id);
  const second = await open(right, sibling.id);
  const view = await post(first, '/api/group-settings');
  assert.equal(view.status, 200);
  const text = await view.text();
  assert.match(text, /Selected/);
  assert.doesNotMatch(text, new RegExp(`canary|${canary.id}|workspaceId`, 'i'));
  assert.match(await (await post(second, '/api/group-settings')).text(), /Unrelated Group canary/);
  assert.equal((await post(first, '/api/group-settings/memory-count')).status, 200);
  const edit = { operationId: randomUUID(), expectedRevision: selected.revision, changes: { admin: null } };
  assert.equal((await post(first, '/api/group-settings/save', edit, 'http://foreign.invalid')).status, 403);
  assert.equal((await post(first, '/api/group-settings/save', { ...edit, groupId: sibling.id })).status, 400);
  const saved = await post(first, '/api/group-settings/save', edit);
  assert.equal(saved.status, 200);
  assert.partialDeepStrictEqual(await saved.json(), { status: 'saved' });
  assert.equal(groups.read(selected.id).group.adminId, null);
  assert.equal(groups.read(sibling.id).group.adminId, admin.id);
  const retry = await post(first, '/api/group-settings/save', edit);
  assert.partialDeepStrictEqual(await retry.json(), { status: 'saved' });
  assert.equal(groups.read(selected.id).group.revision, selected.revision + 1);
  const stale = await post(first, '/api/group-settings/save', { ...edit, operationId: randomUUID(), changes: { pinned: true } });
  assert.partialDeepStrictEqual(await stale.json(), { status: 'rejected' });
  assert.equal(groups.read(selected.id).group.pinned, undefined);
  await right.call('bots.profilePanel.close', { id: first.id });
  assert.equal((await post(first, '/api/group-settings')).status, 200);
  const replacement = await open(left, sibling.id);
  assert.equal((await post(first, '/api/group-settings')).status, 403);
  assert.equal((await post(second, '/api/group-settings')).status, 200);
  const hidden = { expectedRevision: sibling.revision, operationId: randomUUID(), changes: { hidden: true } };
  assert.equal((await post(second, '/api/group-settings/save', hidden)).status, 200);
  const reveal = { groupId: sibling.id, expectedRevision: sibling.revision + 1, operationId: randomUUID() };
  await assert.rejects(limited.call('bots.groups.reveal', reveal), /only the owner/i);
  assert.equal((await post(second, '/api/groups/reveal', reveal)).status, 403);
  assert.deepEqual(await right.call('bots.groups.reveal', { ...reveal, expectedRevision: sibling.revision }),
    { status: 'conflict', revision: sibling.revision + 1, hidden: true });
  const restored = await right.call('bots.groups.reveal', reveal);
  assert.deepEqual(restored, { status: 'saved', revision: sibling.revision + 2, hidden: false });
  assert.deepEqual(await right.call('bots.groups.reveal', reveal), restored);
  assert.equal(groups.read(selected.id).group.hidden, undefined);
  const rootOutsideRunner = tmpDir();
  t.after(() => rmSync(rootOutsideRunner, { recursive: true, force: true }));
  const folder = join(rootOutsideRunner, process.platform === 'win32' ? 'チーム 資料' : 'チーム 資料 ');
  mkdirSync(folder);
  const readFolder = (client: RunnerClient, lease: Lease, id = selected.id) =>
    client.call('bots.groups.workFolder', { action: 'read', groupId: id, editor: lease.id });
  const revision = groups.read(selected.id).group.revision;
  const currentLease = await open(left, selected.id);
  const changeFolder = { action: 'set', groupId: selected.id, editor: currentLease.id,
    expectedRevision: revision, operationId: randomUUID(), folder };
  const choose = (client: RunnerClient, params: Record<string, unknown> = changeFolder) => client.call('bots.groups.workFolder', params);
  await assert.rejects(readFolder(limited, currentLease), /only the owner/i);
  await assert.rejects(choose(left, { ...changeFolder, editor: replacement.id }), /open this Group/i);
  await assert.rejects(readFolder(left, currentLease, sibling.id), /open this Group/i);
  assert.deepEqual(await readFolder(left, currentLease), { revision, folder: null });
  await readFolder(right, second, sibling.id);
  await assert.rejects(choose(right), /open this Group/i);
  await assert.rejects(choose(left, { ...changeFolder, folder: protectedConfig }), /protected Runner, CLI or Private Bot folder/);
  assert.deepEqual(await readFolder(left, currentLease), { revision, folder: null });
  const changedFolder = { status: 'saved', revision: revision + 1, folder: realpathSync.native(folder) };
  assert.deepEqual(await choose(left), changedFolder);
  assert.deepEqual(await choose(left), changedFolder);
  assert.deepEqual(await choose(left, { ...changeFolder, operationId: randomUUID() }), { ...changedFolder, status: 'conflict' });
  assert.equal('workFolderBinding' in groups.read(selected.id).group, false);
  const nativeView = await (await post(currentLease, '/api/group-settings')).json() as { nativeFolder?: unknown; room: object };
  assert.equal(nativeView.nativeFolder, true);
  assert.equal('folder' in nativeView.room, false);
  assert.doesNotMatch(JSON.stringify(nativeView), /チーム/);
  let starting = true;
  t.mock.method(h.runner, 'groupWorkFolderPreparing', () => starting);
  assert.deepEqual(await choose(left), changedFolder, 'the existing receipt can still be confirmed during startup');
  const clear = { ...changeFolder, folder: null, expectedRevision: revision + 1, operationId: randomUUID() };
  await assert.rejects(choose(left, clear), /starting an input/);
  starting = false;
  assert.deepEqual(await choose(left, clear), { status: 'saved', revision: revision + 2, folder: null });
  const switched = await open(left, sibling.id);
  await assert.rejects(readFolder(left, currentLease), /open this Group/i);
  await assert.rejects(choose(left), /open this Group/i);
  assert.deepEqual(await readFolder(left, switched, sibling.id), { revision: sibling.revision + 2, folder: null });
  await left.call('bots.profilePanel.close', { id: switched.id });
  await assert.rejects(readFolder(left, switched, sibling.id), /open this Group/i);
  writable = false;
  await assert.rejects(choose(left), /unavailable/i);
  assert.equal((await post(replacement, '/api/group-settings/save', edit)).status, 403);
  await assert.rejects(open(left, selected.id));
  owner = false;
  assert.equal((await post(second, '/api/group-settings')).status, 403);
});

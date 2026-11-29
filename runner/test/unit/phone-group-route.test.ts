import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ArgumentValidationError, call, load, memoryBackend, outcome, THREAD_BASICS } from '../helpers/convex-memory.ts';

const phone = load('phone');
const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const { API_VERSION } = load('version');
const source = 'fixture-source';
const destination = 'fixture-destination';
const first = { id: randomUUID(), title: 'Standup', status: 'running', queued: 2, events: [{ id: randomUUID(), text: 'First Group only' }] };
const second = { ...first, id: randomUUID(), status: 'idle', queued: 0, events: [{ id: randomUUID(), text: 'Second Group only' }] };
const task = { id: randomUUID(), botId: randomUUID(), threadId: randomUUID(), title: 'Task', status: 'running', revision: 1 };
const transfer = {
  moveId: randomUUID(), sourceRunnerId: source, targetRunnerId: destination, epoch: 1, checksum: '0'.repeat(64),
  sealedChecksum: '0'.repeat(64), bytes: 1, parts: 1, stored: 0, threadIds: [], state: 'staged',
};

type Locator = { runnerId: string; workspaceId: string; epoch: number; groupId: string };

async function fixture(kind: 'phone' | 'browser' = 'browser') {
  const b = memoryBackend();
  const { db } = b.ctx;
  const token = randomUUID();
  const expiresAt = Date.now() + 60_000;
  const tokenRow = await db.insert('tokens', { hash: await sha256(token), name: 'Paired device', kind, expiresAt, createdAt: Date.now() });
  const owner = { workspaceId: randomUUID(), ownerRunnerId: source, epoch: 1 };
  const workspace = { ...owner, profiles: [], groups: [first, second], notes: [], tasks: [task], requests: [] };
  const ownerRow = await db.insert('botWorkspaceOwners', owner);
  const workspaceRow = await db.insert('botWorkspaces', { runnerId: source, workspace });
  const locator: Locator = { runnerId: source, workspaceId: owner.workspaceId, epoch: 1, groupId: first.id };
  const read = (args: Record<string, unknown> = {}) => call(b.ctx, phone.groupDetail, { token, ...locator, requestId: randomUUID(), ...args });
  const unavailable = async (args: Record<string, unknown> = {}) => {
    const requestId = randomUUID();
    assert.deepEqual(await read({ requestId, ...args }), { status: 'unavailable', requestId: args.requestId ?? requestId });
  };
  const act = ({ runnerId, workspaceId, epoch }: Locator, action: Record<string, unknown>, operationId = randomUUID(), key: string = token) =>
    call(b.ctx, phone.actOnBotWorkspace, { token: key, runnerId, input: { workspaceId, epoch, operationId, action } });
  const post = (target = locator, operationId = randomUUID(), key: string = token) =>
    act(target, { kind: 'group.post', groupId: target.groupId, text: 'A paired message' }, operationId, key);
  return { ...b, db, token, tokenRow, expiresAt, owner, ownerRow, workspace, workspaceRow, locator, read, unavailable, post, act };
}

test('me advertises the independent Group detail capability for a paired phone', async () => {
  const f = await fixture('phone');
  const me = await call(f.ctx, phone.me, { token: f.token });
  assert.equal(me.groupDetail, 1);
  assert.equal(me.threadBotDetail, 1);
  assert.equal(me.apiVersion, API_VERSION);
});

test('Group detail reads only the selected preview, never participant or Task threads', async () => {
  const f = await fixture();
  const participant = { ...THREAD_BASICS, threadId: randomUUID(), runnerId: source, view: 'inbox', title: 'Participant',
    botLink: { botId: task.botId, conversationId: randomUUID(), groupId: first.id } };
  await f.db.insert('threads', participant);
  await f.db.insert('threads', { ...participant, threadId: task.threadId, botLink: { ...participant.botLink, taskId: task.id } });
  await f.db.patch('botWorkspaces', f.workspaceRow, { workspace: { ...f.workspace, groups: [
    { ...first, threadId: participant.threadId, events: [{ ...first.events[0], threadId: task.threadId }] }, second,
  ] } });
  const before = Date.now();
  const requestId = randomUUID().toUpperCase();
  f.resetReads();
  const { checkedAt, ...detail } = await f.read({ requestId });
  assert.ok(Number.isSafeInteger(checkedAt) && checkedAt >= before && checkedAt <= Date.now());
  assert.deepEqual(detail, { status: 'ready', requestId, ...f.locator, expiresAt: f.expiresAt, group: first });
  assert.equal(f.reads(), 3); // Exact token, owner and projection only.
  assert.deepEqual((await f.read({ groupId: second.id })).group, second);
  await f.unavailable({ groupId: randomUUID() });
  await assert.rejects(f.read({ threadId: participant.threadId }), ArgumentValidationError);
  assert.deepEqual(f.rows('commands'), []);
  assert.deepEqual(f.scheduled, []);
});

test('Group post independently rejects a staged move, stale source, wrong epoch and withdrawn Group', async () => {
  const f = await fixture();
  const current = { ...f.locator, runnerId: destination, epoch: 2 };
  const op = randomUUID();
  await f.db.patch('botWorkspaceOwners', f.ownerRow, { transfer });
  assert.equal(await outcome(f.post(f.locator, op)), 'notFound');
  await f.db.patch('botWorkspaceOwners', f.ownerRow, { transfer: { ...transfer, state: 'claimed' }, ownerRunnerId: destination, epoch: 2 });
  assert.equal(await outcome(f.post(f.locator, op)), 'notFound'); // Stale source projection remains.
  assert.equal(await outcome(f.post(current, op)), 'notFound'); // Destination has not published yet.
  const moved = { ...first, events: [{ id: randomUUID(), text: 'Destination Group only' }] };
  const workspace = { ...f.workspace, ownerRunnerId: destination, epoch: 2, groups: [moved, second] };
  const row = await f.db.insert('botWorkspaces', { runnerId: destination, workspace });
  assert.equal(await outcome(f.post({ ...current, epoch: 1 }, op)), 'notFound');
  assert.equal(await outcome(f.post({ ...current, workspaceId: randomUUID() }, op)), 'notFound');
  assert.equal(await outcome(f.post({ ...current, groupId: randomUUID() }, op)), 'notFound');
  await f.db.patch('botWorkspaces', row, { workspace: { ...workspace, groups: [second] } });
  assert.equal(await outcome(f.post(current, op)), 'notFound');
  assert.deepEqual(f.rows('commands'), []);
  const commandId = await f.post({ ...current, groupId: second.id }, op);
  const [command] = f.rows('commands');
  assert.equal(command?._id, commandId);
  assert.equal(command?.runnerId, destination);
  assert.equal(command?.kind, 'botDeviceAction');
  assert.equal(command?.threadId, undefined);
  assert.deepEqual(command?.args, { workspaceId: current.workspaceId, epoch: 2, operationId: op,
    action: { kind: 'group.post', groupId: second.id, text: 'A paired message' } });
});

test('Group detail withholds a stale or moving selection and requires an explicit current locator', async () => {
  const f = await fixture();
  const current = { ...f.locator, runnerId: destination, epoch: 2 };
  await f.db.patch('botWorkspaceOwners', f.ownerRow, { transfer });
  await f.unavailable();
  const moved = { ...first, events: [{ id: randomUUID(), text: 'Destination Group only' }] };
  const workspace = { ...f.workspace, ownerRunnerId: destination, epoch: 2, groups: [moved] };
  const row = await f.db.insert('botWorkspaces', { runnerId: destination, workspace });
  await f.unavailable(current); // A destination projection alone is not authority.
  await f.db.patch('botWorkspaceOwners', f.ownerRow, { transfer: { ...transfer, state: 'cancelled' } });
  assert.deepEqual((await f.read()).group, first);
  await f.db.patch('botWorkspaceOwners', f.ownerRow, { transfer: { ...transfer, state: 'claimed' }, ownerRunnerId: destination, epoch: 2 });
  await f.unavailable();
  await f.unavailable({ ...current, epoch: 1 });
  assert.deepEqual((await f.read(current)).group, moved);
  await f.db.patch('botWorkspaces', row, { workspace: { ...workspace, groups: [] } });
  await f.unavailable(current);
});

test('Group post fails closed on duplicate or malformed projection rows before queueing', async () => {
  const f = await fixture();
  const rejected = async () => assert.equal(await outcome(f.post()), 'notFound');
  for (const workspace of [
    { ...f.workspace, ownerRunnerId: destination }, { ...f.workspace, groups: [first, { ...second, id: first.id }] },
    { ...f.workspace, groups: [{ ...first, status: 'unknown-status' }] },
    { ...f.workspace, groups: [{ ...first, events: [{ id: first.events[0].id, text: 1 }] }] },
  ]) {
    await f.db.patch('botWorkspaces', f.workspaceRow, { workspace });
    await rejected();
    await f.unavailable();
  }
  await f.db.patch('botWorkspaces', f.workspaceRow, { workspace: f.workspace });
  const duplicateProjection = await f.db.insert('botWorkspaces', { runnerId: source, workspace: f.workspace });
  await rejected();
  await f.unavailable();
  await f.db.delete('botWorkspaces', duplicateProjection);
  const duplicateOwner = await f.db.insert('botWorkspaceOwners', f.owner);
  await rejected();
  await f.unavailable();
  await f.db.delete('botWorkspaceOwners', duplicateOwner);
  await f.db.delete('botWorkspaceOwners', f.ownerRow);
  await rejected();
  await f.unavailable();
  assert.deepEqual(f.rows('commands'), []);
  assert.deepEqual(f.rows('botWorkspaceOwners'), []); // No implicit owner registration.
  assert.deepEqual(f.scheduled, []);
});

test('Group route requires verified pairing and a well-formed locator', async () => {
  const f = await fixture('phone');
  const token = 'tbr_fixture-key';
  await f.db.insert('runnerKeys', { runnerId: source, keyHash: await sha256(token), name: 'Runner key', createdAt: 1 });
  assert.equal(await outcome(f.read({ token })), 'auth');
  assert.equal(await outcome(f.post(f.locator, randomUUID(), token)), 'auth');
  for (const requestId of ['', 'not-a-uuid', `${randomUUID()}\n`]) await f.unavailable({ requestId });
  for (const locator of [{ runnerId: '' }, { workspaceId: '' }, { groupId: '' }, { epoch: 0 }, { epoch: 1.5 }, { epoch: NaN }]) {
    await f.unavailable(locator);
    assert.equal(await outcome(f.post({ ...f.locator, ...locator })), 'notFound');
  }
  await f.db.patch('tokens', f.tokenRow, { expiresAt: Date.now() - 1 });
  assert.equal(await outcome(f.read()), 'auth');
  assert.equal(await outcome(f.post()), 'auth');
  await f.db.patch('tokens', f.tokenRow, { expiresAt: f.expiresAt, revokedAt: Date.now() });
  assert.equal(await outcome(f.read()), 'auth');
  assert.equal(await outcome(f.post()), 'auth');
  assert.deepEqual(f.rows('commands'), []);
});

test('a Group post receipt masks unknown or malformed results and cannot attach a Thread', async () => {
  const f = await fixture();
  const commandId = await f.post();
  const read = () => call(f.ctx, phone.command, { token: f.token, commandId });
  const receipt = { outcome: 'saved', eventId: randomUUID() };
  await f.db.patch('commands', commandId, { state: 'pending', result: JSON.stringify(receipt) });
  assert.deepEqual(await read(), { state: 'pending' });
  for (const result of ['{', 'null', '[]', '{}', JSON.stringify({ ...receipt, outcome: 'unknown' }),
    JSON.stringify({ ...receipt, eventId: null }), JSON.stringify({ ...receipt, eventId: '' })]) {
    await f.db.patch('commands', commandId, { state: 'done', result, resultThreadId: task.threadId });
    assert.deepEqual(await read(), { state: 'done' });
  }
  await f.db.patch('commands', commandId, { result: JSON.stringify({ ...receipt, threadId: task.threadId }) });
  assert.deepEqual(await read(), { state: 'done', result: receipt });
});

test('legacy non-Group actions do not need Group detail authority', async () => {
  const f = await fixture();
  await f.db.delete('botWorkspaceOwners', f.ownerRow);
  const action = { kind: 'task.stop', taskId: task.id, expectedRevision: task.revision };
  const commandId = await f.act(f.locator, action);
  assert.deepEqual(f.rows('commands')[0]?.args.action, action);
  await f.db.patch('commands', commandId, { state: 'done', result: JSON.stringify({ outcome: 'saved' }) });
  assert.deepEqual(await call(f.ctx, phone.command, { token: f.token, commandId }), { state: 'done', result: { outcome: 'saved' } });
});

test('Group memory follows the same authority as the conversation and includes only its exact scope', async () => {
  const f = await fixture();
  const memory = { scope: 'group', scopeId: first.id, revision: 'r1', rows: [{ id: 'safe', text: 'Selected Group note', pinned: true }] };
  await f.db.patch('botWorkspaces', f.workspaceRow, { workspace: { ...f.workspace, notes: [
    { ...memory, path: '/hidden/fixture', rows: [{ ...memory.rows[0], actor: 'fixture private field' }] },
    { ...memory, scopeId: second.id, rows: [{ id: 'other', text: 'Other Group note', pinned: false }] },
    { ...memory, scope: 'bot', rows: [{ id: 'other', text: 'Personal note', pinned: false }] },
  ] } });
  assert.deepEqual((await f.read()).memory, memory);
  const other = await f.read({ groupId: second.id });
  assert.equal(other.memory?.rows[0]?.text, 'Other Group note');

  await f.db.patch('botWorkspaceOwners', f.ownerRow, { transfer });
  await f.unavailable();
});

test('paired Group note writes stop at a staged move even if an older notes projection remains', async () => {
  const f = await fixture();
  const scope = { kind: 'group', id: first.id };
  const memory = { scope: 'group', scopeId: first.id, revision: 'r1', rows: [] };
  await f.db.patch('botWorkspaces', f.workspaceRow, { workspace: { ...f.workspace, notes: [memory] } });
  const add = () => f.act(f.locator, { kind: 'note.add', scope, expectedRevision: 'r1', text: 'A paired note' });
  await f.db.patch('botWorkspaceOwners', f.ownerRow, { transfer });
  assert.equal(await outcome(add()), 'notFound');
  assert.deepEqual(f.rows('commands'), []);
  await f.db.patch('botWorkspaceOwners', f.ownerRow, { transfer: { ...transfer, state: 'cancelled' } });
  assert.equal(typeof await add(), 'string');
});

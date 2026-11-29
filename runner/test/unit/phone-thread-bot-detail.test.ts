import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ArgumentValidationError, call, load, memoryBackend, outcome, THREAD_BASICS } from '../helpers/convex-memory.ts';

const phone = load('phone');
const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
const { API_VERSION } = load('version');
const runnerId = 'fixture-source';
const nextRunnerId = 'fixture-destination';
const profile = { id: 'fixture-bot', name: 'Example Bot', role: 'Example role', instructions: 'Example instructions', revision: 3 };

const projection = (ownerRunnerId: string, workspaceId: string, epoch: number) => ({
  ownerRunnerId, workspaceId, epoch, profiles: [profile],
  notes: [{ scope: 'bot', scopeId: profile.id, revision: 'fixture-note-revision', rows: [{ id: 'fixture-note', text: 'Not part of detail', pinned: false }] }],
  groups: [{ id: 'fixture-group', title: 'Group', status: 'idle', queued: 0, events: [{ id: 'fixture-event', text: 'Group history' }] }],
  tasks: [{ id: 'fixture-task', botId: profile.id, threadId: 'fixture-task-thread', title: 'Task', status: 'idle', revision: 1 }],
  requests: [{ id: 'fixture-request', threadId: 'fixture-request-thread', targetThreadId: 'fixture-target-thread', status: 'pending' }],
});

async function fixture(kind: 'phone' | 'browser' = 'phone') {
  const b = memoryBackend();
  const { db } = b.ctx;
  const token = randomUUID();
  const expiresAt = Date.now() + 60_000;
  const tokenRow = await db.insert('tokens', { hash: await sha256(token), name: 'Fixture device', kind, expiresAt, createdAt: Date.now() });
  const threadId = randomUUID();
  const botLink = { botId: profile.id, conversationId: randomUUID() };
  const thread = { ...THREAD_BASICS, threadId, runnerId, botLink, title: profile.name, needsYou: false, view: 'inbox' };
  const threadRow = await db.insert('threads', thread);
  const workspace = projection(runnerId, randomUUID(), 1);
  const workspaceRow = await db.insert('botWorkspaces', { runnerId, workspace });
  const owner = { ownerRunnerId: runnerId, workspaceId: workspace.workspaceId, epoch: 1 };
  const ownerRow = await db.insert('botWorkspaceOwners', owner);
  const read = (args: Record<string, unknown> = {}) => call(b.ctx, phone.threadBotDetail, { token, threadId, requestId: randomUUID(), ...args });
  const unavailable = async (args: Record<string, unknown> = {}) => {
    const requestId = randomUUID();
    assert.deepEqual(await read({ requestId, ...args }), { status: 'unavailable', requestId: args.requestId ?? requestId });
  };
  return { ...b, db, token, tokenRow, expiresAt, thread, threadRow, workspace, workspaceRow, owner, ownerRow, read, unavailable };
}

test('paired me explicitly advertises Thread Bot detail without changing its release version', async () => {
  const f = await fixture();
  const me = await call(f.ctx, phone.me, { token: f.token });
  assert.equal(me.threadBotDetail, 1);
  assert.equal(me.apiVersion, API_VERSION);
  assert.equal(me.expiresAt, new Date(f.expiresAt).toISOString());
});

test('detail reads only the exact Thread, conversation, and five fields of its current public Bot', async () => {
  const f = await fixture('browser');
  const other = projection(nextRunnerId, randomUUID(), 1);
  await f.db.insert('botWorkspaces', { runnerId: nextRunnerId, workspace: { ...other, profiles: [{ ...profile, instructions: 'Different workspace' }] } });
  await f.db.insert('botWorkspaceOwners', { ownerRunnerId: nextRunnerId, workspaceId: other.workspaceId, epoch: other.epoch });
  await f.db.insert('threads', { ...f.thread, threadId: randomUUID(), runnerId: nextRunnerId, botLink: { ...f.thread.botLink, conversationId: randomUUID() } });
  // This same workspace also has a same-name Bot with a different identity.
  await f.db.patch('botWorkspaces', f.workspaceRow, { workspace: { ...f.workspace, profiles: [{ ...profile, id: 'other-bot' }, profile] } });

  const requestId = randomUUID().toUpperCase();
  const before = Date.now();
  const { checkedAt, ...detail } = await f.read({ requestId });
  assert.ok(Number.isSafeInteger(checkedAt) && checkedAt >= before && checkedAt <= Date.now());
  assert.deepEqual(detail, {
    status: 'ready', requestId, threadId: f.thread.threadId, runnerId, botId: profile.id,
    conversationId: f.thread.botLink.conversationId, workspaceId: f.workspace.workspaceId,
    epoch: f.workspace.epoch, expiresAt: f.expiresAt, profile,
  });
  assert.deepEqual(f.rows('commands'), []);
  assert.equal(f.rows('threads').length, 2);
  assert.deepEqual(f.scheduled, []);
});

test('missing, ambiguous, nonordinary and withdrawn details all have the same response shape', async (t) => {
  await t.test('Thread identity, ordinary conversation link and exact public profile are required', async () => {
    const f = await fixture();
    await f.unavailable({ threadId: f.thread.threadId.slice(0, 8) });
    for (const botLink of [undefined, { ...f.thread.botLink, conversationId: '' },
      { ...f.thread.botLink, groupId: 'fixture-group' }, { ...f.thread.botLink, taskId: 'fixture-task' }]) {
      await f.db.patch('threads', f.threadRow, { botLink });
      await f.unavailable();
    }
    await f.db.patch('threads', f.threadRow, { botLink: f.thread.botLink });
    for (const profiles of [[{ ...profile, id: 'same-name-bot' }], [profile, profile], []]) {
      await f.db.patch('botWorkspaces', f.workspaceRow, { workspace: { ...f.workspace, profiles } });
      await f.unavailable();
    }
    assert.equal((await call(f.ctx, phone.threadRow, { token: f.token, threadId: f.thread.threadId })).title, f.thread.title);
    assert.deepEqual(await call(f.ctx, phone.botNoteErasures, { token: f.token, targets: [] }), []);
    await f.db.delete('threads', f.threadRow); // A withdrawn/private Thread does not have a mirrored row.
    await f.unavailable();
  });
  await t.test('one Thread and one workspace projection must identify the target', async () => {
    const f = await fixture();
    const duplicate = await f.db.insert('threads', f.thread);
    await f.unavailable();
    await f.db.delete('threads', duplicate);
    await f.db.insert('botWorkspaces', { runnerId, workspace: f.workspace });
    await f.unavailable();
  });
  await t.test('projection and ownership agree on Runner, workspace, and epoch', async () => {
    const f = await fixture();
    for (const workspace of [{ ...f.workspace, ownerRunnerId: nextRunnerId },
      { ...f.workspace, workspaceId: randomUUID() }, { ...f.workspace, epoch: 2 }]) {
      await f.db.patch('botWorkspaces', f.workspaceRow, { workspace });
      await f.unavailable();
    }
    await f.db.patch('botWorkspaces', f.workspaceRow, { workspace: f.workspace });
    await f.db.patch('botWorkspaceOwners', f.ownerRow, { ownerRunnerId: nextRunnerId });
    await f.unavailable();
  });
});

test('a staged relocation withholds detail, and releases it only to the current projected owner', async () => {
  const f = await fixture();
  const transfer = {
    moveId: randomUUID(), sourceRunnerId: runnerId, targetRunnerId: nextRunnerId, epoch: 1,
    checksum: '0'.repeat(64), sealedChecksum: '0'.repeat(64), bytes: 1, parts: 1, stored: 0,
    threadIds: [f.thread.threadId], state: 'staged',
  };
  await f.db.patch('botWorkspaceOwners', f.ownerRow, { transfer });
  await f.unavailable(); // Even with the source snapshot still available in this fixture.
  await f.db.patch('botWorkspaceOwners', f.ownerRow, { transfer: { ...transfer, state: 'cancelled' } });
  assert.equal((await f.read()).runnerId, runnerId);

  await f.db.patch('botWorkspaceOwners', f.ownerRow, { ownerRunnerId: nextRunnerId, epoch: 2, transfer: { ...transfer, state: 'claimed' } });
  await f.unavailable(); // The old source projection no longer has authority.
  await f.db.patch('threads', f.threadRow, { runnerId: nextRunnerId });
  await f.unavailable(); // Destination has not published a projection yet.
  await f.db.insert('botWorkspaces', { runnerId: nextRunnerId, workspace: projection(nextRunnerId, f.workspace.workspaceId, 2) });
  const detail = await f.read();
  assert.deepEqual([detail.status, detail.threadId, detail.conversationId, detail.runnerId, detail.workspaceId, detail.epoch],
    ['ready', f.thread.threadId, f.thread.botLink.conversationId, nextRunnerId, f.workspace.workspaceId, 2]);
});

test('public detail requires verified pairing and accepts no client-supplied Bot or workspace identity', async () => {
  const f = await fixture();
  const token = 'tbr_fixture-key';
  await f.db.insert('runnerKeys', { runnerId, keyHash: await sha256(token), name: 'Fixture runner', createdAt: 1 });
  assert.equal(await outcome(f.read({ token })), 'auth');
  assert.equal(await outcome(call(f.ctx, phone.me, { token })), 'auth');
  await assert.rejects(f.read({ botId: profile.id, workspaceId: f.workspace.workspaceId }), ArgumentValidationError);
  for (const requestId of ['', 'not-a-uuid', `${randomUUID()}\n`]) await f.unavailable({ requestId });
  await f.db.patch('tokens', f.tokenRow, { expiresAt: Date.now() - 1 });
  assert.equal(await outcome(f.read()), 'auth');
  await f.db.patch('tokens', f.tokenRow, { expiresAt: f.expiresAt, revokedAt: Date.now() });
  assert.equal(await outcome(f.read()), 'auth');
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../../src/fsutil.ts';
import { GroupHistoryWriteFence } from '../../src/bots/group-history-write-fence.ts';
import { GroupStore } from '../../src/bots/group-store.ts';
import { BotGroups } from '../../src/bots/groups.ts';
import { readPairedGroupPage, type PairedGroupCursor } from '../../src/bots/paired-group-page.ts';
import { BotRepository } from '../../src/bots/repository.ts';
import { makeHarness, tmpDir } from '../helpers/fakes.ts';
import { call, load, memoryBackend } from '../helpers/convex-memory.ts';

const { sha256 } = load('lib') as { sha256: (value: string) => Promise<string> };
const history = load('pairedGroupHistoryStore');
const sync = load('sync');
const moves = load('botWorkspaceMoves');
const runnerKey = 'tbr_synthetic-history-runner';
const runnerId = 'native-owner';
const startedAt = '2026-11-29T04:45:00.000Z';
const token = 'fixture-browser-session';
const otherToken = 'fixture-other-browser-session';
const at = '2026-11-29T04:00:00.000Z';
const groupId = randomUUID();
const otherGroupId = randomUUID();
const memberId = randomUUID();
const locator = { runnerId, workspaceId: randomUUID(), epoch: 1, groupId };
const generation = randomUUID();
const owner = { runnerId, startedAt, generation };
const sample = (id: string = groupId) => ({ id, title: 'Same title', status: 'idle', queued: 0, events: [] });

async function fixture(selectedGroup: string = groupId) {
  const selected = { ...locator, groupId: selectedGroup };
  const { ctx, rows } = memoryBackend();
  const expiresAt = Date.now() + 120_000;
  for (const key of [token, otherToken]) {
    await ctx.db.insert('tokens', { hash: await sha256(key), kind: 'browser', name: 'fixture', createdAt: Date.now(), expiresAt });
  }
  const targetRunnerId = 'fixture-destination';
  await ctx.db.insert('runnerKeys', { runnerId, keyHash: await sha256(runnerKey), name: 'Fixture', createdAt: Date.now() });
  await ctx.db.insert('runners', { runnerId: targetRunnerId, name: 'Destination', version: 'test', threadCount: 0, startedAt, draining: false, lastSeenAt: Date.now() });
  const liveId = await ctx.db.insert('runners', { runnerId, name: 'Fixture', threadCount: 0, startedAt, draining: false, lastSeenAt: Date.now() });
  const ownerId = await ctx.db.insert('botWorkspaceOwners', { workspaceId: locator.workspaceId, epoch: 1, ownerRunnerId: runnerId });
  const projection = {
    workspaceId: locator.workspaceId, epoch: 1, ownerRunnerId: runnerId, profiles: [], notes: [], tasks: [], requests: [],
    groups: [sample(selectedGroup), sample(otherGroupId)],
  };
  await ctx.db.insert('botWorkspaces', { runnerId, workspace: projection });
  const grant = () => ctx.db.insert('pairedGroupHistoryLeases', { ...owner, workspaceId: locator.workspaceId, epoch: 1, expiresAt });
  await grant();
  const request = (requestId = randomUUID(), options = { token, locator: selected }, cursor?: string) =>
    call(ctx, { handler: history.requestHistoryPage }, { ...options, generation, requestId, ...(cursor && { cursor }) });
  const heartbeat = (stamp = startedAt) => call(ctx, sync.heartbeat, { key: runnerKey,
    runner: { runnerId, name: 'Fixture', version: 'test', threadCount: 0, startedAt: stamp, draining: false } });
  const mirror = (workspace: typeof projection | null) => call(ctx, sync.setBotWorkspace, { key: runnerKey, runnerId, startedAt, workspace });
  const move = { key: runnerKey, runnerId, startedAt, workspaceId: locator.workspaceId, moveId: 'fixture-history-move', targetRunnerId, epoch: 1 };
  return { ctx, rows, request, ownerId, liveId, grant, expiresAt, heartbeat, mirror, projection, move, selected };
}

const first = { id: randomUUID(), seq: 21, at, kind: 'member', memberId, text: '表示する返信' };
const later = { id: randomUUID(), seq: 24, at, kind: 'owner', text: '同じ本文' };
const cursor = { beforeId: first.id, beforeSeq: first.seq, through: 30 };
const page = {
  info: { id: groupId, title: 'Same title', members: [{ id: memberId, name: 'Bot', role: '' }],
    adminId: memberId, mode: 'admin', status: 'idle', queued: 0 },
  events: [first, later], through: cursor.through, older: cursor,
};

test('Group history binds the request to the pairing and consumes one exact body once', async () => {
  const f = await fixture();
  const req = randomUUID();
  const queued = await f.request(req);
  assert.equal(queued.state, 'pending');
  assert.deepEqual(await f.request(req), queued, 'retry of the request returns the same ticket');
  assert.equal((await f.request(req, { token, locator: { ...locator, groupId: otherGroupId } })).state, 'unavailable');
  assert.equal((await history.pendingHistoryPages(f.ctx, { ...owner, generation: randomUUID() })).length, 0);
  assert.deepEqual(await history.pendingHistoryPages(f.ctx, owner), [{ id: queued.id, locator }]);
  const attempt = randomUUID();
  assert.equal(await history.takeHistoryPage(f.ctx, owner, queued.id, attempt), true);
  assert.equal(await history.takeHistoryPage(f.ctx, owner, queued.id, attempt), true);
  assert.equal(await history.takeHistoryPage(f.ctx, owner, queued.id, randomUUID()), false);
  assert.equal(await history.finishHistoryPage(f.ctx, owner, queued.id, attempt, { state: 'ready', page }), true);
  assert.deepEqual(await history.historyPageState(f.ctx, { token, locator, id: queued.id }), { state: 'ready' });
  assert.deepEqual(await history.historyPageState(f.ctx, { token: otherToken, locator, id: queued.id }), { state: 'unavailable' });
  assert.equal((await history.consumeHistoryPage(f.ctx, { token: otherToken, locator, id: queued.id })).state, 'unavailable');
  assert.deepEqual(await history.consumeHistoryPage(f.ctx, { token, locator, id: queued.id }),
    { state: 'ready', page: { info: page.info, events: page.events, through: page.through }, older: queued.id });
  assert.equal((await history.consumeHistoryPage(f.ctx, { token, locator, id: queued.id })).state, 'unavailable');
  assert.doesNotMatch(JSON.stringify(f.rows('pairedGroupHistoryTickets')), /表示する返信|同じ本文/);
  assert.deepEqual(f.rows('commands'), []);
  assert.equal((await f.request(randomUUID(), { token, locator: { ...locator, groupId: otherGroupId } }, queued.id)).state, 'invalid-cursor');
  assert.equal((await f.request(randomUUID(), { token: otherToken, locator }, queued.id)).state, 'invalid-cursor');
  for (let i = 0; i < 2; i++) {
    const prior = await f.request(randomUUID(), { token, locator }, queued.id);
    assert.equal(prior.state, 'pending', 'lost delivery can issue a new read of the same boundary');
    assert.ok((await history.pendingHistoryPages(f.ctx, owner)).some((item: { id: string; cursor: unknown }) =>
      item.id === prior.id && JSON.stringify(item.cursor) === JSON.stringify(cursor)));
  }
});

test('paired history stops advertising and allocating tickets at the pairing deadline', async t => {
  const f = await fixture();
  const pairing = f.rows('tokens')[0];
  const deadline = f.expiresAt - 60_000;
  await f.ctx.db.patch('tokens', pairing._id, { expiresAt: deadline });
  let now = deadline - 1;
  t.mock.method(Date, 'now', () => now);
  const here = { token, locator };
  assert.deepEqual(await history.historyReadAuthority(f.ctx, here), { state: 'available', generation, expiresAt: deadline });
  const queued = await f.request();
  assert.equal(queued.state, 'pending');

  now = deadline;
  assert.deepEqual(await history.historyReadAuthority(f.ctx, here), { state: 'unavailable' });
  assert.deepEqual(await f.request(), { state: 'unavailable' });
  assert.equal(f.rows('pairedGroupHistoryTickets').length, 1);
  assert.deepEqual(await history.historyPageState(f.ctx, { ...here, id: queued.id }), { state: 'unavailable' });
  assert.deepEqual(await history.consumeHistoryPage(f.ctx, { ...here, id: queued.id }), { state: 'unavailable' });

  now = deadline + 1;
  await assert.rejects(() => history.historyReadAuthority(f.ctx, here));
  await assert.rejects(() => f.request());
});

test('invalid pages are discarded, including a forged cursor and excess or unknown content', async () => {
  const f = await fixture();
  for (const bad of [
    { ...page, info: { ...page.info, id: otherGroupId } },
    { ...page, events: [later, first] },
    { ...page, events: [{ ...first, memberId: randomUUID() }, later] },
    { ...page, events: [{ ...first, threadId: 'unexported' }, later] },
    { ...page, events: [{ ...first, text: '漢'.repeat(24_000) }, later] },
    { ...page, older: { ...cursor, beforeId: later.id } },
  ]) {
    const { id } = await f.request();
    const attempt = randomUUID();
    assert.equal(await history.takeHistoryPage(f.ctx, owner, id, attempt), true);
    assert.equal(await history.finishHistoryPage(f.ctx, owner, id, attempt, { state: 'ready', page: bad }), false);
    const result = await history.consumeHistoryPage(f.ctx, { token, locator, id });
    assert.equal(Object.hasOwn(result, 'page'), false);
    await history.cancelHistoryPage(f.ctx, { token, locator, id });
  }
});

test('a new process, withdrawal and same-epoch move cancellation cannot return earlier pages', async () => {
  for (const withdraw of ['process', 'withdraw', 'move', 'cancel', 'token'] as const) {
    const f = await fixture();
    const first = await f.request();
    const attempt = randomUUID();
    assert.equal(await history.takeHistoryPage(f.ctx, owner, first.id, attempt), true);
    assert.equal(await history.finishHistoryPage(f.ctx, owner, first.id, attempt, { state: 'ready', page }), true);
    if (withdraw === 'process') await f.ctx.db.patch('runners', f.liveId, { startedAt: '2026-11-29T04:46:00.000Z' });
    if (withdraw === 'withdraw') await history.retireHistoryLease(f.ctx, locator.workspaceId);
    if (withdraw === 'move') {
      await f.ctx.db.patch('botWorkspaceOwners', f.ownerId, { transfer: { state: 'staged', moveId: 'new-move' } });
      await history.retireHistoryLease(f.ctx, locator.workspaceId);
      await f.ctx.db.patch('botWorkspaceOwners', f.ownerId, { transfer: { state: 'cancelled', moveId: 'new-move' } });
    }
    if (withdraw === 'cancel') await history.cancelHistoryPage(f.ctx, { token, locator, id: first.id });
    if (withdraw === 'token') {
      const tokenRow = f.rows('tokens')[0];
      assert.ok(tokenRow);
      await f.ctx.db.patch('tokens', tokenRow._id, { revokedAt: Date.now() });
      await assert.rejects(() => history.consumeHistoryPage(f.ctx, { token, locator, id: first.id }));
      continue;
    }
    assert.deepEqual(await history.consumeHistoryPage(f.ctx, { token, locator, id: first.id }), { state: 'unavailable' }, withdraw);
    assert.doesNotMatch(JSON.stringify(f.rows('pairedGroupHistoryTickets')), /表示する返信/);
    if (withdraw === 'withdraw' || withdraw === 'move') {
      assert.equal((await f.request()).state, 'unavailable', 'no fallback against the v1 mirror');
    }
  }
});

test('actual heartbeat replacement, mirror withdrawal and workspace begin retire a rich read before republication', async () => {
  for (const event of ['replacement', 'withdrawal', 'move'] as const) {
    const f = await fixture();
    const pending = await f.request();
    const attempt = randomUUID();
    assert.equal(await history.takeHistoryPage(f.ctx, owner, pending.id, attempt), true);
    assert.equal(await history.finishHistoryPage(f.ctx, owner, pending.id, attempt, { state: 'ready', page }), true);
    await f.heartbeat();
    assert.deepEqual(await history.historyPageState(f.ctx, { token, locator, id: pending.id }), { state: 'ready' });
    if (event === 'replacement') {
      await f.heartbeat('2026-11-29T04:46:00.000Z');
      await f.heartbeat(startedAt); // a delayed heartbeat must not reinstate retired rich reads
    }
    if (event === 'withdrawal') {
      await f.mirror(null);
      await f.mirror(f.projection);
    }
    if (event === 'move') {
      await call(f.ctx, moves.begin, { ...f.move, checksum: 'a'.repeat(64), sealedChecksum: 'b'.repeat(64),
        bytes: 1, parts: 1, threadIds: [] });
      await call(f.ctx, moves.cancel, f.move);
      await f.mirror(f.projection);
    }
    assert.equal((await f.request()).state, 'unavailable', event);
    assert.equal((await history.consumeHistoryPage(f.ctx, { token, locator, id: pending.id })).state, 'unavailable', event);
    assert.equal(f.rows('pairedGroupHistoryLeases').length, 0);
  }
});

test('the runner quota counts ready bodies, and the internal sweep deletes expired payloads', async () => {
  const f = await fixture();
  const ids: string[] = [];
  for (let n = 0; n < 16; n++) {
    const ticket = await f.request();
    assert.equal(ticket.state, 'pending');
    const attempt = randomUUID();
    assert.equal(await history.takeHistoryPage(f.ctx, owner, ticket.id, attempt), true);
    assert.equal(await history.finishHistoryPage(f.ctx, owner, ticket.id, attempt, { state: 'ready', page }), true);
    ids.push(ticket.id);
  }
  assert.equal((await f.request(randomUUID(), { token: otherToken, locator })).state, 'try-again');
  await f.ctx.db.patch('pairedGroupHistoryTickets', ids[0], { expiresAt: Date.now() - 1 });
  await call(f.ctx, sync.expirePairedGroupHistory, {});
  assert.equal(f.rows('pairedGroupHistoryTickets').length, 15);
  assert.equal((await f.request()).state, 'pending');
});

test('older replies must keep the same frozen sequence and stay behind the previous boundary', async () => {
  const f = await fixture();
  const head = await f.request();
  const firstAttempt = randomUUID();
  assert.equal(await history.takeHistoryPage(f.ctx, owner, head.id, firstAttempt), true);
  assert.equal(await history.finishHistoryPage(f.ctx, owner, head.id, firstAttempt, { state: 'ready', page }), true);
  const reply = await history.consumeHistoryPage(f.ctx, { token, locator, id: head.id });
  const next = await f.request(randomUUID(), { token, locator }, reply.older);
  const attempt = randomUUID();
  assert.equal(await history.takeHistoryPage(f.ctx, owner, next.id, attempt), true);
  const olderEvent = { ...later, seq: 9, id: randomUUID() };
  const olderPage = { info: page.info, events: [olderEvent], through: page.through };
  for (const invalid of [{ ...olderPage, through: page.through + 1 }, { ...olderPage, events: [first] }]) {
    assert.equal(await history.finishHistoryPage(f.ctx, owner, next.id, attempt, { state: 'ready', page: invalid }), false);
  }
  assert.equal(await history.finishHistoryPage(f.ctx, owner, next.id, attempt, { state: 'ready', page: olderPage }), true);
  assert.deepEqual(await history.consumeHistoryPage(f.ctx, { token, locator, id: next.id }), { state: 'ready', page: olderPage });
});

test('a real Group book serves the original pages in order through one-use delivery', async () => {
  const root = join(tmpDir(), 'bots');
  const repo = new BotRepository(root, runnerId);
  const bot = repo.create({ name: 'Editor' });
  const stored = new GroupStore(root, repo, () => {});
  const group = stored.create({ title: 'Same title', teamId: repo.workspaceId(), adminId: bot.id, memberIds: [bot.id] }, undefined, at);
  const expected = Array.from({ length: 43 }, () => stored.post(group.id, randomUUID(), '同じ本文', at).eventId);
  const f = await fixture(group.id);
  async function fetchPage(previous?: string) {
    const { id, state } = await f.request(randomUUID(), { token, locator: f.selected }, previous);
    assert.equal(state, 'pending');
    const pending: { id: string; cursor?: PairedGroupCursor } = (await history.pendingHistoryPages(f.ctx, owner))
      .find((item: { id: string }) => item.id === id);
    assert.ok(pending);
    const response = readPairedGroupPage(stored.get(group.id), new Map([[bot.id, bot]]), String, pending.cursor);
    assert.ok(response);
    const attempt = randomUUID();
    assert.equal(await history.takeHistoryPage(f.ctx, owner, id, attempt), true);
    assert.equal(await call(f.ctx, { handler: () => history.finishHistoryPage(f.ctx, owner, id, attempt, { state: 'ready', page: response }) }, {}), true);
    return await call(f.ctx, { handler: history.consumeHistoryPage }, { token, locator: f.selected, id });
  }
  const head = await fetchPage();
  assert.equal(head.state, 'ready');
  stored.post(group.id, randomUUID(), 'Appended after the head', at);
  const recent = await fetchPage(head.older);
  const old = await fetchPage(recent.older);
  assert.equal(old.older, undefined);
  assert.equal(recent.page.through, head.page.through);
  assert.equal(old.page.through, head.page.through);
  assert.deepEqual([old, recent, head].flatMap(reply => reply.page.events.map((event: { id: string }) => event.id)), expected);
  assert.doesNotMatch(JSON.stringify(f.rows('pairedGroupHistoryTickets')), /同じ本文|Appended after the head/);
});

test('the indexed wire requires the exact live runner key and applies validators on both sides', async () => {
  const wire = load('pairedGroupHistory');
  const f = await fixture();
  const { id } = await call(f.ctx, wire.request, { token, locator, generation, requestId: randomUUID() });
  const credentials = { ...owner, key: runnerKey };
  assert.deepEqual(await call(f.ctx, wire.pending, credentials), [{ id, locator }]);
  const attempt = randomUUID();
  await assert.rejects(() => call(f.ctx, wire.take, { ...credentials, key: token, id, attempt }), /bad runner key/);
  await assert.rejects(() => call(f.ctx, wire.take, { ...credentials, runnerId: f.move.targetRunnerId, id, attempt }), /workspace/);
  await assert.rejects(() => call(f.ctx, wire.take, { ...credentials, startedAt: 'retired', id, attempt }), /workspace/);
  assert.equal(await call(f.ctx, wire.take, { ...credentials, id, attempt }), true);
  await assert.rejects(() => call(f.ctx, wire.finish, { ...credentials, id, attempt,
    result: { state: 'ready', page: { ...page, events: [{ ...first, threadId: 'private' }] } } }), /validators/);
  assert.equal(await call(f.ctx, wire.finish, { ...credentials, id, attempt, result: { state: 'ready', page } }), true);
  assert.deepEqual(await call(f.ctx, wire.status, { token, locator, id }), { state: 'ready' });
  assert.deepEqual(await call(f.ctx, wire.consume, { token: otherToken, locator, id }), { state: 'unavailable' });
  const received = await call(f.ctx, wire.consume, { token, locator, id });
  assert.equal(received.state, 'ready');
  assert.equal(received.older, id);
  assert.equal(received.page.older, undefined);
});

test('a local visibility change revokes only its matching process and generation before commit', async () => {
  const wire = load('pairedGroupHistory');
  const f = await fixture();
  const { id } = await call(f.ctx, wire.request, { token, locator, generation, requestId: randomUUID() });
  const frame = { ...owner, key: runnerKey, workspaceId: locator.workspaceId, epoch: locator.epoch };
  assert.equal(await call(f.ctx, wire.revoke, { ...frame, generation: randomUUID() }), false);
  assert.equal(await call(f.ctx, wire.revoke, { ...frame, epoch: 2 }), false);
  assert.deepEqual(await call(f.ctx, wire.status, { token, locator, id }), { state: 'pending' });
  assert.equal(await call(f.ctx, wire.revoke, frame), true);
  assert.deepEqual(await call(f.ctx, wire.status, { token, locator, id }), { state: 'unavailable' });
  assert.equal(f.rows('pairedGroupHistoryTickets').length, 0);
  assert.equal(await call(f.ctx, wire.revoke, frame), true, 'committed revocation survives loss of its reply');
  await f.grant();
  assert.deepEqual(await call(f.ctx, wire.authority, { token, locator }), { state: 'unavailable' }, 'revoked generation remains hidden');
  assert.equal(await call(f.ctx, wire.revoke, frame), true, 'an exact reappearing row is cleared again');
  assert.equal(f.rows('pairedGroupHistoryLeases').length, 0);
  const replacement = { ...owner, generation: randomUUID(), workspaceId: locator.workspaceId, epoch: locator.epoch,
    expiresAt: Date.now() + 60_000 };
  await f.ctx.db.insert('pairedGroupHistoryLeases', replacement);
  assert.equal(await call(f.ctx, wire.revoke, frame), true, 'an old grant receipt does not revoke a different grant');
  assert.equal((await call(f.ctx, wire.authority, { token, locator })).generation, replacement.generation);
  assert.equal(await call(f.ctx, wire.revoke, { ...frame, epoch: locator.epoch + 1 }), false);
  const [receipt] = f.rows('pairedGroupHistoryRevocations');
  assert.ok(receipt.expiresAt > Date.now());
  await f.ctx.db.patch('pairedGroupHistoryRevocations', receipt._id, { expiresAt: Date.now() - 1 });
  assert.equal(await call(f.ctx, wire.revoke, frame), false, 'an expired proof is not a confirmation');
  await call(f.ctx, sync.expirePairedGroupHistory, {});
  assert.equal(f.rows('pairedGroupHistoryRevocations').length, 0);
});

test('the selected real Group book removes a member only after the real backend makes ready pages unavailable', async t => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, runnerId);
  const chief = repo.create({ name: 'Chief' });
  const departing = repo.create({ name: 'Departing' });
  const fence = new GroupHistoryWriteFence();
  const disk = () => new GroupStore(root, repo, () => {});
  const store = new GroupStore(root, repo, () => {}, atomicWriteFileSync, undefined, undefined, undefined, fence);
  const runner = makeHarness(home).runner;
  t.after(() => runner.shutdown());
  const groups = new BotGroups({ runner, store, owns: () => true });
  const group = groups.create({ title: 'Desk', teamId: repo.workspaceId(), adminId: chief.id, memberIds: [chief.id, departing.id] });
  const f = await fixture(group.id);
  const wire = load('pairedGroupHistory');
  const selected = { token, locator: f.selected }, credentials = { ...owner, key: runnerKey };
  const { id } = await call(f.ctx, wire.request, { ...selected, generation, requestId: randomUUID() });
  const attempt = randomUUID();
  assert.equal(await call(f.ctx, wire.take, { ...credentials, id, attempt }), true);
  const oldPage = readPairedGroupPage(disk().get(group.id), new Map([[chief.id, chief], [departing.id, departing]]), String);
  assert.equal(oldPage?.info.members.some(member => member.id === departing.id), true);
  assert.equal(await call(f.ctx, wire.finish, { ...credentials, id, attempt, result: { state: 'ready', page: oldPage } }), true);
  const allowRevoke = Promise.withResolvers<void>();
  let callbacks = 0;
  const grant = { revoke: async () => {
    await allowRevoke.promise;
    const cleared = await call(f.ctx, wire.revoke, { ...credentials, workspaceId: f.selected.workspaceId, epoch: 1 });
    assert.deepEqual(await call(f.ctx, wire.consume, { ...selected, id }), { state: 'unavailable' });
    assert.deepEqual(disk().get(group.id).group.memberIds, [chief.id, departing.id]);
    if (++callbacks === 1) throw new Error('reply lost after backend commit');
    return cleared === true;
  } };
  fence.track(grant);
  const update = groups.update(group.id, group.revision, { memberIds: [chief.id] });
  assert.deepEqual(await call(f.ctx, wire.status, { ...selected, id }), { state: 'ready' });
  assert.equal(fence.mayServe(grant), false);
  const unconfirmed = assert.rejects(update, /Retry/);
  allowRevoke.resolve();
  await unconfirmed;
  assert.deepEqual(disk().get(group.id).group.memberIds, [chief.id, departing.id]);
  assert.deepEqual(await call(f.ctx, wire.consume, { ...selected, id }), { state: 'unavailable' });
  await groups.update(group.id, group.revision, { memberIds: [chief.id] });
  assert.deepEqual(disk().get(group.id).group.memberIds, [chief.id]);
  assert.deepEqual(await call(f.ctx, wire.consume, { ...selected, id }), { state: 'unavailable' });
});

test('Convex redacts Group roster roles before retaining a ready page', async () => {
  const f = await fixture();
  const { id } = await f.request();
  const attempt = randomUUID();
  assert.equal(await history.takeHistoryPage(f.ctx, owner, id, attempt), true);
  const secret = 'fixture-do-not-mirror-credential';
  const info = { ...page.info, members: [{ ...page.info.members[0], role: `password: "${secret}"` }] };
  assert.equal(await history.finishHistoryPage(f.ctx, owner, id, attempt, { state: 'ready', page: { ...page, info } }), true);
  assert.doesNotMatch(JSON.stringify(f.rows('pairedGroupHistoryTickets')), new RegExp(secret));
  const got = await history.consumeHistoryPage(f.ctx, { token, locator, id });
  assert.match(got.page.info.members[0].role, /REDACTED/);
});

test('a late duplicate enqueue cannot reopen a cancelled request or join a new visibility generation', async () => {
  const f = await fixture();
  const requestId = randomUUID();
  const wire = load('pairedGroupHistory');
  const selected = { token, locator };
  assert.equal((await call(f.ctx, wire.authority, selected)).generation, generation);
  const { id } = await call(f.ctx, wire.request, { ...selected, generation, requestId });
  assert.equal(await call(f.ctx, wire.cancel, { ...selected, id }), true);
  assert.deepEqual(await call(f.ctx, wire.request, { ...selected, generation, requestId }), { state: 'unavailable' });
  await history.retireHistoryLease(f.ctx, locator.workspaceId);
  const nextGeneration = randomUUID();
  await f.ctx.db.insert('pairedGroupHistoryLeases', { ...owner, workspaceId: locator.workspaceId, epoch: 1,
    expiresAt: f.expiresAt, generation: nextGeneration });
  assert.equal((await call(f.ctx, wire.authority, selected)).generation, nextGeneration);
  assert.deepEqual(await call(f.ctx, wire.request, { ...selected, generation, requestId: randomUUID() }), { state: 'unavailable' });
  assert.equal((await call(f.ctx, wire.request, { ...selected, generation: nextGeneration, requestId: randomUUID() })).state, 'pending');
  assert.doesNotMatch(JSON.stringify(f.rows('pairedGroupHistoryTickets')), /表示する返信|同じ本文/);
});

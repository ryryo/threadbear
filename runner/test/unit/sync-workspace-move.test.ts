import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { nullLogger } from '../../src/log.ts';
import { sha256 as digest } from '../../src/move-pack.ts';
import { BOT_WORKER_API_VERSION, ConvexSync, HEARTBEAT_MS } from '../../src/sync.ts';
import { call, load, memoryBackend, outcome } from '../helpers/convex-memory.ts';
import { makeHarness, tick } from '../helpers/fakes.ts';

const syncHandlers = load('sync');
const moves = load('botWorkspaceMoves');
const phone = load('phone');
const { sha256 } = load('lib') as { sha256: (value: string) => Promise<string> };
const source = 'source';
const target = 'destination';
const startedAt = '2026-10-27T00:00:00.000Z';
const key = (runnerId: string) => `tbr_${runnerId}`;

async function fixture(options: { mirrorReply?: Promise<void>; loseBeginReply?: boolean } = {}) {
  const backend = memoryBackend();
  const { ctx } = backend;
  const h = makeHarness();
  const token = randomUUID();
  for (const runnerId of [source, target]) {
    await ctx.db.insert('runnerKeys', { runnerId, keyHash: await sha256(key(runnerId)), name: runnerId, createdAt: 1 });
    await ctx.db.insert('runners', { runnerId, name: runnerId, version: 'test', startedAt, draining: false, threadCount: 0, lastSeenAt: Date.now() });
  }
  await ctx.db.insert('tokens', { hash: await sha256(token), name: 'Fixture phone', kind: 'phone', expiresAt: Date.now() + 60_000, createdAt: Date.now() });
  const workspaceId = randomUUID();
  const group = { id: randomUUID(), title: 'Standup', status: 'idle', queued: 0, events: [{ id: randomUUID(), text: 'Before the move' }] };
  const projection = { workspaceId, ownerRunnerId: source, epoch: 1, groups: [group], notes: [], tasks: [], requests: [],
    profiles: [{ id: 'editor', name: 'Editor', role: '', instructions: '', revision: 1 }] };
  // Match main.ts: the local snapshot is unavailable while frozen and stays so after a claim.
  let visible: typeof projection | null = projection;
  const writes: unknown[] = [];
  const transitions: string[] = [];
  const sync = new ConvexSync({
    config: { enabled: true, url: 'https://unused.invalid', name: source, runnerId: source },
    key: key(source), runner: h.runner, version: 'test', startedAt, clock: h.clock, log: nullLogger,
    subscriber: { subscribe: () => () => {}, close: () => {} },
    botWorkspace: () => visible,
    post: async (_kind, fn, args) => {
      if (fn === 'sync:heartbeat') return { apiVersion: BOT_WORKER_API_VERSION };
      if (fn === 'sync:setBotWorkspace') {
        writes.push(args.workspace);
        const reply = await call(ctx, syncHandlers.setBotWorkspace, args);
        if (writes.length === 1) await options.mirrorReply;
        return reply;
      }
      if (fn.startsWith('botWorkspaceMoves:')) {
        transitions.push(fn);
        const reply = await call(ctx, moves[fn.split(':')[1]], args);
        if (fn === 'botWorkspaceMoves:begin' && options.loseBeginReply) throw new Error('lost begin reply');
        return reply;
      }
      return null;
    },
  });
  const sealed = Buffer.from('synthetic sealed part');
  const locator = { workspaceId, moveId: 'fixture-move' };
  const move = { ...locator, targetRunnerId: target, epoch: 1 };
  const begin = (id = move.moveId) => sync.botWorkspaceMoveCall('mutation', 'botWorkspaceMoves:begin', {
    ...move, moveId: id, checksum: digest(sealed), sealedChecksum: digest(sealed), bytes: sealed.length, parts: 1, threadIds: [],
  });
  const cancel = (id = move.moveId) => sync.botWorkspaceMoveCall('mutation', 'botWorkspaceMoves:cancel', { ...move, moveId: id });
  const state = (id = move.moveId) => sync.botWorkspaceMoveCall('query', 'botWorkspaceMoves:state', { ...locator, moveId: id });
  const claim = async (id = move.moveId) => {
    await sync.botWorkspaceMoveCall('mutation', 'botWorkspaceMoves:putPart', { ...locator, moveId: id, index: 0, data: sealed.toString('base64') });
    return call(ctx, moves.claim, { ...locator, moveId: id, checksum: digest(sealed), key: key(target), runnerId: target, startedAt });
  };
  const publishTarget = () => call(ctx, syncHandlers.setBotWorkspace, {
    key: key(target), runnerId: target, startedAt, workspace: { ...projection, ownerRunnerId: target, epoch: 2 },
  });
  const detail = (runnerId = source, epoch = 1) => call(ctx, phone.groupDetail, { token, runnerId, workspaceId, epoch, groupId: group.id, requestId: randomUUID() });
  const postGroup = (runnerId = source, epoch = 1) => outcome(call(ctx, phone.actOnBotWorkspace, {
    token, runnerId, input: { workspaceId, epoch, operationId: randomUUID(), action: { kind: 'group.post', groupId: group.id, text: 'Paired post' } },
  }));
  const heartbeat = async () => { h.clock.advance(HEARTBEAT_MS); await tick(20); };
  sync.start();
  await tick(20);
  return { ...backend, sync, projection, group, writes, transitions, begin, cancel, state, claim, publishTarget, detail, postGroup, heartbeat,
    freeze: () => { visible = null; }, thaw: () => { visible = projection; } };
}

test('begin then cancel without a mirror write republishes the identical Group at the same owner and epoch', async () => {
  const f = await fixture();
  try {
    assert.deepEqual(f.writes, [f.projection]);
    assert.deepEqual((await f.detail()).group, f.group);
    f.freeze();
    assert.deepEqual(await f.begin(), { state: 'staged', workspaceId: f.projection.workspaceId, moveId: 'fixture-move', ownerRunnerId: source, epoch: 1 });
    assert.deepEqual(f.rows('botWorkspaces'), [], 'begin deletes the actual device row');
    assert.equal((await f.detail()).status, 'unavailable');
    assert.equal(await f.postGroup(), 'notFound');
    assert.deepEqual(await f.cancel(), { state: 'cancelled', workspaceId: f.projection.workspaceId, moveId: 'fixture-move', ownerRunnerId: source, epoch: 1 });
    f.thaw();
    assert.deepEqual(f.writes, [f.projection], 'no setBotWorkspace ran during the freeze');
    assert.equal((await f.detail()).status, 'unavailable', 'cancel itself does not restore the row');
    assert.equal(await f.postGroup(), 'notFound');

    await f.heartbeat();
    assert.deepEqual(f.writes, [f.projection, f.projection], 'the next heartbeat must republish the same payload');
    assert.deepEqual((await f.detail()).group, f.group);
    assert.equal(await f.postGroup(), 'ok');
    assert.equal((await f.detail(target, 2)).status, 'unavailable');

    // Historical receipts do not invalidate the just-restored current projection.
    await f.state();
    await f.cancel();
    await f.begin();
    await f.heartbeat();
    assert.equal(f.writes.length, 2);
  } finally {
    await f.sync.stop();
  }
});

test('an older mirror acknowledgement drains before begin can delete the device row', async () => {
  let release!: () => void;
  const mirrorReply = new Promise<void>(resolve => { release = resolve; });
  const f = await fixture({ mirrorReply });
  let pending: Promise<unknown> | undefined;
  try {
    assert.deepEqual((await f.detail()).group, f.group, 'the write committed; only its acknowledgement is delayed');
    f.freeze();
    pending = f.begin();
    await tick(20);
    assert.deepEqual(f.transitions, []);
    release();
    await pending;
    await f.cancel();
    f.thaw();
    await f.heartbeat();
    assert.deepEqual(f.writes, [f.projection, f.projection]);
    assert.deepEqual((await f.detail()).group, f.group);
  } finally {
    release();
    await pending?.catch(() => {});
    await f.sync.stop();
  }
});

test('a lost begin reply still leaves the same-owner cancel eligible for normal republication', async () => {
  const f = await fixture({ loseBeginReply: true });
  try {
    f.freeze();
    await assert.rejects(f.begin(), /lost begin reply/);
    assert.deepEqual(f.rows('botWorkspaces'), []);
    await f.cancel();
    f.thaw();
    await f.heartbeat();
    assert.deepEqual(f.writes, [f.projection, f.projection]);
    assert.deepEqual((await f.detail()).group, f.group);
  } finally {
    await f.sync.stop();
  }
});

test('claim keeps the old owner withdrawn despite historical same-epoch cancellation receipts', async () => {
  const f = await fixture();
  try {
    const prior = 'prior-move';
    f.freeze();
    await f.begin(prior);
    await f.cancel(prior);
    f.thaw();
    await f.heartbeat();
    f.freeze();
    await f.begin();
    await f.claim();
    const frozenWrites = f.writes.length;
    for (const receipt of [await f.state(prior), await f.cancel(prior), await f.begin(prior)]) {
      assert.deepEqual(receipt, { state: 'cancelled', workspaceId: f.projection.workspaceId, moveId: prior, ownerRunnerId: source, epoch: 1 });
    }
    await f.heartbeat();
    assert.equal(f.writes.length, frozenWrites, 'neither the claim nor obsolete replies should force a source write');
    assert.equal((await f.detail()).status, 'unavailable');
    assert.equal((await f.detail(target, 2)).status, 'unavailable');
    assert.equal(await f.postGroup(), 'notFound');
    assert.equal(await f.postGroup(target, 2), 'notFound');
    await f.publishTarget();
    await f.heartbeat();
    assert.equal(f.writes.length, frozenWrites);
    assert.equal((await f.detail()).status, 'unavailable');
    assert.deepEqual((await f.detail(target, 2)).group, f.group);
    assert.equal(await f.postGroup(target, 2), 'ok');
  } finally {
    await f.sync.stop();
  }
});

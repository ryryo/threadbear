// Bot rows and workspace projections in the Convex mirror: public links,
// privacy withdrawals and the fork-capability gates they wait for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tick } from '../../helpers/fakes.ts';
import { BACKEND_API_VERSION, HEARTBEAT_MS, forBackend, toThreadDoc } from '../../../src/sync.ts';
import type { ThreadSummary } from '../../../src/protocol.ts';
import { ForkCapability, backendCapabilitiesOf } from '../../../src/backend-api.ts';
import { currentBackendHeartbeat, setupBotSync, setupBotSyncFull } from '../../helpers/sync-bot-harness.ts';

test('a private conversion withdraws the runner-owned index and waits for its mirror row to disappear', async () => {
  const privateIds = new Set<string>();
  let previous: { threadId: string }[] = [];
  const f = setupBotSyncFull({ apiVersion: BACKEND_API_VERSION, isPrivate: id => privateIds.has(id), answer: fn => fn === 'sync:threadsOf' ? previous : undefined });
  const thread = f.h.runner.makeThread({ text: '', title: 'Previous shared thread' }).st.rec;
  previous = [{ threadId: thread.id }];
  f.sync.start();
  await tick();
  await f.sync.flushNow();
  await assert.rejects(f.sync.removeForBotPrivacy([thread.id]), /Persist the private/);
  privateIds.add(thread.id);
  await assert.rejects(f.sync.removeForBotPrivacy([thread.id]), /has not withdrawn/);
  previous = [];
  await f.sync.removeForBotPrivacy([thread.id]);
  const removals = f.calls.filter(call => call.fn === 'sync:removeThreads');
  assert.ok(removals.some(call => call.args.runnerId === 'r1' && (call.args.threadIds as string[]).includes(thread.id)));
  const index = f.calls.find(call => call.fn === 'sync:setThreadIndex' && (call.args.removed as string[] | undefined)?.includes(thread.id));
  assert.ok(index);
});

test('the compatible owner mirror carries public Bot links and removes them for older backends and Private Bots', () => {
  const { h } = setupBotSync();
  const ordinary = h.runner.create({ text: 'Ordinary thread', cwd: h.cfg.defaults.cwd, accountId: 'claude-3' }).thread;
  const now = h.clock.now();
  const link = { botId: 'bot-identity', conversationId: 'chat-identity', taskId: 'task-identity' };
  const linked = { ...ordinary, botLink: link };
  assert.equal(toThreadDoc(ordinary, 'runner', now).botLink, undefined);
  assert.deepEqual(forBackend(toThreadDoc(linked, 'runner', now), backendCapabilitiesOf(currentBackendHeartbeat()), now).botLink, link);
  assert.equal(forBackend(toThreadDoc(linked, 'runner', now), 123, now).botLink, undefined);
  assert.equal(forBackend(toThreadDoc(linked, 'runner', now), 126, now).botLink, undefined, 'a numeric-only backend proves no Bot links');
  assert.deepEqual(forBackend(toThreadDoc(linked, 'runner', now), backendCapabilitiesOf({ apiVersion: 134, upstreamApiVersion: 134, forkCapabilities: [ForkCapability.botWorkspaceProjection] }), now).botLink, link, 'the explicit capability carries the public link');
  assert.equal(toThreadDoc({ ...linked, privateBotId: link.botId }, 'runner', now).botLink, undefined);
});

test('an archived public Bot row written before the capability is sent again with its link', async () => {
  let heartbeat: Record<string, unknown> = { apiVersion: BACKEND_API_VERSION, upstreamApiVersion: BACKEND_API_VERSION, forkCapabilities: [] };
  const { h, sync, docs } = setupBotSync({ answer: fn => fn === 'sync:heartbeat' ? heartbeat : null });
  const linked = h.runner.create({ text: 'linked', cwd: h.cfg.defaults.cwd, accountId: 'claude-3' }).thread;
  const plain = h.runner.create({ text: 'plain', cwd: h.cfg.defaults.cwd, accountId: 'claude-3' }).thread;
  const link = { botId: 'editor', conversationId: 'own-chat' };
  (h.runner as never as { threads: Map<string, { rec: ThreadSummary }> }).threads.get(linked.id)!.rec.botLink = link;
  h.runner.update({ threadId: linked.id, archived: true });
  h.runner.update({ threadId: plain.id, archived: true });
  sync.start();
  try {
    await sync.flushNow();
    h.clock.advance(HEARTBEAT_MS);
    await tick();
    await sync.flushNow();
    const linkedBefore = docs().filter((row) => row.threadId === linked.id).length;
    const plainBefore = docs().filter((row) => row.threadId === plain.id).length;
    assert.ok(linkedBefore > 0);
    heartbeat = currentBackendHeartbeat();
    h.clock.advance(HEARTBEAT_MS);
    await tick();
    await sync.flushNow();
    const rows = docs().filter((row) => row.threadId === linked.id);
    assert.ok(rows.length > linkedBefore, 'the explicit capability writes the public archived row again');
    assert.equal(rows.slice(0, -1).every((row) => row.botLink === undefined), true, 'pre-capability writes could not carry the additive link');
    assert.deepEqual(rows.at(-1)!.botLink, link, 'the explicit capability sends the public archived link again');
    assert.equal(docs().filter((row) => row.threadId === plain.id).length, plainBefore, 'ordinary archived rows are not rewritten');
  } finally {
    await sync.stop();
  }
});

test('making a Bot private waits for an older projection and then excludes it until the local change ends', async () => {
  let open = true;
  let release: (() => void) | undefined;
  const firstWrite = new Promise<void>(resolve => { release = resolve; });
  const { h, sync, calls } = setupBotSync({
    answer: (method) => {
      if (method === 'sync:heartbeat') return currentBackendHeartbeat();
      if (method === 'sync:setBotWorkspace' && open) return firstWrite;
      return null;
    },
    extra: { botWorkspace: (_scrub, ignored) => ({
      workspaceId: 'workspace', ownerRunnerId: 'r1', epoch: 1,
      profiles: ignored?.has('editor') ? [] : [{ id: 'editor', name: 'Editor', role: '', instructions: '', revision: 1 }],
      notes: [], tasks: [], requests: [], groups: [],
    }) },
  });
  const projections = () => calls.filter(call => call.fn === 'sync:setBotWorkspace')
    .map(call => (call.args.workspace as { profiles: unknown[] }).profiles.length);
  sync.start();
  await tick();
  assert.deepEqual(projections(), [1]);
  let withdrawn = false;
  const pending = sync.withdrawBotProfile('editor').then(resume => { withdrawn = true; return resume; });
  await tick();
  assert.equal(withdrawn, false);
  assert.deepEqual(projections(), [1]);
  open = false;
  release?.();
  const resume = await pending;
  assert.deepEqual(projections(), [1, 0]);
  h.clock.advance(HEARTBEAT_MS);
  await tick();
  assert.deepEqual(projections(), [1, 0]);
  resume();
  await tick();
  assert.deepEqual(projections(), [1, 0, 1], 'a refused local change re-publishes the still public profile');
  sync.stop();
});

test('making a Bot private is a no-op when the backend cannot have a mirror', async () => {
  const workspace = () => ({ workspaceId: 'workspace', ownerRunnerId: 'r1', epoch: 1, profiles: [{ id: 'editor', name: 'Editor', role: '', instructions: '', revision: 1 }], notes: [], tasks: [], requests: [], groups: [] });
  for (const heartbeat of [
    { apiVersion: 120 },
    { apiVersion: 141 },
    { apiVersion: BACKEND_API_VERSION, upstreamApiVersion: BACKEND_API_VERSION, forkCapabilities: [] },
  ]) {
    const { sync, calls } = setupBotSync({
      answer: fn => fn === 'sync:heartbeat' ? heartbeat : null,
      extra: { botWorkspace: () => workspace() },
    });
    sync.start();
    try {
      await tick();
      const resume = await sync.withdrawBotProfile('editor');
      assert.equal(calls.some(call => call.fn === 'sync:setBotWorkspace'), false, JSON.stringify(heartbeat));
      resume();
      await tick();
      assert.equal(calls.some(call => call.fn === 'sync:setBotWorkspace'), false, 'the no-op withdrawal does not publish a mirror later');
    } finally {
      await sync.stop();
    }
  }
});

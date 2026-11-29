import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { ProfilePanelServer } from '../../../src/bots/profile-panel.ts';
import { bindSchedulePanel, type SchedulePanelTarget } from '../../../src/bots/profile-panel/schedule-panel.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { RunnerClient } from '../../../src/client.ts';
import { FakeClock } from '../../../src/clock.ts';
import { nullLogger } from '../../../src/log.ts';
import { threadKey } from '../../../src/rpc-auth.ts';
import { CallerGate } from '../../../src/rpc-gate.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { Scheduler } from '../../../src/schedules.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';

const at = '2026-12-01T00:00:00.000Z';
type Lease = { id: string; url: string };

function post(lease: Lease, action = 'list', data: object = {}, headers?: Record<string, string>) {
  const { origin } = new URL(lease.url);
  return fetch(`${origin}/api/schedule-panel/${action}`, { method: 'POST', body: JSON.stringify(data),
    headers: { origin, 'content-type': 'application/json', 'x-threadbear-schedule': lease.id, ...headers } });
}

async function list(lease: Lease, target: SchedulePanelTarget, ids: string[]) {
  const res = await post(lease);
  assert.equal(res.status, 200);
  const view = await res.json() as { target: SchedulePanelTarget; schedules: { id: string }[] };
  assert.deepEqual(view.target, target);
  assert.deepEqual(view.schedules.map(row => row.id), ids);
}

async function rpcFixture(t: TestContext, syncOn = false) {
  const h = makeHarness(tmpDir());
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Editor' });
  const scope = (saved: ReturnType<typeof conversations.create>) => ({
    kind: 'conversation' as const, botId: bot.id, conversationId: saved.id, threadId: saved.threadId,
  });
  const older = scope(conversations.create(bot.id, 'older'));
  const newer = scope(conversations.create(bot.id, 'newer'));
  const runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'runner', enabled: () => true,
    guarded: () => true, owns: () => true });
  // The fixture has no supervisor; the runtime still resolves the actual saved targets.
  t.mock.method(runtime, 'botSchedulesAvailable', () => true);
  const scheduler = new Scheduler({ runner: h.runner, home: h.home, clock: new FakeClock(Date.parse('2026-10-01T00:00:00Z')),
    log: nullLogger, zone: () => 'UTC', syncOn,
    botSchedules: { targets: () => runtime.scheduledTargets(), protect: () => {}, exact: { available: () => true, protect: () => {} } } });
  scheduler.start();
  const token = 'isolated-schedule-owner-fixture';
  const rpc = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger,
    gate: new CallerGate({ runner: h.runner }), botProfilePanel: runtime.profilePanelControl(scheduler) });
  const clients: RunnerClient[] = [];
  t.after(async () => {
    for (const client of clients) client.close();
    await rpc.close();
    scheduler.stop();
    await h.runner.shutdown();
  });
  const { port } = await rpc.listen();
  const connect = async (threadId?: string) => {
    const client = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, threadId ? threadKey(token, threadId) : token, { threadId });
    clients.push(client);
    return client;
  };
  const desktop = async (threadId?: string) => {
    const client = await connect(threadId);
    await client.call('hello', { client: 'threadbear-desktop' });
    return client;
  };
  const open = (client: RunnerClient, scheduleTarget: SchedulePanelTarget = older) =>
    client.call<Lease>('bots.profilePanel.open', { scheduleTarget });
  return { scheduler, older, newer, connect, desktop, open, runtime };
}

const close = (client: RunnerClient, { id }: Lease) => client.call('bots.profilePanel.close', { id });

test('two authenticated desktops can read the same selection and then sibling targets independently', async t => {
  const f = await rpcFixture(t);
  const a = await f.desktop();
  const b = await f.desktop();
  const first = await f.scheduler.create({ at, text: 'One', botTarget: f.older });
  const second = await f.scheduler.create({ at, text: 'Two', botTarget: f.newer });
  const aLease = await f.open(a);
  const bLease = await f.open(b);
  assert.notEqual(aLease.id, bLease.id);
  await list(aLease, f.older, [first.id]);
  await list(bLease, f.older, [first.id]);
  const bSibling = await f.open(b, f.newer);
  assert.equal((await post(bLease)).status, 403);
  await list(aLease, f.older, [first.id]);
  await list(bSibling, f.newer, [second.id]);
  assert.equal((await post(aLease, 'delete', { scheduleId: second.id, expectedUpdatedAt: second.updatedAt })).status, 404);
  assert.equal(f.scheduler.find(second.id).text, 'Two');
});

test('only the issuing socket can close its schedule token; late closes and reconnects cannot close a replacement', async t => {
  const f = await rpcFixture(t);
  const a = await f.desktop();
  const b = await f.desktop();
  const first = await f.open(a);
  await close(b, first);
  await list(first, f.older, []);
  const replacement = await f.open(a, f.newer);
  await close(a, first);
  assert.equal((await post(first)).status, 403);
  await list(replacement, f.newer, []);
  const other = await f.open(b);
  a.close();
  await a.waitClosed();
  assert.equal((await post(replacement)).status, 403);
  await list(other, f.older, []);
  const reconnected = await f.desktop();
  const fresh = await f.open(reconnected, f.newer);
  await close(reconnected, replacement);
  await close(reconnected, other);
  await list(fresh, f.newer, []);
  await close(b, other);
  assert.equal((await post(other)).status, 403);
  await list(fresh, f.newer, []);
});

test('a second desktop edit invalidates the previously displayed deletion revision', async t => {
  const f = await rpcFixture(t);
  const a = await f.desktop();
  const b = await f.desktop();
  const row = await f.scheduler.create({ at, text: 'Original', botTarget: f.older });
  const first = await f.open(a);
  const second = await f.open(b);
  const edited = await post(second, 'update', { scheduleId: row.id, expectedUpdatedAt: row.updatedAt, title: 'Revised' });
  assert.equal(edited.status, 200);
  const { schedule } = await edited.json() as { schedule: { updatedAt: string } };
  assert.notEqual(schedule.updatedAt, row.updatedAt);
  assert.equal((await post(first, 'delete', { scheduleId: row.id })).status, 400);
  assert.equal((await post(first, 'delete', { scheduleId: row.id, expectedUpdatedAt: row.updatedAt })).status, 409);
  assert.equal(f.scheduler.find(row.id).title, 'Revised');
  assert.equal((await post(first, 'delete', { scheduleId: row.id, expectedUpdatedAt: schedule.updatedAt })).status, 200);
  await list(second, f.older, []);
});

test('a closed lease cannot apply its waiting edit or invalidate the other desktop’s lease', async t => {
  const f = await rpcFixture(t);
  const a = await f.desktop();
  const b = await f.desktop();
  const task = await f.scheduler.create({ at, text: 'Original', botTarget: f.older });
  const first = await f.open(a);
  const other = await f.open(b);
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const update = f.scheduler.update.bind(f.scheduler);
  t.mock.method(f.scheduler, 'update', async (input: Parameters<Scheduler['update']>[0], authorize?: () => void) => {
    entered.resolve();
    await resume.promise;
    return update(input, authorize);
  });
  const pending = post(first, 'update', { scheduleId: task.id, expectedUpdatedAt: task.updatedAt, title: 'Late' });
  try {
    assert.equal(await Promise.race([entered.promise.then(() => 'waiting'), pending.then(res => res.status)]), 'waiting');
    await close(a, first);
  } finally {
    resume.resolve();
  }
  assert.equal((await pending).status, 403);
  assert.notEqual(f.scheduler.find(task.id).title, 'Late');
  await list(other, f.older, [task.id]);
});

test('local GET serves only the schedule shell; reads still need the owner lease and exact local authority', async t => {
  const f = await rpcFixture(t);
  const unidentified = await f.connect();
  const thread = await f.desktop(f.older.threadId);
  const owner = await f.desktop();
  await assert.rejects(f.open(unidentified), /local Threadbear/);
  await assert.rejects(f.open(thread), /owner/);
  const lease = await f.open(owner);
  const url = new URL(lease.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.hash, `#${lease.id}`);
  const page = await fetch(url);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  const html = await page.text();
  assert.match(html, /Scheduled Tasks/);
  assert.ok(!html.includes(lease.id));
  assert.equal((await fetch(new URL('/api/schedule-panel/list', url), { headers: { origin: url.origin, 'x-threadbear-schedule': lease.id } })).status, 403);
  assert.equal((await post(lease, 'list', {}, { 'x-threadbear-schedule': '' })).status, 403);
  assert.equal((await post(lease, 'list', {}, { origin: 'http://localhost' })).status, 403);
  await list(lease, f.older, []);
  await assert.rejects(close(thread, lease), /owner/);
  await list(lease, f.older, []);
  await owner.call('hello', { client: 'threadbear-mac' });
  await owner.call('hello', { client: 'threadbear-desktop' });
  assert.equal((await post(lease)).status, 403);
  await list(await f.open(owner), f.older, []);
});

test('sync-enabled Scheduler still does not grant a local write-capable panel', async t => {
  const f = await rpcFixture(t, true);
  assert.equal(f.runtime.status().schedulePanel, false);
  await assert.rejects(f.open(await f.desktop()), /Reopen/);
});

function panelFixture(t: TestContext) {
  let now = 0;
  const panel = new ProfilePanelServer({ read: () => undefined, countMemory: () => 0, update: () => assert.fail('no profile edits'), now: () => now });
  t.after(() => panel.dispose());
  const target = { kind: 'group', groupId: randomUUID() } as const;
  const noWrite = () => assert.fail('no schedule edits');
  const bound = bindSchedulePanel({ botScheduleList: () => [], create: noWrite, update: noWrite, delete: noWrite, runNow: noWrite }, target, () => 'Group');
  const open = (owner: symbol) => panel.openSchedule(bound, () => true, owner);
  return { panel, open, target, elapse: (ms: number) => { now += ms; } };
}

test('a superseded open waiting for the shared listener cannot publish a lease', async t => {
  const f = panelFixture(t);
  const owner = Symbol();
  const old = assert.rejects(f.open(owner), /unavailable|Reopen/);
  const current = f.open(owner);
  const other = f.open(Symbol());
  await old;
  await list(await current, f.target, []);
  await list(await other, f.target, []);
});

test('expiry retires just the expired owner selection; a legacy close does not close other owners', async t => {
  const f = panelFixture(t);
  const a = await f.open(Symbol());
  f.elapse(60_000);
  const b = await f.open(Symbol());
  f.elapse(9 * 60_000);
  assert.equal((await post(a)).status, 403);
  await list(b, f.target, []);
  f.panel.close(b.id);
  await list(b, f.target, []);
});

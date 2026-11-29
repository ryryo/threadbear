import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { join } from 'node:path';
import { openProfilePanelInput, ProfilePanelServer } from '../../../src/bots/profile-panel.ts';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { FakeClock } from '../../../src/clock.ts';
import { RunnerClient } from '../../../src/client.ts';
import { nullLogger } from '../../../src/log.ts';
import { threadKey } from '../../../src/rpc-auth.ts';
import { CallerGate } from '../../../src/rpc-gate.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { Scheduler } from '../../../src/schedules.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';
import { bindSchedulePanel, type SchedulePanelTarget } from '../../../src/bots/profile-panel/schedule-panel.ts';
import { normalizeBotTiming } from '../../../src/bots/ported/schedule-timing.js';
import type { Schedule } from '../../../src/protocol.ts';

const chat = { kind: 'conversation', botId: randomUUID(), conversationId: randomUUID(), threadId: randomUUID() } as const;
const sibling = { ...chat, conversationId: randomUUID(), threadId: randomUUID() };
const group = { kind: 'group', groupId: randomUUID() } as const;
const otherGroup = { ...group, groupId: randomUUID() };
const fresh = { kind: 'newConversation', botId: chat.botId } as const;
const timing = { kind: 'weekly', time: '12:34:56', weekdays: [1, 7], timeZone: 'Asia/Tokyo' };
const updatedAt = '2026-10-01T01:00:00.000Z';
function fixture(t: TestContext) {
  let now = 0;
  let connected = true;
  let allowed = true;
  const server = new ProfilePanelServer({ read: () => undefined, countMemory: () => 0,
    update: () => { throw new Error('not a profile'); }, now: () => now });
  t.after(() => server.dispose());
  const rows: Schedule[] = [chat, sibling, group, otherGroup, fresh, undefined].map((botTarget) => ({
    id: randomUUID(), botTarget, title: 'A task', text: 'check the draft', paused: false,
    createdAt: updatedAt, updatedAt, runs: 0, whenText: 'some time',
  }));
  const create = t.mock.fn(async ({ botTarget, botTiming, ...input }: Parameters<Parameters<typeof bindSchedulePanel>[0]['create']>[0]): Promise<Schedule> => ({
    ...rows[0], ...input, botTarget, botTiming: botTiming === undefined ? undefined : normalizeBotTiming(botTiming),
  }));
  let beforeUpdate: (() => Promise<void>) | undefined;
  let applied = 0;
  const update = t.mock.fn(async (_input: Parameters<Parameters<typeof bindSchedulePanel>[0]['update']>[0], authorize?: () => void) => {
    if (beforeUpdate) await beforeUpdate();
    authorize?.();
    applied++;
    return rows[0];
  });
  const remove = t.mock.fn(async () => ({}));
  const run = t.mock.fn(async (..._request: Parameters<Scheduler['runNow']>) =>
    ({ schedule: rows[0], threadId: 'not a panel field' }));
  const open = async (target: SchedulePanelTarget) => {
    const lease = await server.openSchedule(bindSchedulePanel({ botScheduleList: () => rows, create, update, delete: remove, runNow: run },
      target, () => allowed ? 'Selected only' : undefined), () => connected);
    const origin = new URL(lease.url).origin;
    const request = (action: string, body: object = {}, options: { origin?: string; id?: string } = {}) => fetch(`${origin}/api/schedule-panel/${action}`, {
      method: 'POST', headers: { origin: options.origin ?? origin, 'content-type': 'application/json', 'x-threadbear-schedule': options.id ?? lease.id }, body: JSON.stringify(body),
    });
    return { ...lease, origin, request };
  };
  return { open, rows, server, create, update, remove, run, move: () => { allowed = false; }, disconnect: () => { connected = false; }, expire: () => { now = 60 * 60_000; },
    holdUpdate: (wait: () => Promise<void>) => { beforeUpdate = wait; }, applied: () => applied };
}

test('isolates the selected older Bot conversation from siblings, new conversations, Groups and ordinary tasks', async t => {
  const f = fixture(t);
  const p = await f.open(chat);
  const response = await p.request('list');
  assert.equal(response.status, 200);
  const list = await response.json() as { schedules: Schedule[] };
  assert.deepEqual(list.schedules.map(row => row.id), [f.rows[0].id]);
  const { id: scheduleId } = f.rows[0];
  for (const row of f.rows.slice(1)) {
    assert.equal((await p.request('update', { scheduleId: row.id, expectedUpdatedAt: updatedAt, paused: true })).status, 404);
    assert.equal((await p.request('run', { scheduleId: row.id })).status, 404);
    assert.equal((await p.request('delete', { scheduleId: row.id, expectedUpdatedAt: row.updatedAt })).status, 404);
  }
  assert.equal(f.update.mock.callCount() + f.run.mock.callCount() + f.remove.mock.callCount(), 0);
  assert.equal((await p.request('create', { title: 'One', text: 'Prompt', botTarget: sibling, botTiming: timing })).status, 400);
  assert.equal((await p.request('create', { title: 'One', text: 'Prompt', runnerId: 'another-runner', botTiming: timing })).status, 400);
  assert.equal((await p.request('create', { title: 'One', text: 'Prompt', botTiming: timing })).status, 200);
  assert.equal((await p.request('update', { scheduleId, expectedUpdatedAt: updatedAt, paused: true })).status, 200);
  assert.equal((await p.request('run', { scheduleId })).status, 200);
  assert.equal((await p.request('delete', { scheduleId, expectedUpdatedAt: updatedAt })).status, 200);
  assert.deepEqual(f.create.mock.calls[0].arguments[0], { title: 'One', text: 'Prompt', botTiming: timing, botTarget: chat });
  assert.deepEqual(f.update.mock.calls[0].arguments[0], { scheduleId, paused: true, botEdit: { expectedUpdatedAt: updatedAt } });
  assert.equal(f.run.mock.callCount(), 1);
  assert.equal(f.remove.mock.callCount(), 1);
});

test('Run now binds the operation and displayed revision to the existing panel target', async t => {
  const f = fixture(t);
  const p = await f.open(chat);
  const input = { scheduleId: f.rows[0].id, operationId: randomUUID(), expectedUpdatedAt: updatedAt };
  assert.equal((await p.request('run', { ...input, scheduleId: f.rows[1].id })).status, 404);
  assert.equal((await p.request('run', { ...input, target: sibling })).status, 400);
  assert.equal((await p.request('run', { scheduleId: input.scheduleId, operationId: input.operationId })).status, 400);
  const response = await p.request('run', input);
  assert.equal(response.status, 200);
  assert.equal(Object.hasOwn(await response.json() as object, 'threadId'), false);
  assert.equal((await p.request('run', input)).status, 200);
  assert.deepEqual(f.run.mock.calls.map(call => call.arguments), Array.from({ length: 2 }, () =>
    [input.scheduleId, 'full', true, { operationId: input.operationId, expectedUpdatedAt: updatedAt, target: chat }]));
});

test('Group only sees the exact Group; foreign, replaced, closed, moved and expired leases cannot act', async t => {
  const f = fixture(t);
  const first = await f.open(chat);
  const p = await f.open(group);
  assert.equal((await first.request('list')).status, 403);
  assert.equal((await p.request('list', {}, { origin: 'http://localhost' })).status, 403);
  assert.equal((await p.request('list', {}, { id: 'not-a-lease' })).status, 403);
  assert.equal((await p.request('bots.profile.get')).status, 404);
  const list = await (await p.request('list')).json() as { schedules: Schedule[] };
  assert.deepEqual(list.schedules.map(row => row.id), [f.rows[2].id]);
  assert.equal((await p.request('run', { scheduleId: f.rows[3].id })).status, 404);
  const created = await p.request('create', { title: 'Group task', text: 'Check the draft', botTiming: timing });
  assert.equal(created.status, 200);
  assert.deepEqual((await created.json() as { schedule: Schedule }).schedule.botTarget, group);
  f.server.close(p.id);
  assert.equal((await p.request('list')).status, 403);
  const next = await f.open(group);
  f.expire();
  assert.equal((await next.request('run', { scheduleId: f.rows[2].id })).status, 403);
  const moved = await f.open(group);
  f.move();
  assert.equal((await moved.request('list')).status, 403);
  await assert.rejects(f.open(group));
  assert.equal(f.run.mock.callCount(), 0);
});

test('disconnect invalidates the lease; missing and invalid requests never forward', async t => {
  const f = fixture(t);
  const p = await f.open(chat);
  assert.equal((await fetch(`${p.origin}/schedule-panel?lang=ja&theme=dark`)).status, 200);
  assert.equal((await p.request('delete', { scheduleId: f.rows[0].id, unexpected: true })).status, 400);
  f.disconnect();
  assert.equal((await p.request('delete', { scheduleId: f.rows[0].id })).status, 403);
  assert.equal(f.remove.mock.callCount(), 0);
});

test('closing a panel while its edit waits for the Scheduler prevents the queued edit', async t => {
  const f = fixture(t);
  const p = await f.open(chat);
  const entered = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  f.holdUpdate(() => { entered.resolve(); return ready.promise; });
  const pending = p.request('update', { scheduleId: f.rows[0].id, expectedUpdatedAt: updatedAt, paused: true });
  await entered.promise;
  f.server.close(p.id);
  ready.resolve();
  assert.equal((await pending).status, 403);
  assert.equal(f.applied(), 0);
});

test('local desktop RPC opens the saved older conversation and forwards exact timing to the real Scheduler', async t => {
  const h = makeHarness(tmpDir());
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Editor' });
  const older = conversations.create(bot.id, 'older-chat');
  const newer = conversations.create(bot.id, 'newer-chat');
  const scope = (saved: typeof older) => ({ kind: 'conversation' as const, botId: bot.id, conversationId: saved.id, threadId: saved.threadId });
  let moving = false;
  const runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'runner', enabled: () => true, guarded: () => true,
    owns: () => true, canChangePrivacy: () => true, threadUnavailableForAttachment: threadId => threadId === older.threadId && moving });
  // This isolated fixture has no supervisor; it exercises the same runtime and
  // Scheduler, with the format guard supplied by the fixture.
  t.mock.method(runtime, 'botSchedulesAvailable', () => true);
  const clock = new FakeClock(Date.parse(updatedAt));
  const scheduler = new Scheduler({ runner: h.runner, home: h.home, clock, log: nullLogger, zone: () => 'UTC',
    botSchedules: { targets: () => runtime.scheduledTargets(), protect: () => {}, exact: { available: () => true, protect: () => {} } } });
  scheduler.start();
  const token = 'isolated-schedule-panel-test';
  const rpc = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger,
    gate: new CallerGate({ runner: h.runner }), botProfilePanel: runtime.profilePanelControl(scheduler) });
  const { port } = await rpc.listen();
  const address = `ws://127.0.0.1:${port}/rpc`;
  const owner = await RunnerClient.connect(address, token);
  const thread = await RunnerClient.connect(address, threadKey(token, older.threadId), { threadId: older.threadId });
  t.after(async () => { thread.close(); owner.close(); await rpc.close(); scheduler.stop(); await h.runner.shutdown(); });
  const params = { scheduleTarget: scope(older) };
  assert.equal(openProfilePanelInput.safeParse({ scheduleTarget: fresh }).success, false);
  assert.equal(runtime.status().schedulePanel, true);
  await assert.rejects(owner.call('bots.profilePanel.open', params), /local Threadbear/);
  await thread.call('hello', { client: 'threadbear-desktop' });
  await assert.rejects(thread.call('bots.profilePanel.open', params), /owner/);
  await owner.call('hello', { client: 'threadbear-desktop' });
  await assert.rejects(owner.call('bots.profilePanel.open', { scheduleTarget: { ...scope(older), threadId: newer.threadId } }), /Reopen/);
  await scheduler.create({ at: '2026-11-01T00:00:00Z', text: 'newer only', botTarget: scope(newer) });
  const lease = await owner.call<{ id: string; url: string }>('bots.profilePanel.open', params);
  const origin = new URL(lease.url).origin;
  const request = (action: string, data: object = {}) => fetch(`${origin}/api/schedule-panel/${action}`, { method: 'POST',
    headers: { origin, 'content-type': 'application/json', 'x-threadbear-schedule': lease.id }, body: JSON.stringify(data) });
  assert.deepEqual((await (await request('list')).json() as { schedules: Schedule[] }).schedules, []);
  const result = await request('create', { title: 'Keep seconds', text: 'check the draft', botTiming: timing });
  assert.equal(result.status, 200);
  const { schedule } = await result.json() as { schedule: Schedule };
  assert.deepEqual(schedule.botTarget, scope(older));
  assert.deepEqual(scheduler.find(schedule.id).botTiming, normalizeBotTiming(timing));
  assert.equal(scheduler.find(schedule.id).cron, undefined);
  moving = true;
  assert.equal((await request('update', { scheduleId: schedule.id, expectedUpdatedAt: schedule.updatedAt, paused: true })).status, 403);
  moving = false;
  assert.equal((await request('list')).status, 403);
  assert.equal(scheduler.find(schedule.id).paused, false);
});

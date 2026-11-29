// DS-Bot schedules.test.js owner/target, pause CAS and one-off cases,
// using the native Scheduler and Bot conversation records.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { botConversationSchedules } from '../../../src/bots/schedule-rpc.ts';
import { BotScheduleTargets } from '../../../src/bots/schedule-target.ts';
import { scheduleRouter } from '../../../src/handover.ts';
import { nullLogger } from '../../../src/log.ts';
import { Scheduler, type ScheduleBackend, type StoredSchedule } from '../../../src/schedules.ts';
import { makeHarness, tick } from '../../helpers/fakes.ts';

function setup(moving?: () => boolean) {
  let conversations: BotConversations;
  let groups: BotGroups;
  const h = makeHarness(undefined, {}, {
    botContext: rec => {
      if (rec.botLink?.groupId) { groups.threads.check(rec); return ''; }
      return conversations.context(rec);
    },
    botGroupQueue: (threadId, ref) => groups.queue(threadId, ref),
  });
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const chief = repo.create({ name: 'Editor' });
  const writer = repo.create({ name: 'Writer' });
  groups = new BotGroups({ runner: h.runner, owns: () => true, store: new GroupStore(root, repo, () => {}) });
  const targets = new BotScheduleTargets({ runner: h.runner, repo, conversations, groups: () => groups });
  const scheduler = new Scheduler({
    runner: h.runner, home: h.home, clock: h.clock, log: nullLogger, zone: () => 'UTC',
    botSchedules: { targets: () => targets, protect: () => {}, moving, exact: { available: () => true, protect: () => {} } },
  });
  scheduler.start();
  const future = new Date(h.clock.now() + 60_000).toISOString();
  return { h, chief, writer, repo, conversations, groups, targets, scheduler, future };
}

test('a workspace fence holds due Bot reservations until placement has reopened the workspace', async () => {
  let moving = false;
  const { h, chief, repo, scheduler, future } = setup(() => moving);
  const sc = await scheduler.create({ text: 'レビューをお願い', at: future, botTarget: { kind: 'newConversation', botId: chief.id } });
  assert.throws(() => scheduler.workspaceScheduleRevisions(), /all Bot reservations to sync/);
  moving = true;
  await assert.rejects(scheduler.runNow(sc.id, 'full', true), /workspace is moving/);
  h.clock.advance(120_000);
  await tick();
  assert.equal(scheduler.find(sc.id).lastRun, undefined);
  assert.equal(repo.conversations(chief.id).length, 0);
  moving = false;
  h.clock.advance(120_000);
  await tick();
  assert.equal(scheduler.find(sc.id).runs, 1);
  assert.equal(repo.conversations(chief.id).length, 1);
  h.clock.advance(120_000);
  await tick();
  assert.equal(scheduler.find(sc.id).runs, 1);
});

test('the schedule binds an authorized conversation and reuses the native fire receipt', async () => {
  const { h, chief, writer, repo, conversations, targets, future } = setup();
  const a = conversations.create(chief.id, 'a');
  const b = conversations.create(chief.id, 'b');
  const target = { kind: 'conversation' as const, botId: chief.id, conversationId: a.id, threadId: a.threadId };
  assert.throws(() => targets.verify({ ...target, botId: writer.id }), /does not belong/);
  const schedule = { id: '49bfa2f7-a7ba-40d9-af5b-b5f41a8e1994', botCeiling: 'full' as const };
  const when = Date.parse(future);
  const first = targets.deliver(target, schedule, 'same', '見出しを見直す', when);
  repo.update(chief.id, chief.revision, { role: 'Lead Editor' });
  const retry = targets.deliver(target, schedule, 'same', '見出しを見直す', when);
  assert.deepEqual(first, retry);
  assert.equal(first.threadId, a.threadId);
  assert.equal(h.store.load(b.threadId)?.queue.length, 0);
  await tick();
  assert.equal(h.adapter.sessions.length, 1);
});

test('the same fire uses one new conversation, preserving its model revision and cap', async () => {
  const { h, chief, repo, targets } = setup();
  const target = { kind: 'newConversation' as const, botId: chief.id };
  const schedule = { id: '49bfa2f7-a7ba-40d9-af5b-b5f41a8e1994', botCeiling: 'ask' as const };
  const a = targets.deliver(target, schedule, 'run-one', '下書き', h.clock.now());
  const b = targets.deliver(target, schedule, 'run-one', '下書き', h.clock.now());
  assert.deepEqual(a, b);
  assert.equal(a.settingsRevision, chief.revision);
  assert.equal(h.runner.get(a.threadId!).permissionMode, 'ask');
  await tick();
  repo.archive(chief.id, chief.revision, h.runner.isoNow());
  assert.throws(() => targets.deliver(target, schedule, 'run-two', '次の下書き', h.clock.now()), /unavailable/);
  assert.equal(repo.conversations(chief.id).length, 1);
});

test('a scheduled Bot input is not accepted when saving the busy conversation’s queue fails', async t => {
  const { h, chief, conversations, targets } = setup();
  const chat = conversations.create(chief.id, 'failed-queue');
  const target = { kind: 'conversation' as const, botId: chief.id, conversationId: chat.id, threadId: chat.threadId };
  const schedule = { id: '49bfa2f7-a7ba-40d9-af5b-b5f41a8e1994', botCeiling: 'full' as const };
  h.runner.send(chat.threadId, 'Continue the current job.');
  await tick();
  const save = h.store.save.bind(h.store);
  const fault = t.mock.method(h.store, 'save', (record: Parameters<typeof save>[0]) => {
    if (record.queue.some(input => input.scheduleId === schedule.id)) throw new Error('disk full');
    return save(record);
  });
  const since = h.clock.now();
  assert.throws(() => targets.deliver(target, schedule, 'repeatable', 'The scheduled input', since), /disk full/);
  assert.ok(!h.runner.threads.get(chat.threadId)?.rec.queue.some(input => input.scheduleId === schedule.id));
  fault.mock.restore();
  const accepted = targets.deliver(target, schedule, 'repeatable', 'The scheduled input', since);
  const queue = h.store.load(chat.threadId)?.queue.filter(input => input.scheduleId === schedule.id);
  assert.deepEqual(queue?.map(input => input.turnId), [accepted.turnId]);
  assert.deepEqual(targets.deliver(target, schedule, 'repeatable', 'The scheduled input', since), accepted);
});

test('a durable Bot reservation keeps its acknowledged input across Runner recovery', async () => {
  const { h, chief, conversations, targets } = setup();
  const chat = conversations.create(chief.id, 'restart-after-acceptance');
  const target = { kind: 'conversation' as const, botId: chief.id, conversationId: chat.id, threadId: chat.threadId };
  const schedule = { id: '49bfa2f7-a7ba-40d9-af5b-b5f41a8e1994', botCeiling: 'full' as const };
  h.runner.send(chat.threadId, 'Continue the current job.');
  await tick();
  const accepted = targets.deliver(target, schedule, 'repeatable', 'The scheduled input', 0);
  await h.runner.shutdown();
  const resumed = h.restart();
  const inputs = resumed.store.load(chat.threadId)?.queue.filter(input => input.scheduleId === schedule.id);
  assert.deepEqual(inputs?.map(input => [input.turnId, input.text]), [[accepted.turnId, 'The scheduled input']]);
  assert.deepEqual(resumed.runner.findScheduledSend(chat.threadId, schedule.id, 'repeatable', 0), {
    turnId: accepted.turnId, scheduledRevision: chief.revision,
  });
  assert.equal(resumed.events(chat.threadId).some(row => row.type === 'system.note' && row.text.includes('The scheduled input')), false);
});

for (const synced of [false, true]) test(`a recovered Bot reservation waits for the ${synced ? 'live backend' : 'local file'} to verify its target before sending`, async () => {
  const { h, chief, repo, conversations, scheduler, future } = setup();
  const chat = conversations.create(chief.id, 'restart-deferred-dispatch');
  const botTarget = { kind: 'conversation' as const, botId: chief.id, conversationId: chat.id, threadId: chat.threadId };
  const reservation = await scheduler.create({ text: '実行する覚書', at: future, botTarget });
  const current = h.runner.threads.get(chat.threadId)!;
  current.rt.editing = true;
  await scheduler.runNow(reservation.id, 'full', true);
  const accepted = h.store.load(chat.threadId)?.queue[0];
  assert.ok(accepted);
  scheduler.stop();
  await h.runner.shutdown();
  const resumed = h.restart();
  const targets = new BotScheduleTargets({ runner: resumed.runner, repo, conversations: new BotConversations(resumed.runner, repo, join(h.home, 'bots')),
    groups: () => assert.fail('unexpected Group') });
  const restored = new Scheduler({ runner: resumed.runner, home: h.home, clock: h.clock, log: nullLogger, zone: () => 'UTC',
    botSchedules: { targets: () => targets, protect: () => {} }, syncOn: synced });
  resumed.runner.canResumeBotSchedule = (id, thread) => restored.canResumeBotSchedule(id, thread);
  resumed.runner.resumeSavedBotSchedules();
  await tick();
  assert.equal(resumed.adapter.sessions.length, 0);
  assert.equal(resumed.store.load(chat.threadId)?.queue[0]?.turnId, accepted.turnId);
  restored.start();
  if (synced) {
    let rows: StoredSchedule[] = [];
    let snapshot: ((rows: StoredSchedule[]) => void) | undefined;
    const backend: ScheduleBackend = {
      supportsBotTargets: true, adopt: async next => { rows = next; },
      subscribe: next => { snapshot = next; return () => {}; },
      save: async () => {}, remove: async () => {}, claim: async () => false,
      release: async () => {}, ran: async () => {}, requestRun: async () => false, runners: async () => [],
    };
    await restored.attach(backend);
    await tick();
    assert.equal(resumed.adapter.sessions.length, 0);
    assert.ok(snapshot);
    snapshot(rows);
  }
  await tick();
  assert.equal(resumed.adapter.sessions.length, 1);
  const delivered = resumed.events(chat.threadId).filter(row => row.type === 'user.message' && row.turnId === accepted.turnId);
  assert.equal(delivered.length, 1);
  assert.equal(restored.canResumeBotSchedule(reservation.id, resumed.runner.create({ cwd: h.home, text: 'Unrelated conversation' }).thread.id), false);
  restored.stop();
  await resumed.runner.shutdown();
});

test('a Group pause withdraws only that schedule’s pending post, using the saved revision', async () => {
  const { h, chief, repo, groups, scheduler, future } = setup();
  const group = groups.create({ title: 'Editorial', teamId: repo.workspaceId(), adminId: chief.id, memberIds: [chief.id] });
  await groups.stop(group.id);
  const input = { text: '次の記事を準備', title: 'Draft', cron: '* * * * *', botTarget: { kind: 'group' as const, groupId: group.id } };
  const first = await scheduler.create(input);
  const second = await scheduler.create(input);
  await scheduler.runNow(first.id, 'full', true);
  await scheduler.runNow(second.id, 'full', true);
  assert.equal(groups.read(group.id).queued, 2);
  const revision = scheduler.find(first.id).updatedAt;
  await scheduler.update({ scheduleId: first.id, paused: true, botEdit: { expectedUpdatedAt: revision } });
  assert.equal(groups.read(group.id).queued, 1);
  await assert.rejects(scheduler.update({ scheduleId: first.id, paused: false, botEdit: { expectedUpdatedAt: revision } }), /changed/);
  await scheduler.delete(second.id, true);
  assert.equal(groups.read(group.id).queued, 0);
  const last = await scheduler.create({ ...input, cron: undefined, at: future, paused: true });
  assert.equal(last.paused, true);
  h.clock.advance(120_000);
  await assert.rejects(scheduler.update({ scheduleId: last.id, paused: false, botEdit: { expectedUpdatedAt: last.updatedAt } }), /future/);
  await assert.rejects(scheduler.runNow(first.id), /Bot schedule/);
});

test('pausing a Bot conversation schedule withdraws its old input but resuming delivers the next fire', async () => {
  const { h, chief, conversations, scheduler } = setup();
  const chat = conversations.create(chief.id, 'pause-and-resume');
  const target = { kind: 'conversation' as const, botId: chief.id, conversationId: chat.id, threadId: chat.threadId };
  const row = await scheduler.create({ text: 'Tell me what changed.', cron: '* * * * *', botTarget: target });
  h.runner.send(chat.threadId, 'I am working on the initial draft.');
  await tick();
  const active = h.adapter.last;
  active.init();
  const first = await scheduler.runNow(row.id, 'full', true);
  assert.ok(h.store.load(chat.threadId)?.queue.some(input => input.turnId === first.turnId));
  const paused = await scheduler.update({ scheduleId: row.id, paused: true, botEdit: { expectedUpdatedAt: first.schedule.updatedAt } });
  assert.equal(h.runner.threads.get(chat.threadId)?.rec.queue.some(input => input.turnId === first.turnId), false);
  await tick();
  await scheduler.update({ scheduleId: row.id, paused: false, botEdit: { expectedUpdatedAt: paused.updatedAt } });
  active.result('completed');
  await tick();
  h.clock.advance(61_000);
  await tick();
  const inputs = h.events(chat.threadId).filter(event => event.type === 'user.message' && event.origin === 'schedule');
  assert.equal(inputs.length, 1);
  assert.notEqual(inputs[0].turnId, first.turnId);
  assert.match(inputs[0].text, /\n\nTell me what changed\.$/);
});

test('Group pause retries a failed member withdrawal and the resumed slot can reach that member', async t => {
  const { h, chief, repo, groups, scheduler } = setup();
  const group = groups.create({ title: 'Editorial', teamId: repo.workspaceId(), adminId: chief.id, memberIds: [chief.id] });
  const row = await scheduler.create({ title: 'Draft', text: 'Review the next draft.', botTiming: { kind: 'every', everySeconds: 60 },
    botTarget: { kind: 'group', groupId: group.id } });
  const hold = t.mock.method(h.runner, 'kickQueue', () => false);
  await scheduler.runNow(row.id, 'full', true);
  const member = groups.store.get(group.id).threads[chief.id].threadId;
  const queue = () => h.runner.mustGet(member).rec.queue.filter(item => item.scheduleId === row.id);
  assert.equal(queue().length, 1);
  const previous = queue()[0].turnId;
  const drop = h.runner.dropScheduled.bind(h.runner);
  const refusal = t.mock.method(h.runner, 'dropScheduled', () => { throw new Error('disk full'); });
  const current = scheduler.find(row.id);
  await assert.rejects(scheduler.update({ scheduleId: row.id, paused: true, botEdit: { expectedUpdatedAt: current.updatedAt } }), /Could not withdraw/);
  assert.equal(queue()[0]?.turnId, previous);
  refusal.mock.restore();
  const retried: string[] = [];
  t.mock.method(h.runner, 'dropScheduled', (id: string, schedule: string, cause?: 'deleted' | 'paused') => {
    retried.push(cause ?? 'deleted');
    return drop(id, schedule, cause);
  });
  h.clock.advance(30_000);
  await tick();
  assert.deepEqual(retried, ['paused']);
  assert.equal(queue().length, 0, 'the stopped slot still had a queued input after the first disk failure');

  hold.mock.restore();
  const paused = scheduler.find(row.id);
  const resumed = await scheduler.update({ scheduleId: row.id, paused: false, botEdit: { expectedUpdatedAt: paused.updatedAt } });
  h.clock.advance(Date.parse(resumed.nextRunAt!) - h.clock.now());
  await tick();
  const inputs = h.events(member).filter(event => event.type === 'user.message' && event.origin === 'schedule');
  assert.equal(inputs.length, 1);
  assert.notEqual(inputs[0].turnId, previous);
});

test('the normal agent Schedule tools cannot list or look up a protected Bot schedule', async () => {
  const { chief, conversations, scheduler, future } = setup();
  const chat = conversations.create(chief.id, 'private-schedule-text');
  const regular = await scheduler.create({ title: 'Ordinary', text: 'Check a normal thread', threadId: chat.threadId, at: future });
  const bot = await scheduler.create({
    title: 'Bot note', text: 'Only my Bot schedule editor needs this', at: future,
    botTarget: { kind: 'conversation', botId: chief.id, conversationId: chat.id, threadId: chat.threadId },
  });
  const control = scheduleRouter(scheduler, () => undefined);
  assert.deepEqual((await control.list()).map(row => row.id), [regular.id]);
  assert.equal((await control.find(regular.id.slice(0, 12))).id, regular.id);
  await assert.rejects(async () => control.find(bot.id), /No schedule/);
  assert.equal(scheduler.botScheduleList()[0]?.id, bot.id);
});

test('a Bot sees and edits only schedules for its own chat when the same Bot has another conversation', async () => {
  const { chief, conversations, scheduler, future } = setup();
  const a = conversations.create(chief.id, 'source');
  const b = conversations.create(chief.id, 'other-chat');
  const target = { kind: 'conversation' as const, botId: chief.id, conversationId: a.id, threadId: a.threadId };
  const external = await scheduler.create({ text: 'Unrelated draft', at: future,
    botTarget: { ...target, conversationId: b.id, threadId: b.threadId },
  });
  const control = botConversationSchedules(scheduler, () => ({ target, ceiling: 'ask' }));
  await assert.rejects(control.create({ threadId: b.threadId, text: 'Different conversation', at: future }), /own conversation/);
  const own = await control.create({ threadId: a.threadId, text: 'My reminder', at: future, ceiling: 'full' });
  assert.equal(own.threadId, a.threadId);
  assert.equal(own.botCeiling, 'ask');
  assert.deepEqual((await control.list()).map(row => row.id), [own.id]);
  await assert.rejects(async () => control.find(external.id), /No schedule/);
  await assert.rejects(control.delete(external.id), /No schedule/);
  const paused = await control.update({ scheduleId: own.id, paused: true, botEdit: { expectedUpdatedAt: own.updatedAt } });
  assert.equal(paused.paused, true);
  await assert.rejects(control.update({ scheduleId: own.id, paused: false, botEdit: { expectedUpdatedAt: own.updatedAt } }), /changed/);
  assert.equal(scheduler.find(external.id).paused, false);
});

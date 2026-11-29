// Scheduler integration of the fixed DSH 22ddee37 vectors in schedule-timing-port.test.ts
// and the DS-Bot d104d9ca schedule create/pause tests (third_party/dsbot/LICENSE, NOTICE).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { botScheduleMethods } from '../../../src/bots/schedule-rpc.ts';
import { BotScheduleTargets } from '../../../src/bots/schedule-target.ts';
import { FakeClock } from '../../../src/clock.ts';
import { nullLogger } from '../../../src/log.ts';
import type { Schedule } from '../../../src/protocol.ts';
import { Scheduler } from '../../../src/schedules.ts';
import { makeHarness, tick } from '../../helpers/fakes.ts';

const interval = { kind: 'every', everySeconds: 300 };
const base = '2026-09-16T12:00:17.250Z';
const first = '2026-09-16T12:05:17.250Z';
const occurrence = '2026-09-16T12:15:17.250Z';
const next = '2026-09-16T12:20:17.250Z';
const text = '見出しと脚注を確認する。';

type Durable = Schedule & {
  pendingBotRun?: { runId: string; occurrenceAt: string; nextRunAt?: string };
  botWithdrawal?: 'paused' | 'deleted';
};
function setup(t: TestContext, initial: string = base) {
  let conversations: BotConversations;
  let h = makeHarness(undefined, {}, { botContext: rec => conversations.context(rec) });
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Editor' });
  const chat = conversations.create(bot.id, 'editor-chat');
  const other = conversations.create(bot.id, 'other-chat');
  const botTarget = { kind: 'conversation', botId: bot.id, conversationId: chat.id, threadId: chat.threadId };
  const newTargets = () => new BotScheduleTargets({ runner: h.runner, repo, conversations, groups: () => { throw new Error('No Groups in this fixture'); } });
  let targets = newTargets();
  const file = join(h.home, 'schedules.json');
  const load = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; schedules: Durable[] };
  let scheduler: Scheduler;
  let clock: FakeClock;
  let rpc: ReturnType<typeof botScheduleMethods>;
  let supported = true;
  const protect = t.mock.fn(() => {});
  const open = (at: string, syncOn = false) => {
    scheduler?.stop();
    clock = new FakeClock(Date.parse(at));
    const botSchedules = { targets: () => targets, protect: () => {}, exact: { available: () => supported, protect } };
    scheduler = new Scheduler({ runner: h.runner, home: h.home, clock, log: nullLogger, zone: () => 'UTC', botSchedules, syncOn });
    rpc = botScheduleMethods(scheduler, () => true, () => targets);
    scheduler.start();
  };
  const reopenRunner = async (at: string) => {
    scheduler.stop();
    await h.runner.shutdown();
    h = h.restart();
    conversations = new BotConversations(h.runner, repo, root);
    targets = newTargets();
    open(at);
  };
  t.after(async () => {
    scheduler.stop();
    await h.runner.shutdown();
  });
  open(initial);
  const write = async (method: 'create' | 'update', args: Record<string, unknown>) =>
    (await rpc[`bots.schedules.${method}`](args) as { schedule: Schedule }).schedule;
  return {
    chat, other, botTarget, file, load, open, reopenRunner, protect,
    get h() { return h; }, get targets() { return targets; },
    disable: () => { supported = false; },
    get scheduler() { return scheduler; }, get clock() { return clock; },
    create: (timing: Record<string, unknown> = { botTiming: interval }) => write('create', { title: '原稿の確認', text, botTarget, ...timing }),
    update: (row: Schedule, fields: Record<string, unknown>) => write('update', { scheduleId: row.id, expectedUpdatedAt: row.updatedAt, ...fields }),
    list: () => (rpc['bots.schedules.list']({}) as { schedules: Schedule[] }).schedules,
  };
}

test('saves the interval phase and selects the original missed UTC slot before delivery, reusing it after restart', async t => {
  const f = setup(t);
  const row = await f.create();
  assert.equal(row.nextRunAt, first);
  assert.ok(f.protect.mock.callCount() > 0);
  const edited = await f.update(row, { title: '編集後の確認', botTiming: interval });
  assert.equal(edited.nextRunAt, first);
  assert.deepEqual(f.load().schedules[0].botTarget, f.botTarget);
  const original = f.targets.deliver.bind(f.targets);
  const entries: { run: string; since: number; turnId?: string; input: string }[] = [];
  const attempted = t.mock.method(f.targets, 'deliver', (...args: Parameters<typeof original>) => {
    const journal = f.load().schedules[0];
    assert.deepEqual(journal.pendingBotRun && [journal.pendingBotRun.runId, journal.pendingBotRun.occurrenceAt, journal.pendingBotRun.nextRunAt], [args[2], occurrence, next]);
    const out = original(...args);
    entries.push({ run: args[2], input: args[3], since: args[4], turnId: out.turnId });
    if (entries.length === 1) f.scheduler.stop(); // Input admitted, Scheduler completion not saved.
    return out;
  });
  f.open('2026-09-16T12:17:34.000Z');
  await tick();
  assert.equal(entries.length, 1);
  assert.equal(f.load().schedules[0].runs, 0);
  // Resume after another timer slot would already be due. The saved choice wins.
  f.open('2026-09-16T12:22:00.000Z');
  await tick();
  attempted.mock.restore();
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[1], entries[0]);
  assert.equal(entries[0].since, 0, 'receipt lookup is not bounded by a wall clock that may have rolled back');
  assert.match(entries[0].input, /編集後の確認/u);
  assert.ok(entries[0].input.endsWith(text));
  const saved = f.load().schedules[0];
  assert.equal(saved.runs, 1);
  assert.deepEqual(saved.lastRun && [saved.lastRun.threadId, saved.lastRun.runId, saved.lastRun.occurrenceAt, saved.lastRun.at],
    [f.chat.threadId, entries[0].run, occurrence, '2026-09-16T12:22:00.000Z']);
  assert.equal(saved.nextRunAt, next);
  assert.equal(saved.pendingBotRun, undefined);
  const input = f.h.events(f.chat.threadId).filter(e => e.type === 'user.message' && e.origin === 'schedule');
  assert.deepEqual(input.map(e => [e.turnId, e.text]), [[entries[0].turnId, entries[0].input]]);
  assert.equal(f.h.events(f.other.threadId).filter(e => e.type === 'user.message').length, 0);
});

test('pause withdraws a durably queued input and restart/resume skips downtime without moving the phase', async t => {
  const f = setup(t);
  const row = await f.create();
  f.h.runner.send(f.chat.threadId, '作業を続ける。');
  await tick();
  f.h.adapter.last.init();
  f.clock.advance(300_000);
  await tick();
  const fired = f.scheduler.find(row.id);
  assert.equal(fired.runs, 1);
  const queue = () => f.h.runner.threads.get(f.chat.threadId)?.rec.queue.filter(entry => entry.scheduleId === row.id) ?? [];
  assert.equal(queue().length, 1);
  const withdrawn = queue()[0].turnId;
  await assert.rejects(f.update(row, { paused: true }), /changed/);
  const paused = await f.update(fired, { paused: true });
  assert.equal(paused.paused, true);
  assert.deepEqual(queue(), []);
  f.open('2026-09-16T12:17:34.000Z');
  assert.equal(f.scheduler.find(row.id).paused, true);
  const resumed = await f.update(f.scheduler.find(row.id), { paused: false });
  assert.equal(resumed.nextRunAt, next);
  assert.equal(resumed.runs, 1);
  f.clock.advance(Date.parse(next) - f.clock.now() - 1);
  await tick();
  assert.deepEqual(queue(), []);
  f.clock.advance(1);
  await tick();
  assert.equal(queue().length, 1);
  assert.notEqual(queue()[0].turnId, withdrawn);
  assert.ok(queue()[0].text.endsWith(text));
  assert.equal(f.scheduler.find(row.id).nextRunAt, '2026-09-16T12:25:17.250Z');
});

test('keeps weekly whole minutes and daily seconds distinct from legacy cron across DST and edits', async t => {
  const f = setup(t, '2026-03-08T05:00:00.000Z');
  const timeZone = 'America/New_York';
  const daily = await f.create({ botTiming: { kind: 'daily', time: '02:30:30', timeZone } });
  const weekly = await f.create({ botTiming: { kind: 'weekly', weekdays: [7], time: '02:30', timeZone } });
  const legacy = await f.create({ cron: '30 2 * * *', timezone: timeZone });
  const normal = await f.scheduler.create({ text: 'Ordinary reminder', cron: '30 2 * * *', timezone: timeZone, threadId: f.other.threadId });
  assert.deepEqual(f.load().schedules.map(({ nextRunAt }) => nextRunAt), [
    '2026-03-09T06:30:30.000Z', '2026-03-15T06:30:00.000Z', '2026-03-08T07:00:00.000Z', '2026-03-08T07:00:00.000Z',
  ]);
  assert.equal((await f.update(weekly, { text: '差し替え', botTiming: { kind: 'weekly', time: '02:30:00.000', timeZone: 'US/Eastern', weekdays: [7] } })).nextRunAt, weekly.nextRunAt);
  await f.update(legacy, { text: '昔の予定は残す' });
  f.open('2026-03-08T07:01:00.000Z');
  await tick();
  assert.equal(f.scheduler.find(daily.id).runs, 0);
  assert.equal(f.scheduler.find(weekly.id).runs, 0);
  assert.equal(f.scheduler.find(legacy.id).runs, 1);
  assert.equal(f.scheduler.find(normal.id).runs, 1);
  assert.deepEqual(f.list().map(row => row.id).sort(), [daily.id, weekly.id, legacy.id].sort());
});

test('unsupported sync, format and selector combinations do not save or fire a cron fallback', async t => {
  const f = setup(t);
  for (const args of [
    { botTiming: interval, cron: '* * * * *' }, { botTiming: interval, at: first },
    { botTiming: null }, { botTiming: { kind: 'daily', time: '24:01', timeZone: 'UTC' } },
  ]) await assert.rejects(f.create(args));
  assert.deepEqual(f.list(), []);
  f.open(base, true);
  await assert.rejects(f.create(), /sync/i);
  assert.deepEqual(f.list(), []);
  f.open(base);
  const row = await f.create();
  f.open(occurrence, true);
  await tick();
  await assert.rejects(f.update(row, { cron: '* * * * *' }), /sync/i);
  await assert.rejects(f.scheduler.runNow(row.id, 'full', true), /sync/i);
  assert.equal(f.load().schedules[0].runs, 0);
  assert.equal(f.load().schedules[0].nextRunAt, first);
  f.disable();
  f.open(occurrence);
  await tick();
  await assert.rejects(f.scheduler.runNow(row.id, 'full', true), /format/i);
  assert.equal(f.h.events(f.chat.threadId).filter(e => e.type === 'user.message').length, 0);
});

test('a failed commit never delivers; a failed completion reuses a durable busy-thread receipt', async t => {
  const f = setup(t);
  const row = await f.create();
  f.h.runner.send(f.chat.threadId, '編集中。');
  await tick();
  f.h.adapter.last.init();
  let denyScheduleWrite = true;
  const rename = fs.renameSync;
  const disk = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (denyScheduleWrite && args[1] === f.file) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
    rename(...args);
  });
  const deliver = f.targets.deliver.bind(f.targets);
  const sent = t.mock.method(f.targets, 'deliver', (...args: Parameters<typeof deliver>) => {
    const res = deliver(...args);
    denyScheduleWrite = true; // Leave the choice on disk but fail committing the result.
    return res;
  });
  await assert.rejects(f.update(row, { text: '保存できない改稿' }), /Could not save/);
  assert.deepEqual(f.list().map(({ text, nextRunAt }) => [text, nextRunAt]), [[text, first]]);
  f.open(occurrence);
  await tick();
  assert.equal(sent.mock.callCount(), 0);
  assert.equal(f.load().schedules[0].pendingBotRun, undefined);
  denyScheduleWrite = false;
  f.open(occurrence);
  await tick();
  assert.equal(sent.mock.callCount(), 1);
  const before = f.load().schedules[0];
  assert.equal(before.runs, 0);
  assert.equal(before.nextRunAt, first);
  assert.equal(before.pendingBotRun?.occurrenceAt, occurrence);
  const queued = () => f.h.store.load(f.chat.threadId)?.queue.filter(input => input.scheduleId === row.id) ?? [];
  assert.equal(queued().length, 1);
  const accepted = queued()[0];
  assert.ok(accepted.text.endsWith(text));
  // A rolled-back clock does not admit the run again before the chosen instant.
  sent.mock.restore();
  disk.mock.restore();
  f.open('2026-09-16T12:14:17.250Z');
  await tick();
  assert.deepEqual(f.load().schedules[0], before);
  f.clock.advance(60_000);
  await tick();
  assert.deepEqual(queued().map(q => [q.turnId, q.text]), [[accepted.turnId, accepted.text]]);
  assert.equal(f.load().schedules[0].lastRun?.runId, before.pendingBotRun?.runId);
  assert.equal(f.load().schedules[0].nextRunAt, next);
  assert.equal(f.load().schedules[0].runs, 1);
});

test('a successfully recorded exact fire retains its accepted input across a full Runner restart', async t => {
  const f = setup(t);
  const row = await f.create();
  f.h.runner.send(f.chat.threadId, '先の作業はまだ終わっていない。');
  await tick();
  f.h.adapter.last.init();
  f.clock.advance(300_000);
  await tick();
  const accepted = f.h.store.load(f.chat.threadId)?.queue.find(input => input.scheduleId === row.id);
  assert.ok(accepted && accepted.text.endsWith(text));
  const settled = f.load().schedules[0];
  assert.equal(settled.runs, 1);
  assert.equal(settled.pendingBotRun, undefined);
  assert.equal(settled.nextRunAt, '2026-09-16T12:10:17.250Z');
  await f.reopenRunner('2026-09-16T12:06:17.250Z');
  await tick();
  assert.deepEqual(f.load().schedules[0], settled);
  const log = f.h.store.log(f.chat.threadId);
  const delivered = log.read(1, log.lastSeq).flatMap(event => event.type === 'user.message' && event.origin === 'schedule' ? [[event.turnId, event.text]] : []);
  const queued = f.h.store.load(f.chat.threadId)?.queue.filter(input => input.scheduleId === row.id) ?? [];
  assert.deepEqual([...delivered, ...queued.map(input => [input.turnId, input.text])], [[accepted.turnId, accepted.text]]);
});

test('a timed rule edit re-anchors from acceptance; simultaneous manual calls take one run and leave the new UTC cursor alone', async t => {
  const f = setup(t);
  const row = await f.create();
  f.clock.advance(21_500);
  const changed = await f.update(row, { botTiming: { kind: 'every', everySeconds: 121 } });
  const shifted = '2026-09-16T12:02:39.750Z';
  assert.equal(changed.nextRunAt, shifted);
  assert.deepEqual(f.load().schedules[0].botTiming, { kind: 'every', everySeconds: 121 });
  await assert.rejects(f.update(row, { botTiming: interval }), /changed/);
  const sent = f.scheduler.runNow(row.id, 'full', true);
  await assert.rejects(f.scheduler.runNow(row.id, 'full', true), /settle/);
  const result = await sent;
  assert.equal(result.threadId, f.chat.threadId);
  assert.equal(result.schedule.nextRunAt, shifted);
  assert.equal(result.schedule.lastRun?.occurrenceAt, '2026-09-16T12:00:38.750Z');
  assert.match(result.schedule.lastRun?.runId ?? '', /^manual:/);
  assert.equal(f.load().schedules[0].runs, 1);
  assert.deepEqual(f.h.events(f.chat.threadId).filter(e => e.type === 'user.message').map(e => e.turnId), [result.turnId]);
});

test('restart resumes a failed withdrawal before allowing a paused reminder to send again', async t => {
  const f = setup(t);
  const row = await f.create();
  f.h.runner.send(f.chat.threadId, '作業中。');
  await tick();
  f.h.adapter.last.init();
  f.clock.advance(300_000);
  await tick();
  const queue = () => f.h.runner.threads.get(f.chat.threadId)?.rec.queue.filter(entry => entry.scheduleId === row.id) ?? [];
  assert.equal(queue().length, 1);
  const held = t.mock.method(f.targets, 'withdraw', () => { throw new Error('disk full'); });
  await assert.rejects(f.update(f.scheduler.find(row.id), { paused: true }), /Could not withdraw/);
  assert.equal(f.load().schedules[0].botWithdrawal, 'paused');
  assert.match(f.list()[0].botTimingUnavailable ?? '', /still being withdrawn/);
  await assert.rejects(f.update(f.scheduler.find(row.id), { paused: false }), /settle/);
  held.mock.restore();
  f.open(occurrence);
  await tick();
  assert.deepEqual(queue(), []);
  assert.equal(f.load().schedules[0].botWithdrawal, undefined);
  assert.equal(f.list()[0].paused, true);
  const resumed = await f.update(f.scheduler.find(row.id), { paused: false });
  assert.equal(resumed.nextRunAt, next);
});

test('an unsupported clock, unknown file version and corrupt stored selector fail closed', async t => {
  const f = setup(t, '+010000-01-01T00:00:00.000Z');
  await assert.rejects(f.create(), /clock/);
  assert.deepEqual(f.list(), []);
  f.open(base);
  const row = await f.create();
  f.scheduler.stop();
  const saved = f.load();
  fs.writeFileSync(f.file, JSON.stringify({ ...saved, version: 99 }));
  f.open(occurrence);
  await assert.rejects(f.scheduler.runNow(row.id, 'full', true), /format/);
  assert.equal(f.load().version, 99);
  assert.equal(f.load().schedules[0].runs, 0);
  f.scheduler.stop();
  fs.writeFileSync(f.file, JSON.stringify({ ...saved, schedules: [{ ...saved.schedules[0], cron: '* * * * *', botTiming: { kind: 'future-format' } }] }));
  f.open(occurrence);
  await assert.rejects(f.scheduler.runNow(row.id, 'full', true), /stored Bot timing/);
  assert.match(f.list()[0].botTimingUnavailable ?? '', /stored Bot timing/);
  assert.equal(f.load().schedules[0].nextRunAt, first);
  assert.equal(f.h.events(f.chat.threadId).filter(e => e.type === 'user.message').length, 0);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { botScheduleMethods } from '../../../src/bots/schedule-rpc.ts';
import { BotScheduleTargets } from '../../../src/bots/schedule-target.ts';
import { FakeClock } from '../../../src/clock.ts';
import { nullLogger } from '../../../src/log.ts';
import type { BotScheduleTarget, Schedule } from '../../../src/protocol.ts';
import { Scheduler } from '../../../src/schedules.ts';
import { makeHarness, tick } from '../../helpers/fakes.ts';

const base = Date.parse('2026-09-16T12:00:17.250Z');
const text = '合成 fixture: 見出しと脚注を確認する。';
const title = '合成 fixture: 元のタイトル';
const interval = { kind: 'every', everySeconds: 300 };
const day = 86_400_000;

function fixture(t: TestContext) {
  let conversations: BotConversations;
  let h = makeHarness(undefined, {}, { botContext: rec => conversations.context(rec) });
  const root = join(h.home, 'bots');
  let repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Synthetic Editor' });
  const asTarget = (chat: ReturnType<typeof conversations.create>) =>
    ({ kind: 'conversation', botId: bot.id, conversationId: chat.id, threadId: chat.threadId } as const);
  const target = asTarget(conversations.create(bot.id, 'test-chat'));
  const other = asTarget(conversations.create(bot.id, 'other-chat'));
  const file = join(h.home, 'schedules.json');
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')) as { version: number; schedules: (Schedule & {
    pendingBotRun?: { runId: string; kind: string };
    botRunHistory?: unknown[];
  })[] };
  let scheduler: Scheduler;
  let targets: BotScheduleTargets;
  let rpc: ReturnType<typeof botScheduleMethods>;
  let clock: FakeClock;
  let available = true;
  let moving = false;
  const open = (now: number = base) => {
    scheduler?.stop();
    clock = new FakeClock(now);
    targets = new BotScheduleTargets({ runner: h.runner, repo, conversations, groups: () => { throw new Error('no Groups'); } });
    scheduler = new Scheduler({ runner: h.runner, home: h.home, clock, log: nullLogger, zone: () => 'UTC', botSchedules: {
      targets: () => targets, protect: () => {}, moving: () => moving, exact: { available: () => available, protect: () => {} },
    } });
    h.runner.canResumeBotSchedule = (id, threadId) => scheduler.canResumeBotSchedule(id, threadId);
    rpc = botScheduleMethods(scheduler, () => true, () => targets);
    scheduler.start();
  };
  t.after(async () => {
    scheduler.stop();
    await h.runner.shutdown();
  });
  open();
  return {
    get scheduler() { return scheduler; }, get targets() { return targets; }, get clock() { return clock; },
    file, saved, target, other, open,
    setAvailable: (on: boolean) => { available = on; }, setMoving: (on: boolean) => { moving = on; },
    create: (timing: { at: string } | { botTiming: unknown } = { botTiming: interval }, botTarget: BotScheduleTarget = target) =>
      scheduler.create({ title, text, botTarget, ...timing }),
    change: (row: Schedule, patch: { title?: string; text?: string; paused?: boolean }) =>
      scheduler.update({ scheduleId: row.id, botEdit: { expectedUpdatedAt: row.updatedAt }, ...patch }),
    run: (row: Schedule, operationId: string = randomUUID(), selected: BotScheduleTarget = target) =>
      scheduler.runNow(row.id, 'full', true, { operationId, expectedUpdatedAt: row.updatedAt, target: selected }),
    rpcRun: async (row: Schedule, operationId: string) =>
      await rpc['bots.schedules.run']({ scheduleId: row.id, operationId, expectedUpdatedAt: row.updatedAt }) as Awaited<ReturnType<Scheduler['runNow']>>,
    async busy() {
      h.runner.send(target.threadId, 'Another synthetic turn is in progress.');
      await tick();
      h.adapter.last.init();
    },
    queued: (id: string) => h.store.load(target.threadId)?.queue.filter(input => input.scheduleId === id) ?? [],
    inputs(id: string) {
      const log = h.store.log(target.threadId);
      return [...log.read(1, log.lastSeq).flatMap(e => e.type === 'user.message' && e.origin === 'schedule' ? [[e.turnId, e.text]] : []),
        ...(h.store.load(target.threadId)?.queue.filter(input => input.scheduleId === id).map(input => [input.turnId, input.text]) ?? [])];
    },
    async restart(now: number = base) {
      scheduler.stop();
      await h.runner.shutdown();
      h = h.restart();
      repo = new BotRepository(root, 'runner');
      conversations = new BotConversations(h.runner, repo, root);
      open(now);
      await tick();
    },
  };
}

test('committed Run now survives a lost response and full Runner restart, without spending the next UTC slot', async t => {
  const f = fixture(t);
  const row = await f.create();
  const operationId = randomUUID();
  await f.busy();
  const original = f.targets.deliver.bind(f.targets);
  const sent = t.mock.method(f.targets, 'deliver', (...args: Parameters<typeof original>) => {
    assert.equal(f.saved().schedules[0].pendingBotRun?.runId, args[2]);
    assert.equal(f.saved().schedules[0].runs, 0);
    return original(...args);
  });
  // The owner kept the request tuple, but never received the transport reply.
  const accepted = await f.rpcRun(row, operationId);
  assert.equal(sent.mock.callCount(), 1);
  assert.equal(accepted.schedule.nextRunAt, row.nextRunAt);
  assert.equal(f.queued(row.id).length, 1);
  const input = f.queued(row.id)[0];
  const reference = accepted.receipt;
  assert.ok(reference && reference.kind === 'manual' && reference.outcome === 'sent');
  assert.deepEqual([reference.threadId, reference.turnId], [f.target.threadId, input.turnId]);
  await f.restart(base + 1_000);
  const noSend = t.mock.method(f.targets, 'deliver', () => { throw new Error('replay must not call the target'); });
  const replay = await f.rpcRun(row, operationId);
  assert.equal(noSend.mock.callCount(), 0);
  assert.deepEqual(replay.receipt, reference);
  assert.equal(replay.turnId, input.turnId);
  assert.equal(replay.schedule.runs, 1);
  assert.deepEqual(f.inputs(row.id), [[input.turnId, input.text]]);
  assert.equal(replay.schedule.nextRunAt, row.nextRunAt);
  assert.deepEqual(f.scheduler.botScheduleHistory(row.id, f.target), [reference]);
  noSend.mock.restore();
  f.clock.advance(Date.parse(row.nextRunAt!) - f.clock.now());
  await tick();
  const after = f.scheduler.find(row.id);
  assert.equal(after.runs, 2);
  assert.equal(f.scheduler.botScheduleHistory(row.id, f.target)[0].kind, 'due');
  assert.equal((await f.run(row, operationId)).turnId, input.turnId);
});

test('failed completion recovers the same pending choice and cannot be stolen by another click', async t => {
  const f = fixture(t);
  const row = await f.create();
  const operationId = randomUUID();
  await f.busy();
  let fail = true;
  const rename = fs.renameSync;
  const disk = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (fail && args[1] === f.file && f.queued(row.id).length) throw new Error('synthetic disk failure');
    rename(...args);
  });
  await assert.rejects(f.run(row, operationId), /Could not save/);
  const input = f.queued(row.id)[0];
  assert.ok(input);
  assert.equal(f.saved().schedules[0].runs, 0);
  await assert.rejects(f.run(row), /settle/);
  await assert.rejects(f.scheduler.runNow(row.id, 'full', true), /settle/);
  fail = false;
  disk.mock.restore();
  await f.restart();
  const result = await f.run(row, operationId);
  assert.equal(result.turnId, input.turnId);
  assert.equal(result.receipt?.runId, result.schedule.lastRun?.runId);
  assert.deepEqual(f.inputs(row.id), [[input.turnId, input.text]]);
  assert.equal(f.scheduler.find(row.id).runs, 1);
});

test('only the authentic committed operation replays after pause/edit; stale, moved and wrong-target requests cannot admit', async t => {
  const f = fixture(t);
  const row = await f.create();
  const another = await f.create(undefined, f.other);
  const operationId = randomUUID();
  await assert.rejects(f.run(row, operationId, f.other), /selection|target/i);
  f.setAvailable(false);
  await assert.rejects(f.run(row, operationId), /format/i);
  f.setAvailable(true);
  f.setMoving(true);
  await assert.rejects(f.run(row, operationId), /moving|settle/i);
  f.setMoving(false);
  const accepted = await f.run(row, operationId);
  await assert.rejects(f.run(another, operationId, f.other), /operation|changed/i);
  const paused = await f.change(accepted.schedule, { paused: true, title: 'Replaced title', text: 'Replaced body' });
  const replay = await f.run(row, operationId);
  assert.equal(replay.schedule.paused, true);
  assert.deepEqual(replay.receipt, accepted.receipt);
  await assert.rejects(f.run(paused, operationId), /operation|changed/i);
  await assert.rejects(f.run(paused), /Resume/);
  await assert.rejects(f.run(row), /changed/i);
  await assert.rejects(f.run(row, operationId, f.other), /selection|target/i);
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8').split(another.id)[0], new RegExp(`${title}|${text}`));
  const saved = f.saved();
  f.scheduler.stop();
  fs.writeFileSync(f.file, JSON.stringify({ ...saved, schedules: [{ ...saved.schedules[0], runnerId: 'moved-owner' }, saved.schedules[1]] }));
  f.open();
  await assert.rejects(f.run(row, operationId), /sync|owner/i);
  assert.equal(f.scheduler.find(row.id).runs, 1);
});

test('opted-in local one-off takes its due slot once; no-ID legacy Run now still has its old behavior', async t => {
  const f = fixture(t);
  const at = new Date(base + 3_000).toISOString();
  const row = await f.create({ at });
  const operationId = randomUUID();
  const accepted = await f.run(row, operationId);
  assert.ok(accepted.schedule.finishedAt);
  assert.equal(accepted.schedule.nextRunAt, undefined);
  f.clock.advance(3_000);
  await tick();
  assert.equal(f.scheduler.find(row.id).runs, 1);
  assert.equal((await f.run(row, operationId)).turnId, accepted.turnId);
  await assert.rejects(f.run(accepted.schedule), /timing|finished/i);
  await f.scheduler.delete(row.id, true);
  await assert.rejects(f.run(row, operationId), /No schedule/i);
  assert.ok(!fs.readFileSync(f.file, 'utf8').includes(operationId));
  const legacy = await f.create({ at: new Date(base + 10_000).toISOString() });
  assert.equal((await f.scheduler.runNow(legacy.id, 'full', true)).schedule.runs, 1);
  assert.equal((await f.scheduler.runNow(legacy.id, 'full', true)).schedule.runs, 2);
});

test('history keeps the newest 200 in acceptance order and a retry with an evicted base cannot send again', async t => {
  const f = fixture(t);
  const first = await f.create({ botTiming: { kind: 'every', everySeconds: 604_800 } });
  t.mock.method(f.targets, 'deliver', () => ({ threadId: f.target.threadId, turnId: randomUUID(), settingsRevision: 1 }));
  const operationId = randomUUID();
  let state = (await f.run(first, operationId)).schedule;
  const refs: string[] = [];
  for (let i = 0; i < 200; i++) {
    const result = await f.run(state);
    state = result.schedule;
    refs.unshift(result.turnId!);
  }
  assert.deepEqual(f.scheduler.botScheduleHistory(first.id, f.target).map(entry => entry.turnId), refs);
  assert.ok(Buffer.byteLength(JSON.stringify(f.saved().schedules[0].botRunHistory)) <= 80 * 1024);
  await assert.rejects(f.run(first, operationId), /changed/i);
  assert.equal(f.scheduler.find(first.id).runs, 201);
  const paused = await f.change(state, { paused: true });
  f.open(base + 31 * day);
  assert.deepEqual(f.scheduler.botScheduleHistory(paused.id, f.target).map(entry => entry.turnId), refs.slice(0, 1));
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { botConversationSchedules } from '../../../src/bots/schedule-rpc.ts';
import { BotScheduleTargets } from '../../../src/bots/schedule-target.ts';
import { FakeClock } from '../../../src/clock.ts';
import { nullLogger } from '../../../src/log.ts';
import { Scheduler, type ScheduleBackend, type StoredSchedule } from '../../../src/schedules.ts';
import type { ExactScheduleBackend, ExactScheduleLease, ExactScheduleRow } from '../../../src/sync.ts';
import { makeHarness, tick } from '../../helpers/fakes.ts';

const base = '2026-09-16T12:00:17.250Z';
const floor = '2026-09-16T12:05:17.250Z';
const slot = '2026-09-16T12:15:17.250Z';
const next = '2026-09-16T12:20:17.250Z';
const now = '2026-09-16T12:17:34.000Z';
const runId = `due:${randomUUID()}`;
const text = '見出しと脚注を確認する。';

function fixture(t: TestContext, at = now) {
  let conversations: BotConversations;
  let h = makeHarness(undefined, {}, { botContext: rec => conversations.context(rec) });
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Editor' });
  const chat = conversations.create(bot.id, 'editor-chat');
  const other = conversations.create(bot.id, 'other-chat');
  const target = { kind: 'conversation' as const, botId: bot.id, conversationId: chat.id, threadId: chat.threadId };
  const row: ExactScheduleRow = {
    id: randomUUID(), runnerId: 'runner', title: '原稿の確認', text, whenText: 'Every five minutes', paused: false,
    createdAt: base, updatedAt: base, runs: 0, nextRunAt: floor, botTiming: { kind: 'every', everySeconds: 300 },
    botTarget: target, botCeiling: 'full', botGeneration: 1,
  };
  let clock: FakeClock;
  let scheduler: Scheduler;
  let targets: BotScheduleTargets;
  const file = join(h.home, 'schedules.json');
  const open = () => {
    clock = new FakeClock(Date.parse(at));
    targets = new BotScheduleTargets({ runner: h.runner, repo, conversations, groups: () => { throw new Error('No Groups in this fixture'); } });
    scheduler = new Scheduler({ runner: h.runner, home: h.home, clock, log: nullLogger, syncOn: true,
      botSchedules: { targets: () => targets, protect: () => {} } });
    h.runner.canResumeBotSchedule = (id, threadId) => scheduler.canResumeBotSchedule(id, threadId);
    scheduler.start();
  };
  const restart = async () => {
    scheduler.stop();
    await h.runner.shutdown();
    h = h.restart();
    conversations = new BotConversations(h.runner, repo, root);
    open();
  };
  open();
  t.after(async () => { scheduler.stop(); await h.runner.shutdown(); });
  const inputs = (threadId = chat.threadId) => {
    const log = h.store.log(threadId);
    const events = log.read(1, log.lastSeq).flatMap(e => e.type === 'user.message' && e.origin === 'schedule' ? [[e.turnId, e.text]] : []);
    const queued = h.store.load(threadId)?.queue.filter(q => q.scheduleId).map(q => [q.turnId, q.text]) ?? [];
    return [...events, ...queued];
  };
  return { row, target, other, chat, bot, repo, file, inputs, restart,
    get scheduler() { return scheduler; }, get clock() { return clock; }, get h() { return h; }, get targets() { return targets; } };
}

function lease(row: ExactScheduleRow, chosen = runId): ExactScheduleLease {
  return { scheduleId: row.id, expectUpdatedAt: row.updatedAt, botGeneration: row.botGeneration,
    kind: 'due', runId: chosen, occurrenceAt: slot, nextRunAt: next };
}

function exactPort(t: TestContext, initial: ExactScheduleRow[]) {
  let rows = initial;
  let onRows!: Parameters<ExactScheduleBackend['subscribe']>[0];
  let onError!: Parameters<ExactScheduleBackend['subscribe']>[1];
  const unsub = t.mock.fn(() => {});
  const backend = {
    read: t.mock.fn(async () => structuredClone(rows)),
    subscribe: t.mock.fn((success: typeof onRows, failure: typeof onError) => { onRows = success; onError = failure; return unsub; }),
    claim: t.mock.fn<ExactScheduleBackend['claim']>(async row => lease(row)),
    finish: t.mock.fn<ExactScheduleBackend['finish']>(async (grant, receipt) => {
      rows = rows.map(row => row.id !== grant.scheduleId ? row : { ...row, botGeneration: row.botGeneration + 1,
        updatedAt: receipt.at, runs: row.runs + 1, nextRunAt: grant.nextRunAt,
        lastRun: { ...receipt, runId: grant.runId, occurrenceAt: grant.occurrenceAt } });
      return true;
    }),
    release: t.mock.fn<ExactScheduleBackend['release']>(async () => {}),
    save: async () => { assert.fail('exact create/update is not integrated'); },
    remove: async () => { assert.fail('exact deletion is not integrated'); },
    readSince: async () => { assert.fail('Scheduler must not read an unfiltered delta'); },
  } satisfies ExactScheduleBackend;
  return { backend, unsub, error: () => onError(new Error('disconnected')), emit: (payload = rows) => onRows(payload),
    replace: (newRows: ExactScheduleRow[]) => { rows = newRows; }, rows: () => rows };
}

function legacyPort(t: TestContext) {
  let onRows!: Parameters<ScheduleBackend['subscribe']>[0];
  const backend = {
    supportsBotTargets: true,
    subscribe: (read: typeof onRows) => { onRows = read; return () => {}; },
    adopt: t.mock.fn<ScheduleBackend['adopt']>(async () => {}),
    claim: t.mock.fn<ScheduleBackend['claim']>(async () => true),
    ran: t.mock.fn<ScheduleBackend['ran']>(async () => {}),
    release: async () => {}, save: async () => {}, remove: async () => {}, requestRun: async () => false, runners: async () => [],
  } satisfies ScheduleBackend;
  return { backend, emit: (rows: StoredSchedule[]) => onRows(rows) };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

test('scoped exact rows deliver on the exact UTC boundary, apart from a normal legacy attach and delivery', async t => {
  const f = fixture(t, '2026-09-16T12:15:17.249Z');
  const row = { ...f.row, nextRunAt: slot };
  const port = exactPort(t, [row]);
  const older = legacyPort(t);
  f.h.runner.send(f.chat.threadId, '先の作業を続ける。');
  await tick();
  f.h.adapter.last.init();
  await f.scheduler.attach(older.backend);
  assert.equal(f.scheduler.inBackend(), true);
  assert.deepEqual(older.backend.adopt.mock.calls.map(c => c.arguments), [[[]]]);
  f.scheduler.setExactBackend(port.backend);
  f.scheduler.setExactBackend(port.backend);
  await tick();
  assert.equal(port.backend.subscribe.mock.callCount(), 1);
  assert.equal(port.backend.claim.mock.callCount(), 0);
  assert.deepEqual(f.scheduler.list(), [], 'no exact row enters the unscoped list');
  const scoped = botConversationSchedules(f.scheduler, () => ({ target: f.target, ceiling: 'full' }));
  assert.deepEqual((await scoped.list()).map(r => r.id), [row.id]);
  assert.match((await scoped.find(row.id)).botTimingUnavailable ?? '', /read.only/i);
  await assert.rejects(f.scheduler.create({ botTarget: f.target, botTiming: row.botTiming, text }), /sync/i);
  await assert.rejects(f.scheduler.update({ scheduleId: row.id, text, botEdit: { expectedUpdatedAt: row.updatedAt } }), /read.only/i);
  await assert.rejects(f.scheduler.delete(row.id, true), /read.only/i);
  await assert.rejects(f.scheduler.runNow(row.id, 'full', true), /read.only/i);
  await assert.rejects(f.scheduler.runNow(row.id, 'full', true, { operationId: randomUUID(), expectedUpdatedAt: row.updatedAt }), /read.only/i);
  assert.throws(() => f.scheduler.workspaceScheduleRevisions(), /exact/i);
  const ordinaryThread = f.h.runner.create({ text: 'An ordinary turn', cwd: f.h.home, permissionMode: 'ask' }).thread;
  const ordinary = { id: randomUUID(), runnerId: 'runner', title: 'Legacy', text: 'ordinary', whenText: 'Once', paused: false,
    createdAt: base, updatedAt: base, runs: 0, at: slot, nextRunAt: slot, threadId: ordinaryThread.id };
  older.emit([ordinary, { ...row, cron: '* * * * *' }]);
  assert.deepEqual(f.scheduler.list().map(r => r.id), [ordinary.id]);
  assert.equal(f.scheduler.botScheduleList().find(r => r.id === row.id)?.cron, undefined);
  f.clock.advance(1);
  await tick();
  assert.deepEqual(f.inputs().map(([, value]) => value?.endsWith(text)), [true]);
  assert.deepEqual(f.inputs(ordinary.threadId).map(([, value]) => value?.endsWith(ordinary.text)), [true]);
  assert.deepEqual(older.backend.claim.mock.calls.map(c => c.arguments), [[ordinary.id, 'due', slot], [ordinary.id, 'due', slot]]);
  assert.equal(older.backend.ran.mock.callCount(), 1);
  assert.deepEqual(port.backend.finish.mock.calls.map(c => [c.arguments[0], c.arguments[1].threadId]), [[lease(row), f.chat.threadId]]);
  assert.equal(f.scheduler.find(row.id).nextRunAt, next);
  assert.ok(!fs.readFileSync(f.file, 'utf8').includes(row.id));
  port.error();
  assert.equal(f.inputs().length, 1, 'connection loss is not a delete');
  port.replace([]);
  port.emit();
  await tick();
  assert.deepEqual(f.inputs(), [], 'a confirmed deletion withdraws the input still queued behind a turn');
  assert.deepEqual(f.scheduler.workspaceScheduleRevisions(), [], 'confirmed empty exact scope does not block legacy-only movement');
  port.replace([row]);
  port.emit();
  await tick();
  assert.deepEqual(f.scheduler.botScheduleList(), [], 'old exact generation cannot revive a removed row');
});

test('port replacement and reconnect discard stale reads, callbacks and grants', async t => {
  const f = fixture(t);
  const old = exactPort(t, [f.row]);
  const pending = deferred<ExactScheduleLease>();
  old.backend.claim.mock.mockImplementation(() => pending.promise);
  f.scheduler.setExactBackend(old.backend);
  await tick();
  assert.equal(old.backend.claim.mock.callCount(), 1);
  const newer = { ...f.row, botGeneration: 2, updatedAt: floor, paused: true };
  const current = exactPort(t, [newer]);
  f.scheduler.setExactBackend(current.backend);
  pending.resolve(lease(f.row));
  old.emit();
  old.error();
  await tick();
  assert.equal(old.unsub.mock.callCount(), 1);
  assert.deepEqual(f.inputs(), []);
  assert.equal(f.scheduler.find(f.row.id).paused, true);
  current.error();
  assert.deepEqual(f.scheduler.botScheduleList(), []);
  current.replace([f.row]);
  current.emit();
  await tick();
  assert.deepEqual(f.scheduler.botScheduleList(), [], 'a lower generation does not revive an older row');
  current.replace([newer]);
  current.emit();
  await tick();
  assert.equal(f.scheduler.find(f.row.id).paused, true);
  const lostRead = deferred<ExactScheduleRow[]>();
  const replaced = exactPort(t, []);
  current.backend.read.mock.mockImplementation(() => lostRead.promise);
  current.emit();
  f.scheduler.setExactBackend(replaced.backend);
  lostRead.resolve([newer]);
  await tick();
  assert.deepEqual(f.scheduler.botScheduleList(), []);
  assert.deepEqual(f.inputs(), []);
  t.mock.method(f.h.runner, 'accessOf', () => 'full');
  const capped = exactPort(t, [{ ...f.row, botCeiling: 'ask' }]);
  capped.backend.claim.mock.mockImplementation(async () => false);
  f.scheduler.setExactBackend(capped.backend);
  await tick();
  assert.deepEqual(capped.backend.claim.mock.calls.map(c => c.arguments[1]), [undefined],
    'a conversation above the ceiling may recover an existing receipt but cannot make a new reservation');
  assert.deepEqual(f.inputs(), []);
});

test('a lost claim recovers only the existing grant; a lost finish must match both run and slot', async t => {
  const f = fixture(t);
  const port = exactPort(t, [f.row]);
  const grant = lease(f.row);
  let recover = false;
  port.backend.claim.mock.mockImplementation(async (_row, intent) => {
    if (!recover) { recover = true; throw new Error('lost claim response'); }
    return intent ? assert.fail('do not propose another run after a lost reply') : grant;
  });
  port.backend.finish.mock.mockImplementation(async (_claim, receipt) => {
    port.replace([{ ...f.row, botGeneration: 2, updatedAt: now, nextRunAt: next, runs: 1,
      lastRun: { ...receipt, runId, occurrenceAt: floor } }]);
    throw new Error('lost finish response');
  });
  f.scheduler.setExactBackend(port.backend);
  await tick();
  assert.deepEqual(port.backend.claim.mock.calls.map(c => c.arguments[1]?.kind), ['due', undefined]);
  assert.equal(f.inputs().length, 1);
  assert.deepEqual(f.scheduler.botScheduleList(), [], 'wrong UTC occurrence is not confirmation');
  const fakeLast = port.rows()[0].lastRun!;
  port.replace([{ ...port.rows()[0], lastRun: { ...fakeLast, runId: `due:${randomUUID()}`, occurrenceAt: slot } }]);
  port.emit();
  await tick();
  assert.deepEqual(f.scheduler.botScheduleList(), [], 'wrong run ID is not confirmation either');
  // After settling the exact occurrence, the server can accept an edit to the next slot.
  const editedNext = '2026-09-16T12:30:00.000Z';
  port.replace([{ ...port.rows()[0], botGeneration: 3, updatedAt: '2026-09-16T12:17:34.001Z',
    nextRunAt: editedNext, lastRun: { ...fakeLast, occurrenceAt: slot } }]);
  port.emit();
  await tick();
  assert.equal(f.scheduler.find(f.row.id).lastRun?.runId, runId);
  assert.equal(f.scheduler.find(f.row.id).lastRun?.occurrenceAt, slot);
  assert.equal(f.scheduler.find(f.row.id).nextRunAt, editedNext);
  assert.equal(port.backend.finish.mock.callCount(), 1);
  assert.equal(f.inputs().length, 1);
});

test('a slow or expired grant and a slow finish cannot admit a duplicate input', async t => {
  const f = fixture(t);
  const port = exactPort(t, [f.row]);
  const pending = deferred<ExactScheduleLease>();
  const finishing = deferred<boolean>();
  port.backend.claim.mock.mockImplementationOnce(() => pending.promise);
  port.backend.finish.mock.mockImplementation(() => finishing.promise);
  const deliver = t.mock.method(f.targets, 'deliver');
  f.scheduler.setExactBackend(port.backend);
  await tick();
  f.clock.advance(120_000);
  assert.deepEqual(f.inputs(), []);
  port.emit();
  assert.equal(port.backend.claim.mock.callCount(), 1);
  pending.resolve(lease(f.row));
  await tick();
  assert.equal(deliver.mock.callCount(), 0);
  f.clock.advance(30_000);
  await tick();
  assert.equal(deliver.mock.callCount(), 1);
  assert.equal(port.backend.finish.mock.callCount(), 1);
  port.emit();
  f.clock.advance(30_000);
  await tick();
  assert.equal(deliver.mock.callCount(), 1);
  assert.equal(f.inputs().length, 1);
  finishing.resolve(false);
  await tick();
  port.backend.claim.mock.mockImplementation(async row => lease(row, `due:${randomUUID()}`));
  f.clock.advance(30_000);
  await tick();
  assert.equal(deliver.mock.callCount(), 1, 'cannot switch identities on ambiguous finish');
  assert.equal(f.inputs().length, 1);
});

test('Runner restart holds saved input until a fresh authoritative exact row validates its original target', async t => {
  const f = fixture(t);
  f.h.runner.threads.get(f.chat.threadId)!.rt.editing = true;
  const first = exactPort(t, [f.row]);
  f.scheduler.setExactBackend(first.backend);
  await tick();
  const accepted = f.h.store.load(f.chat.threadId)?.queue.find(q => q.scheduleId === f.row.id);
  assert.ok(accepted);
  f.scheduler.stop();
  fs.writeFileSync(f.file, JSON.stringify({ version: 2, schedules: [f.row] }));
  await f.restart();
  const legacy = legacyPort(t);
  await f.scheduler.attach(legacy.backend);
  legacy.emit([{ ...f.row, botTiming: undefined, botGeneration: undefined, cron: '* * * * *', paused: true } as StoredSchedule]);
  assert.equal(f.scheduler.canResumeBotSchedule(f.row.id, f.chat.threadId), false);
  const wrongTarget = { ...first.rows()[0], botTarget: { ...f.target, threadId: f.other.threadId, conversationId: f.other.id } };
  const current = exactPort(t, [wrongTarget]);
  f.scheduler.setExactBackend(current.backend);
  await tick();
  assert.equal(f.scheduler.canResumeBotSchedule(f.row.id, f.chat.threadId), false);
  assert.equal(f.h.store.load(f.chat.threadId)?.queue.find(q => q.scheduleId === f.row.id)?.turnId, accepted.turnId);
  current.replace([{ ...first.rows()[0], botGeneration: 3, updatedAt: '2026-09-16T12:17:34.001Z' }]);
  current.emit();
  await tick();
  assert.equal(f.scheduler.canResumeBotSchedule(f.row.id, f.chat.threadId), true);
  assert.equal(current.backend.claim.mock.callCount(), 0);
  const log = f.h.store.log(f.chat.threadId);
  const delivered = log.read(1, log.lastSeq).filter(e => e.type === 'user.message' && e.origin === 'schedule');
  assert.deepEqual(delivered.map(e => e.turnId), [accepted.turnId]);
  assert.deepEqual(f.inputs(f.other.threadId), []);
});

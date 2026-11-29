import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { ConvexSync, BACKEND_API_VERSION, type ExactScheduleBackend, type ExactScheduleCapability, type ExactScheduleDraft, type SyncDeps } from '../../../src/sync.ts';
import { join } from 'node:path';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotScheduleTargets } from '../../../src/bots/schedule-target.ts';
import { FakeClock } from '../../../src/clock.ts';
import { Scheduler } from '../../../src/schedules.ts';
import { nullLogger } from '../../../src/log.ts';
import { Scrubber } from '../../../src/scrub.ts';
import { call, load, memoryBackend } from '../../helpers/convex-memory.ts';
import { makeHarness, tick } from '../../helpers/fakes.ts';

const RID = 'laptop';
const KEY = 'exact-wire-fixture';
const ID = '9cb9f0a1-c75b-46df-a26e-8872a5d80b2a';
const OTHER_ID = '66774b8b-4304-431a-b495-5d0fa99c63d0';
const OP = '97e424d7-5d4c-4855-b1b9-8628b712711a';
const START = '2026-10-31T06:00:00.000Z';
const FOLD = '2026-11-01T05:30:17.125Z';
const AFTER_FOLD = '2026-11-02T06:30:17.125Z';
const AFTER_NEXT = '2026-11-03T06:30:17.125Z';
const active = { workspaceId: 'workspace-exact-wire', ownerRunnerId: RID, epoch: 1 };
const scope = { version: 1, workspaceId: active.workspaceId, runnerId: RID, startedAt: START, epoch: 1 };
const draft: ExactScheduleDraft = {
  id: ID, runnerId: RID, title: 'Private exact', text: 'Private exact text', whenText: 'Daily', paused: false,
  createdAt: START, updatedAt: START, botTiming: { kind: 'daily', time: '01:30:17.125', timeZone: 'America/New_York' },
  botTarget: { kind: 'newConversation', botId: 'bot-exact-wire' }, botCeiling: 'ask',
};
const legacy = { id: OTHER_ID, runnerId: RID, title: 'Legacy', text: 'Legacy text', whenText: 'Daily', paused: false,
  createdAt: START, updatedAt: START, runs: 0, cron: '30 1 * * *', nextRunAt: FOLD };
type Call = { fn: string; args: Record<string, unknown> };

async function fixture(t: TestContext) {
  const backend = memoryBackend();
  const convex = load('sync');
  const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
  await backend.ctx.db.insert('runnerKeys', { runnerId: RID, keyHash: await sha256(KEY) });
  const runner = await backend.ctx.db.insert('runners', { runnerId: RID, startedAt: START });
  const workspace = await backend.ctx.db.insert('botWorkspaceOwners', active);
  const run = (fn: string, args: Record<string, unknown>) => call(backend.ctx, convex[fn.slice(5)], args);
  let now = Date.parse(START);
  t.mock.method(Date, 'now', () => now);
  let current: typeof active | undefined = active;
  const cap: ExactScheduleCapability = { version: 1, activeWorkspace: () => current };
  const make = (startedAt = START, scrubber?: Scrubber, initialHeartbeat: () => unknown = () =>
    ({ apiVersion: BACKEND_API_VERSION, exactBotSchedules: 1 }), scheduler?: SyncDeps['schedules']) => {
    const { runner: host, clock } = makeHarness();
    t.mock.method(clock, 'now', () => now);
    const calls: Call[] = [];
    const connections: (ExactScheduleBackend | undefined)[] = [];
    const subscriptions: (Call & { update: (v: unknown) => void; stopped?: boolean })[] = [];
    let intercept: ((fn: string, reply: unknown) => unknown) | undefined;
    let heartbeat = initialHeartbeat;
    const sync = new ConvexSync({ config: { enabled: true, url: 'https://fake.convex.cloud', runnerId: RID }, key: KEY,
      runner: host, version: 'test', startedAt, clock, log: nullLogger, scrubber,
      exactScheduleWorkspace: cap.activeWorkspace,
      schedules: scheduler ?? { inBackend: () => true, attach() {}, setExactBackend: port => { connections.push(port); } },
      post: async (_kind, fn, args) => {
        calls.push({ fn, args });
        if (fn === 'sync:heartbeat') return heartbeat();
        if (!['sync:saveSchedule', 'sync:schedules', 'sync:schedulesSince', 'sync:deleteSchedule', 'sync:claimSchedule', 'sync:releaseSchedule', 'sync:scheduleRan', 'sync:requestScheduleRun', 'sync:adoptSchedules'].includes(fn)) return null;
        const reply = await run(fn, args);
        return intercept ? intercept(fn, reply) : reply;
      },
      subscriber: { subscribe: (fn, args, update) => {
        const sub: typeof subscriptions[number] = { fn, args, update };
        subscriptions.push(sub);
        return () => { sub.stopped = true; };
      }, close: () => {} },
    });
    sync.start();
    t.after(() => sync.stop());
    return { sync, calls, subscriptions, connections, intercept: (fn?: typeof intercept) => { intercept = fn; },
      heartbeat: (fn: () => unknown) => { heartbeat = fn; sync.reconnectNow('exact negotiation fixture'); },
    };
  };
  return { make, backend, runner, workspace, cap, run,
    time: (iso: string) => { now = Date.parse(iso); }, active: (state?: typeof active) => { current = state; } };
}

function operation(calls: Call[], fn: string) {
  return calls.filter(c => c.fn === `sync:${fn}`).at(-1)!.args;
}

test('exact reservations wait for an explicit heartbeat, and a newer rejection invalidates an older in-flight request', async t => {
  const s = await fixture(t);
  const r = s.make(START, undefined, () => ({ apiVersion: BACKEND_API_VERSION }));
  assert.throws(() => r.sync.exactScheduleBackend(s.cap), /heartbeat/i);
  await tick();
  assert.throws(() => r.sync.exactScheduleBackend(s.cap), /heartbeat/i, 'API number alone does not negotiate the exact port');
  const valid = { apiVersion: BACKEND_API_VERSION, exactBotSchedules: 1 };
  r.heartbeat(() => valid);
  await tick();
  const port = r.sync.exactScheduleBackend(s.cap);
  await port.save(draft);
  let reply!: (value: unknown) => void;
  r.intercept((fn, value) => fn === 'sync:schedules' ? new Promise(resolve => { reply = () => resolve(value); }) : value);
  const oldRead = port.read();
  await tick();
  assert.equal(typeof reply, 'function');
  let lateBeat!: (value: unknown) => void;
  r.heartbeat(() => new Promise(resolve => { lateBeat = resolve; }));
  r.heartbeat(() => { throw new Error('offline'); });
  await tick();
  lateBeat(valid);
  await tick();
  assert.throws(() => r.sync.exactScheduleBackend(s.cap), /heartbeat/i, 'out-of-order success cannot restore exact authority');
  r.heartbeat(() => valid);
  await tick();
  reply(undefined);
  await assert.rejects(oldRead, /active Bot workspace/);
  r.intercept();
  assert.equal((await r.sync.exactScheduleBackend(s.cap).read())[0].id, ID);
});

test('only a current heartbeat supplies the Scheduler its exact port; a reconnect discards it immediately', async t => {
  const s = await fixture(t);
  const r = s.make(START, undefined, () => ({ apiVersion: BACKEND_API_VERSION - 1, exactBotSchedules: 1 }));
  await tick();
  assert.equal(r.connections.filter(Boolean).length, 0);
  const valid = { apiVersion: BACKEND_API_VERSION, exactBotSchedules: 1 };
  r.heartbeat(() => valid);
  await tick();
  const port = r.connections.at(-1)!;
  assert.ok(port);
  await port.save(draft);
  assert.equal((await port.read())[0].id, ID);
  s.active();
  r.heartbeat(() => valid);
  assert.equal(r.connections.at(-1), undefined);
  await tick();
  assert.equal(r.connections.at(-1), undefined);
  await assert.rejects(port.read(), /active Bot workspace/);
  s.active(active);
  r.heartbeat(() => valid);
  await tick();
  const nextPort = r.connections.at(-1)!;
  assert.ok(nextPort);
  assert.notEqual(nextPort, port);
  assert.equal((await nextPort.read())[0].id, ID);
});

test('the actual Scheduler delivers after a scoped Convex claim and a lost finish reply does not send again', async t => {
  const s = await fixture(t);
  let conversations: BotConversations;
  const h = makeHarness(undefined, {}, { botContext: rec => conversations.context(rec) });
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, RID);
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Editorial fixture' });
  const chat = conversations.create(bot.id, 'isolated-exact-sync');
  const identity = repo.workspaceIdentity();
  await s.backend.ctx.db.patch('botWorkspaceOwners', s.workspace, { workspaceId: identity.workspaceId });
  s.active(identity);
  const targets = new BotScheduleTargets({ repo, conversations, runner: h.runner, groups: () => { throw new Error('No Group in this fixture'); } });
  const clock = new FakeClock(Date.parse(START));
  const scheduler = new Scheduler({ runner: h.runner, home: h.home, clock, log: nullLogger,
    syncOn: true, self: { id: RID, name: RID }, botSchedules: { targets: () => targets, protect: () => {} } });
  h.runner.canResumeBotSchedule = (id, threadId) => scheduler.canResumeBotSchedule(id, threadId);
  scheduler.start();
  t.after(async () => { scheduler.stop(); await h.runner.shutdown(); });
  const r = s.make(START, undefined, undefined, scheduler);
  await tick();
  assert.equal(scheduler.inBackend(), true);
  const target = { kind: 'conversation' as const, botId: bot.id, conversationId: chat.id, threadId: chat.threadId };
  const port = r.sync.exactScheduleBackend(s.cap);
  await port.save({ ...draft, title: 'Proof before delivery', text: '見出しを確認する。', botTarget: target, botCeiling: 'full',
    botTiming: { kind: 'every', everySeconds: 60 } });
  const feed = r.subscriptions.findLast(stream => stream.fn === 'sync:schedulesSince' && stream.args.exact);
  assert.ok(feed);
  feed.update(await s.run(feed.fn, feed.args));
  await tick();
  let sawLostFinish = false;
  r.intercept((fn, result) => {
    if (fn === 'sync:scheduleRan' && result === true && !sawLostFinish) {
      sawLostFinish = true;
      throw new Error('Synthetic lost finish response');
    }
    return result;
  });
  const inputs = () => h.events(chat.threadId).filter(event => event.type === 'user.message' && event.scheduleId === ID);
  s.time('2026-10-31T06:00:59.999Z');
  clock.advance(59_999);
  await tick();
  assert.equal(inputs().length, 0);
  s.time('2026-10-31T06:01:00.000Z');
  clock.advance(1);
  for (let i = 0; i < 15 && !sawLostFinish; ++i) await tick();
  assert.equal(sawLostFinish, true);
  assert.equal(inputs().length, 1);
  const after = (await port.read())[0];
  assert.equal(after.runs, 1);
  assert.equal(after.nextRunAt, '2026-10-31T06:02:00.000Z');
  s.time('2026-10-31T06:01:31.000Z');
  clock.advance(31_000);
  await tick();
  assert.equal(inputs().length, 1);
  assert.equal(scheduler.list().some(row => row.id === ID), false);
});

test('exact save/read frames are explicit, canonical, and cannot convert an owned legacy ID', async t => {
  const s = await fixture(t);
  const { sync, calls } = s.make();
  await tick();
  const legacyPort = sync.scheduleBackend();
  const exact = sync.exactScheduleBackend(s.cap);
  await legacyPort.save(legacy);
  assert.deepEqual(operation(calls, 'saveSchedule'), { key: KEY, schedule: legacy });
  await assert.rejects(exact.save({ ...draft, id: OTHER_ID }), /outside this exact Bot workspace/);
  await assert.rejects(legacyPort.save({ ...draft, runs: 0 }), /exact/i);
  await assert.rejects(legacyPort.adopt([{ ...draft, runs: 0 }]), /exact/i);
  await exact.save(draft);
  assert.deepEqual(operation(calls, 'saveSchedule'), { key: KEY, exact: scope, schedule: { ...draft, nextRunAt: FOLD, runs: 0 } });
  const [row] = await exact.read();
  assert.equal(row!.nextRunAt, FOLD, 'first slot is the earlier folded instant, not the offset at save time');
  assert.equal(row!.botGeneration, 1);
  assert.deepEqual(operation(calls, 'schedules'), { key: KEY, exact: scope });
  assert.deepEqual(await s.run('sync:schedules', { key: KEY }), [legacy]);
  const updatedAt = '2026-11-01T06:00:00.000Z';
  s.time(updatedAt);
  await exact.save({ ...draft, updatedAt, title: 'Edited', paused: true }, row);
  assert.deepEqual(operation(calls, 'saveSchedule'), { key: KEY, exact: scope, expectedUpdatedAt: START, botGeneration: 1,
    schedule: { ...draft, updatedAt, title: 'Edited', paused: true, nextRunAt: FOLD, runs: 0 } });
  const [paused] = await exact.read();
  const resumedAt = '2026-11-01T06:00:01.000Z';
  s.time(resumedAt);
  await exact.save({ ...draft, updatedAt: resumedAt }, paused);
  const [resumed] = await exact.read();
  assert.equal(resumed!.nextRunAt, AFTER_FOLD, 'resume does not backfill or choose the second fold');
  assert.equal(await exact.remove(resumed!), true);
  assert.deepEqual(operation(calls, 'deleteSchedule'), { key: KEY, exact: scope, scheduleId: ID, expectedUpdatedAt: resumedAt, botGeneration: 3 });
});

test('full and delta reads never mix exact into the unscoped subscription or accept malformed exact data', async t => {
  const s = await fixture(t);
  const { sync, calls, subscriptions, intercept } = s.make();
  await tick();
  await sync.scheduleBackend().save(legacy);
  const exact = sync.exactScheduleBackend(s.cap);
  await exact.save(draft);
  const full = await exact.readSince();
  assert.equal(full.rows[0]!.id, ID);
  assert.deepEqual(operation(calls, 'schedulesSince'), { key: KEY, exact: scope, fresh: Date.parse(START) });
  const seen: string[][] = [];
  const errors: Error[] = [];
  const stop = exact.subscribe(rows => seen.push(rows.map(r => r.id)), e => errors.push(e));
  const initial = subscriptions.at(-1)!;
  assert.deepEqual(initial.args, { key: KEY, exact: scope, fresh: Date.parse(START) });
  initial.update(await s.run(initial.fn, initial.args));
  const delta = subscriptions.at(-1)!;
  assert.deepEqual(delta.args, { key: KEY, exact: scope, since: Date.parse(START) - 5000 });
  delta.update({ rows: [{ ...full.rows[0], botGeneration: '1' }], gone: [], at: full.at });
  delta.update({ rows: [], gone: [ID], at: 'bad' });
  assert.deepEqual(seen, [[ID]]);
  assert.equal(errors.length, 2);
  const [row] = await exact.read();
  await exact.remove(row!);
  delta.update(await s.run(delta.fn, delta.args));
  assert.deepEqual(seen, [[ID], []]);
  assert.deepEqual((await exact.readSince(Date.parse(START))).gone, [ID]);
  assert.deepEqual(operation(calls, 'schedulesSince'), { key: KEY, exact: scope, since: Date.parse(START) });
  delta.update({ rows: [], gone: [], at: full.at, more: true });
  const resync = subscriptions.at(-1)!;
  assert.deepEqual(resync.args, { key: KEY, exact: scope, fresh: Date.parse(START) });
  assert.equal(delta.stopped, true);
  delta.update(null);
  assert.equal(errors.length, 2, 'ignore a malformed answer from the replaced request');
  resync.update(await s.run(resync.fn, resync.args));
  intercept((_fn, reply) => [{ ...(reply as object[])[0], botTiming: draft.botTiming, botGeneration: 1, runnerId: 'another-runner' }]);
  await assert.rejects(exact.read(), /Invalid exact.+reply/);
  stop();

  const unscoped: string[][] = [];
  const stopLegacy = sync.scheduleBackend().subscribe(rows => unscoped.push(rows.map(r => r.id)), e => { throw e; });
  const unscopedStart = subscriptions.at(-1)!;
  assert.equal('exact' in unscopedStart.args, false);
  const payload = [legacy, full.rows[0]];
  unscopedStart.update(unscopedStart.fn === 'sync:schedulesSince' ? { rows: payload, gone: [], at: full.at } : payload);
  assert.deepEqual(unscoped, [[OTHER_ID]]);
  stopLegacy();
});

test('a restarted process recovers the server choice without proposing a newer occurrence; finish replay is typed', async t => {
  const s = await fixture(t);
  const one = s.make();
  await tick();
  const exact = one.sync.exactScheduleBackend(s.cap);
  await exact.save(draft);
  const [before] = await exact.read();
  s.time('2026-11-01T06:35:00.000Z');
  // Let the first recovery-only call through; lose the ACK of the proposal, after acceptance.
  one.intercept((fn, value) => {
    assert.equal(fn, 'sync:claimSchedule');
    if (value === false) return false;
    throw new Error('claim reply was lost');
  });
  await assert.rejects(exact.claim(before!, { kind: 'due' }), /claim reply was lost/);
  const proposed = operation(one.calls, 'claimSchedule');
  const choice = proposed.choice as { runId: string; occurrenceAt: string; nextRunAt: string };
  assert.match(choice.runId, /^due:[0-9a-f-]+$/);
  assert.notEqual(choice.runId, `due:${ID}`);
  assert.deepEqual(proposed, { key: KEY, exact: scope, runnerId: RID, holder: proposed.holder, scheduleId: ID,
    expect: FOLD, expectUpdatedAt: START, botGeneration: 1, kind: 'due', choice: { runId: choice.runId, occurrenceAt: FOLD, nextRunAt: AFTER_FOLD } });
  const restart = '2026-11-02T07:00:00.000Z';
  s.time(restart);
  await s.backend.ctx.db.patch(s.runner, { startedAt: restart });
  const two = s.make(restart);
  await tick();
  const next = two.sync.exactScheduleBackend(s.cap);
  const [row] = await next.read();
  assert.equal(Object.hasOwn(row!, 'pendingBotRun'), false, 'the projection does not reveal pending choice');
  const lease = await next.claim(row!);
  assert.ok(lease);
  assert.equal(lease.runId, choice.runId);
  assert.deepEqual([lease.occurrenceAt, lease.nextRunAt], [FOLD, AFTER_FOLD]);
  const claimed = operation(two.calls, 'claimSchedule');
  assert.equal('choice' in claimed, false);
  assert.deepEqual(claimed.exact, { ...scope, startedAt: restart });
  assert.notEqual(claimed.holder, proposed.holder);
  await next.release(lease);
  assert.deepEqual(operation(two.calls, 'releaseSchedule'), { key: KEY, exact: claimed.exact, scheduleId: ID,
    holder: claimed.holder, expectUpdatedAt: START, botGeneration: 1, runId: choice.runId });
  const receipt = { at: restart, outcome: 'sent' as const, threadId: 'target', botSettingsRevision: 4 };
  assert.equal(await next.finish(lease, receipt), false, 'released claim did not finish');
  const leasedAgain = await next.claim(row!, { kind: 'manual', operationId: OP });
  assert.deepEqual(leasedAgain, lease, 'an existing due choice is not a receipt for the proposed manual operation');
  two.intercept((fn, reply) => fn === 'sync:scheduleRan' && reply === true ? { ok: true } : reply);
  await assert.rejects(next.finish(lease, receipt), /Invalid exact.+reply/);
  assert.deepEqual(operation(two.calls, 'scheduleRan'), { key: KEY, exact: claimed.exact, scheduleId: ID,
    holder: claimed.holder, expectUpdatedAt: START, botGeneration: 1, runId: choice.runId, sent: true, lastRun: receipt });
  two.intercept();
  assert.equal(await next.finish(lease, receipt), true, 'same process recovers an already accepted finish');
  const [finished] = await next.read();
  assert.equal(finished!.runs, 1);
  assert.deepEqual(finished!.lastRun, { ...receipt, runId: choice.runId, occurrenceAt: FOLD });
  const ongoing = await next.claim(finished!, { kind: 'due' });
  assert.ok(ongoing);
  assert.deepEqual([ongoing.occurrenceAt, ongoing.nextRunAt], [AFTER_FOLD, AFTER_NEXT]);
});

test('exact calls reject invalid replies and fence the current process and caller-proven workspace', async t => {
  const s = await fixture(t);
  const { sync, calls, intercept, subscriptions } = s.make();
  await tick();
  s.active();
  assert.throws(() => sync.exactScheduleBackend(s.cap), /active Bot workspace/);
  s.active({ ...active, ownerRunnerId: 'other' });
  assert.throws(() => sync.exactScheduleBackend(s.cap), /active Bot workspace/);
  s.active(active);
  const exact = sync.exactScheduleBackend(s.cap);
  intercept((fn, reply) => fn === 'sync:saveSchedule' ? undefined : reply);
  await assert.rejects(exact.save(draft), /Invalid exact.+reply/);
  intercept();
  const [row] = await exact.read();
  s.time('2026-10-31T06:01:00.000Z');
  await assert.rejects(exact.claim(row!, { kind: 'manual', operationId: ID }), /operation ID/);
  intercept((fn, reply) => fn === 'sync:claimSchedule' ? true : reply);
  await assert.rejects(exact.claim(row!, { kind: 'manual', operationId: OP }), /Invalid exact.+reply/);
  intercept();
  const lease = await exact.claim(row!, { kind: 'manual', operationId: OP });
  assert.ok(lease);
  assert.equal(lease.runId, `manual:${OP}`);
  assert.equal(lease.nextRunAt, FOLD);
  intercept((fn, reply) => fn === 'sync:releaseSchedule' ? true : reply);
  await assert.rejects(exact.release(lease), /Invalid exact.+reply/);
  intercept();
  const reloaded = await exact.claim(row!);
  assert.deepEqual(reloaded, lease);
  const seen: unknown[] = [];
  const errors: Error[] = [];
  const stop = exact.subscribe(rows => seen.push(rows), e => errors.push(e));
  const read = subscriptions.at(-1)!;
  const answer = await s.run(read.fn, read.args);
  const count = calls.length;
  s.active({ ...active, epoch: 2 });
  read.update(answer);
  assert.equal(seen.length, 0);
  assert.equal(errors.length, 1);
  assert.equal(read.stopped, true);
  await assert.rejects(exact.finish(lease, { at: lease.occurrenceAt, outcome: 'sent' }), /active Bot workspace/);
  assert.equal(calls.length, count);
  stop();
  await assert.rejects(sync.exactScheduleBackend(s.cap).read(), /access exact schedules outside the active Bot workspace generation/,
    'local proof cannot substitute for backend ownership');
});

test('a spring gap is skipped both when saving the first slot and when choosing the next due slot', async t => {
  const s = await fixture(t);
  const { sync } = s.make();
  await tick();
  const exact = sync.exactScheduleBackend(s.cap);
  const spring = { ...draft, botTiming: { kind: 'daily', time: '02:30:30.125', timeZone: 'America/New_York' } as const };
  s.time('2026-03-07T08:00:00.000Z');
  await exact.save({ ...spring, createdAt: '2026-03-07T08:00:00.000Z', updatedAt: '2026-03-07T08:00:00.000Z' });
  const [afterGap] = await exact.read();
  assert.equal(afterGap!.nextRunAt, '2026-03-09T06:30:30.125Z');
  s.time('2026-03-07T07:00:00.000Z');
  const stamp = '2026-03-07T07:00:00.000Z';
  await exact.save({ ...spring, id: OTHER_ID, createdAt: stamp, updatedAt: stamp });
  const beforeGap = (await exact.read()).find(row => row.id === OTHER_ID)!;
  assert.equal(beforeGap.nextRunAt, '2026-03-07T07:30:30.125Z');
  s.time('2026-03-08T09:00:00.000Z');
  const lease = await exact.claim(beforeGap, { kind: 'due' });
  assert.ok(lease);
  assert.deepEqual([lease.occurrenceAt, lease.nextRunAt], ['2026-03-07T07:30:30.125Z', '2026-03-09T06:30:30.125Z']);
});

test('transport scrubs free text without changing control fields and rechecks its fence after the scrub wait', async t => {
  const s = await fixture(t);
  const scrubber = new Scrubber({ env: {}, folders: false });
  scrubber.known.add(active.workspaceId);
  const { sync, calls } = s.make(START, scrubber);
  await tick();
  const exact = sync.exactScheduleBackend(s.cap);
  await exact.save({ ...draft, text: `Keep this secret: ${active.workspaceId}` });
  const save = operation(calls, 'saveSchedule');
  assert.deepEqual(save.exact, scope);
  assert.equal((save.schedule as ExactScheduleDraft).text.includes(active.workspaceId), false);
  let ready!: (value: boolean) => void;
  t.mock.method(scrubber.known, 'settled', () => new Promise<boolean>(resolve => { ready = resolve; }));
  const count = calls.length;
  const pending = exact.save({ ...draft, id: OTHER_ID });
  s.active();
  ready(true);
  await assert.rejects(pending, /active Bot workspace/);
  assert.equal(calls.length, count, 'the stale save never reached Convex');
});

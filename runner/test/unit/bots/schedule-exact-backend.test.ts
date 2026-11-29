import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { call, load, memoryBackend } from '../../helpers/convex-memory.ts';

const sync = load('sync');
const { sha256 } = load('lib') as { sha256: (value: string) => Promise<string> };
const OWNER = 'test-owner';
const KEY = 'test-runner';
const OTHER_KEY = 'test-other-runner';
const RID = 'laptop';
const OTHER = 'other';
const WORKSPACE = 'workspace-test';
const ID = 'c654f295-ed8d-44de-be11-c1a0fea1c30f';
const RUN_ID = 'due:cacec78e-9308-4665-bf2a-e611248d97c5';
const REVISION = '2026-11-01T04:00:00.000Z';
const DUE = '2026-11-01T05:30:17.125Z'; // earlier of the two 01:30:17.125 America/New_York instants
const NEXT = '2026-11-02T06:30:17.125Z';
const exact = { version: 1, runnerId: RID, startedAt: REVISION, workspaceId: WORKSPACE, epoch: 1 };
const timing = { kind: 'daily', time: '01:30:17.125', timeZone: 'America/New_York' };
const lastRun = { at: DUE, outcome: 'sent', threadId: 'a-thread' };
const choice = { runId: RUN_ID, occurrenceAt: DUE, nextRunAt: NEXT };
const grant = { ...choice, kind: 'due', botGeneration: 1 };
const revision = { botGeneration: 1, expectUpdatedAt: REVISION };
const row = { id: ID, runnerId: RID, title: 'Exact', text: 'Check in', whenText: 'Daily', paused: false, createdAt: REVISION, updatedAt: REVISION, nextRunAt: DUE, runs: 0, botTarget: { kind: 'newConversation', botId: 'bot-test' }, botCeiling: 'ask' };

async function setup(t: TestContext) {
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  let now = Date.parse(REVISION);
  t.mock.method(Date, 'now', () => now);
  const b = memoryBackend();
  for (const [runnerId, key] of [[RID, KEY], [OTHER, OTHER_KEY]]) {
    await b.ctx.db.insert('runnerKeys', { runnerId, keyHash: await sha256(key) });
    await b.ctx.db.insert('runners', { runnerId, startedAt: REVISION });
  }
  const workspace = await b.ctx.db.insert('botWorkspaceOwners', { workspaceId: WORKSPACE, ownerRunnerId: RID, epoch: 1 });
  const run = (rpc: string, args: Record<string, unknown> = {}) => call(b.ctx, sync[rpc], { key: KEY, ...args });
  const save = (args: Record<string, unknown> = {}) => run('saveSchedule', { exact, schedule: { ...row, botTiming: timing }, ...args });
  const lease = { exact, runnerId: RID, scheduleId: ID, kind: 'due', expect: DUE, holder: 'laptop:attempt-1', ...revision };
  const claim = (args: Record<string, unknown> = {}) => run('claimSchedule', { ...lease, choice, ...args });
  const finish = (args: Record<string, unknown> = {}) => run('scheduleRan', { exact, scheduleId: ID, holder: lease.holder, ...revision, runId: RUN_ID, lastRun, sent: true, ...args });
  return { b, workspace, run, save, claim, finish, advance: (ms: number) => (now += ms), now: (iso: string) => (now = Date.parse(iso)) };
}

test('exact stores the selected DST choice before delivery, independent of lease expiry or response loss', async t => {
  const s = await setup(t);
  await s.save();
  s.now('2026-11-01T05:30:16.125Z');
  assert.equal(await s.claim(), false, 'a second early is not yet due');
  s.now(DUE);
  assert.equal(await s.claim({ expect: '2026-11-01T05:30:16.125Z' }), false, 'stale UTC floor');
  s.advance(2_000);
  assert.equal(await s.claim({ choice: { ...choice, occurrenceAt: '2026-11-01T05:30:18.125Z' } }), false, 'off by a second, even after both times are due');
  assert.equal(await s.claim({ choice: { ...choice, nextRunAt: '2026-11-02T06:30:18.125Z' } }), false, 'the next calendar slot is off by a second');
  assert.deepEqual(await s.claim(), grant);
  assert.deepEqual(await s.claim({ choice: undefined }), grant);
  assert.equal(await s.claim({ holder: 'laptop:attempt-2' }), false);
  const shown = await s.run('schedules', { exact }) as Record<string, unknown>[];
  assert.equal(shown[0].botGeneration, 1);
  assert.deepEqual(shown[0].botTiming, timing);
  for (const field of ['claim', 'pendingBotRun', 'botExactWorkspace', 'botExactReceipt']) assert.ok(!(field in shown[0]), field);
  s.advance(121_000);
  assert.equal(await s.finish(), false, 'an expired holder cannot finish');
  s.now('2026-11-01T06:30:17.125Z');
  assert.deepEqual(await s.claim({ holder: 'laptop:attempt-2', choice: { ...choice, occurrenceAt: '2026-11-01T06:30:17.125Z' } }), grant);
  assert.equal(await s.finish(), false, 'the superseded holder cannot finish');
  assert.equal(await s.finish({ holder: 'laptop:attempt-2', nextRunAt: DUE }), false, 'finish cannot choose another next slot');
  assert.equal(await s.finish({ holder: 'laptop:attempt-2' }), true);
  assert.equal(await s.finish({ holder: 'laptop:attempt-2' }), true, 'lost finish response');
  const [finished] = await s.run('schedules', { exact }) as Record<string, unknown>[];
  assert.equal(finished.runs, 1);
  assert.equal(finished.botGeneration, 2);
  assert.equal(finished.nextRunAt, NEXT);
  assert.deepEqual(finished.lastRun, { ...lastRun, runId: RUN_ID, occurrenceAt: DUE });
});

test('legacy list, delta, save, adopt, delete, claim, release and run cannot act on exact rows', async t => {
  const s = await setup(t);
  await s.save();
  s.now(DUE);
  const base = { scheduleId: ID, holder: 'laptop:attempt-1' };
  const ordinary = { ...row, id: '2a169dd4-cd9e-4830-a3b5-b319f780c473', at: DUE, botTarget: undefined, botCeiling: undefined };
  await s.run('saveSchedule', { schedule: ordinary });
  assert.deepEqual(await s.run('schedules'), [ordinary]);
  assert.deepEqual((await s.run('schedulesSince') as { rows: { id: string }[] }).rows.map(r => r.id), [ordinary.id]);
  assert.deepEqual((await s.run('schedulesSince', { since: Date.parse(REVISION) }) as { rows: { id: string }[] }).rows.map(r => r.id), [ordinary.id]);
  assert.deepEqual((await s.run('schedulesSince', { exact, since: Date.parse(REVISION) }) as { rows: { id: string }[] }).rows.map(r => r.id), [ID, ordinary.id]);
  await assert.rejects(s.run('saveSchedule', { schedule: row, expectedUpdatedAt: REVISION }), /forbidden/);
  assert.deepEqual(await s.run('adoptSchedules', { runnerId: RID, schedules: [row] }), { held: [] });
  assert.equal(await s.run('deleteSchedule', { ...base, holder: undefined, expectedUpdatedAt: REVISION }), false);
  assert.equal(await s.run('claimSchedule', { ...base, runnerId: RID, kind: 'due', expect: DUE }), false);
  assert.equal(await s.run('requestScheduleRun', { scheduleId: ID, at: DUE }), false);
  assert.deepEqual(await s.claim(), grant);
  assert.equal(await s.run('releaseSchedule', base), null);
  assert.equal(await s.run('scheduleRan', { ...base, lastRun, sent: true, expectUpdatedAt: REVISION }), null);
  assert.equal(await s.claim({ holder: 'laptop:attempt-2' }), false);
  assert.equal(await s.finish(), true);
});

test('exact reservations do not produce legacy wakes, deletion IDs, or a recreated legacy row', async t => {
  const s = await setup(t);
  await s.save();
  const ordinary = { ...row, id: '2a169dd4-cd9e-4830-a3b5-b319f780c473', at: DUE, botTarget: undefined, botCeiling: undefined };
  await s.run('saveSchedule', { schedule: ordinary });
  await s.b.ctx.db.insert('scheduleWakes', { scheduleId: ID, runnerId: RID, nextRunAt: DUE });
  const { seedWakes } = load('wakes');
  await seedWakes(s.b.ctx, RID);
  assert.deepEqual((await s.b.ctx.db.query('scheduleWakes').collect()).map(item => item.scheduleId), [ordinary.id]);
  assert.equal(await s.run('deleteSchedule', { exact, scheduleId: ID, expectedUpdatedAt: REVISION, botGeneration: 1 }), true);
  const since = Date.parse(REVISION);
  assert.deepEqual((await s.run('schedulesSince', { since }) as { gone: string[] }).gone, []);
  assert.deepEqual((await s.run('schedulesSince', { since, exact }) as { gone: string[] }).gone, [ID]);
  await assert.rejects(s.run('saveSchedule', { schedule: { ...ordinary, id: ID } }), /forbidden/);
  assert.deepEqual((await s.run('adoptSchedules', { runnerId: RID, schedules: [{ ...ordinary, id: ID }] }) as { held: { id: string }[] }).held.map(item => item.id), [ID]);
});

test('own-key scope, current primary and workspace epoch are checked before exact acceptance', async t => {
  const s = await setup(t);
  for (const args of [{ key: OTHER_KEY }, { key: OWNER }, { exact: { ...exact, workspaceId: 'missing' } }, { exact: { ...exact, epoch: 2 } }, { exact: { ...exact, startedAt: DUE } }]) {
    await assert.rejects(s.save(args), /forbidden/);
    await assert.rejects(s.run('schedules', { exact, ...args }), /forbidden/);
  }
  assert.deepEqual(await s.run('schedules'), []);
  await s.save();
  s.now(DUE);
  assert.deepEqual(await s.claim(), grant);
  await s.b.ctx.db.patch(s.workspace, { ownerRunnerId: OTHER, epoch: 2 });
  await assert.rejects(s.finish(), /forbidden/);
  await assert.rejects(s.claim(), /forbidden/);
  await s.b.ctx.db.patch(s.workspace, { ownerRunnerId: RID, epoch: 3 });
  const newOwner = { exact: { ...exact, epoch: 3 } };
  assert.equal(await s.claim(newOwner), false, 'a different epoch cannot take the old occurrence');
  assert.equal(await s.finish(newOwner), false, 'a different epoch cannot settle the old occurrence');
  await s.b.ctx.db.patch(s.workspace, { ownerRunnerId: RID, epoch: 1, transfer: { state: 'staged' } });
  await assert.rejects(s.finish(), /forbidden/);
  assert.equal(await s.run('requestScheduleRun', { scheduleId: ID, at: DUE }), false);
});

test('the revision fence serializes a schedule edit and an occurrence, and rejects off-grid intervals', async t => {
  const s = await setup(t);
  const every = { kind: 'every', everySeconds: 73 };
  await s.save({ schedule: { ...row, botTiming: every } });
  const newer = '2026-11-01T04:00:01.000Z';
  const edited = { ...row, botTiming: every, updatedAt: newer, text: 'edited' };
  s.advance(1_000);
  await s.save({ schedule: edited, expectedUpdatedAt: REVISION, botGeneration: 1 });
  await assert.rejects(s.save({ schedule: { ...edited, text: 'lost concurrent edit' }, expectedUpdatedAt: REVISION, botGeneration: 1 }), /conflict/);
  s.now(DUE);
  const next = new Date(Date.parse(DUE) + 73_000).toISOString();
  assert.equal(await s.claim({ choice: { ...choice, nextRunAt: next } }), false, 'old snapshot lost to edit');
  const current = { botGeneration: 2, expectUpdatedAt: newer };
  assert.equal(await s.claim({ ...current, choice: { ...choice, nextRunAt: new Date(Date.parse(next) + 1_000).toISOString() } }), false);
  assert.deepEqual(await s.claim({ ...current, choice: { ...choice, nextRunAt: next } }), { ...grant, nextRunAt: next, botGeneration: 2 });
  await assert.rejects(s.save({ schedule: { ...edited, updatedAt: DUE }, expectedUpdatedAt: newer, botGeneration: 2 }), /busy/);
  assert.equal(await s.finish(), false);
  assert.equal(await s.finish(current), true);
});

test('releasing a manual claim preserves the occurrence and does not unblock a removal', async t => {
  const s = await setup(t);
  await s.save();
  s.advance(1_000);
  const occurrenceAt = '2026-11-01T04:00:01.000Z';
  const manual = { runId: RUN_ID.replace('due:', 'manual:'), occurrenceAt, nextRunAt: DUE };
  const result = { ...manual, botGeneration: 1, kind: 'manual' };
  assert.equal(await s.claim({ kind: 'manual', choice: { ...manual, nextRunAt: NEXT } }), false);
  assert.deepEqual(await s.claim({ kind: 'manual', choice: manual }), result);
  const deleteArgs = { exact, scheduleId: ID, expectedUpdatedAt: REVISION, botGeneration: 1 };
  await s.run('releaseSchedule', { exact, scheduleId: ID, holder: 'laptop:attempt-1', ...revision, runId: manual.runId });
  await assert.rejects(s.run('deleteSchedule', deleteArgs), /busy/);
  assert.equal(await s.finish({ lastRun: { ...lastRun, at: occurrenceAt }, runId: manual.runId }), false, 'released lease is not valid');
  assert.deepEqual(await s.claim({ holder: 'laptop:attempt-2', choice: undefined }), result);
  assert.equal(await s.finish({ lastRun: { ...lastRun, at: occurrenceAt }, holder: 'laptop:attempt-2', runId: manual.runId }), true);
  const [stored] = await s.run('schedules', { exact }) as Record<string, unknown>[];
  assert.equal(stored.nextRunAt, DUE);
  assert.equal(await s.run('deleteSchedule', { ...deleteArgs, expectedUpdatedAt: stored.updatedAt, botGeneration: stored.botGeneration }), true);
  await assert.rejects(s.save(), /conflict/, 'delayed create cannot recreate the deleted exact schedule');
});

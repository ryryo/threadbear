import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { call, load, memoryBackend, outcome } from '../../helpers/convex-memory.ts';

const sync = load('sync');
const { sha256 } = load('lib') as { sha256: (value: string) => Promise<string> };
const OWNER = 'receipt-owner-key';
const KEY = 'receipt-runner-key';
const OTHER_KEY = 'other-runner-key';
const RID = 'laptop';
const WORKSPACE = 'receipt-workspace';
const ID = 'd694f295-ed8d-44de-be11-c1a0fea1c30f';
const OTHER_ID = 'b694f295-ed8d-44de-be11-c1a0fea1c30f';
const op = (n: number) => `a694f295-ed8d-44de-be11-c1a${String(n).padStart(9, '0')}`;
const START = '2026-11-01T04:00:00.000Z';
const EDIT = '2026-11-01T04:00:01.000Z';
const PAUSE = '2026-11-01T04:00:02.000Z';
const DUE = '2026-11-01T05:30:17.125Z';
const NEXT = '2026-11-02T06:30:17.125Z';
const exact = { version: 1, runnerId: RID, startedAt: START, workspaceId: WORKSPACE, epoch: 1 };
const timing = { kind: 'daily', time: '01:30:17.125', timeZone: 'America/New_York' };
const target = { kind: 'conversation', botId: 'a-bot', conversationId: 'a-conversation', threadId: 'a-thread' };
const schedule = { id: ID, runnerId: RID, title: 'Exact', text: 'Check in', whenText: 'Daily', paused: false, createdAt: START, updatedAt: START, nextRunAt: DUE, runs: 0, botTarget: target, botTiming: timing, botCeiling: 'ask' };
const base = { updatedAt: START, botGeneration: 1 };
const create = { action: 'create', schedule };
const edit = { action: 'edit', base, schedule: { ...schedule, title: 'Edited', updatedAt: EDIT } };
const pause = { action: 'pause', base: { updatedAt: EDIT, botGeneration: 2 }, scheduleId: ID, paused: true, updatedAt: PAUSE };
const remove = { action: 'delete', base: { updatedAt: PAUSE, botGeneration: 3 }, scheduleId: ID };

async function setup(t: TestContext) {
  t.mock.method(Date, 'now', () => now);
  let now = Date.parse(START);
  process.env.RUNNER_KEY = OWNER;
  delete process.env.RUNNER_KEY_NEXT;
  const b = memoryBackend();
  await b.ctx.db.insert('runnerKeys', { runnerId: RID, keyHash: await sha256(KEY) });
  await b.ctx.db.insert('runnerKeys', { runnerId: 'other', keyHash: await sha256(OTHER_KEY) });
  const runner = await b.ctx.db.insert('runners', { runnerId: RID, startedAt: START });
  const workspace = await b.ctx.db.insert('botWorkspaceOwners', { workspaceId: WORKSPACE, ownerRunnerId: RID, epoch: 1 });
  const rpc = (name: string, args: Record<string, unknown> = {}) => call(b.ctx, sync[name], { key: KEY, ...args });
  const submit = (operationId: string, intent: Record<string, unknown>, overrides = {}) => rpc('mutateExactScheduleWithReceipt', { exact, operationId, intent, ...overrides });
  const lookup = (operationId: string, overrides = {}) => rpc('exactScheduleMutationReceipt', { exact, scheduleId: ID, operationId, ...overrides });
  return { b, runner, workspace, rpc, submit, lookup, now: (at: string) => (now = Date.parse(at)) };
}

test('lost create/edit/pause/delete ACKs resolve by operation, not by the row or its absence', async t => {
  const s = await setup(t);
  assert.equal(await s.lookup(op(1)), null);
  const needsScrubbing = { action: 'create', schedule: { ...schedule, text: `token ghp_${'A'.repeat(36)}` } };
  assert.equal(await outcome(s.submit(op(1), needsScrubbing)), 'badArgs');
  assert.equal(await s.lookup(op(1)), null, 'never fingerprint scrub-changing input');
  await s.submit(op(1), create); // discard the ACK
  const saved = await s.lookup(op(1));
  assert.deepEqual(saved, { operationId: op(1), scheduleId: ID, action: 'create', result: base, current: { ...schedule, botGeneration: 1 } });
  assert.deepEqual(await s.submit(op(1), { schedule: { ...schedule, botTarget: { threadId: 'a-thread', conversationId: 'a-conversation', botId: 'a-bot', kind: 'conversation' } }, action: 'create' }), saved);
  assert.equal(await s.lookup(op(1), { scheduleId: OTHER_ID }), null);
  assert.equal(await outcome(s.submit(op(1), { action: 'create', schedule: { ...schedule, id: OTHER_ID } })), 'conflict');
  assert.equal(await outcome(s.submit(op(1), { action: 'create', schedule: { ...schedule, botTarget: { ...target, conversationId: 'a-sibling' } } })), 'conflict');
  s.now(DUE);
  await s.submit(op(2), edit); // unchanged timing retains the already due UTC slot
  assert.equal(await outcome(s.submit(op(3), { ...edit, schedule: { ...edit.schedule, title: 'Lost race' } })), 'conflict');
  assert.equal(await s.lookup(op(3)), null);
  await s.submit(op(4), pause);
  const replay = await s.submit(op(1), create); // old future-slot check must not run on replay
  assert.deepEqual(replay.result, base);
  assert.equal(replay.current.title, 'Edited');
  assert.equal(replay.current.botGeneration, 3);
  assert.equal(replay.current.paused, true);
  assert.equal(replay.current.nextRunAt, DUE);
  assert.deepEqual(await s.submit(op(2), edit), await s.lookup(op(2)));
  assert.deepEqual(await s.submit(op(4), pause), await s.lookup(op(4)));
  assert.equal(await outcome(s.submit(op(5), { ...remove, base })), 'conflict');
  await s.submit(op(6), remove);
  assert.deepEqual(await s.submit(op(6), remove), { operationId: op(6), scheduleId: ID, action: 'delete', result: remove.base, current: null });
  assert.equal((await s.lookup(op(1))).current, null);
  assert.equal(await s.lookup(op(5)), null, 'a missing schedule is not proof of this delete');
  assert.equal(await outcome(s.submit(op(7), create)), 'conflict');
  assert.equal(await outcome(s.submit(op(8), edit)), 'conflict', 'an unmatched edit cannot insert');
  assert.deepEqual(s.b.rows('schedules'), []);
  assert.equal(s.b.rows('botScheduleMutationReceipts').length, 4);
});

test('receipt lookup and replay authenticate the current process and workspace epoch first', async t => {
  const s = await setup(t);
  await s.submit(op(1), create);
  await s.b.ctx.db.insert('botWorkspaceOwners', { workspaceId: 'sibling', ownerRunnerId: RID, epoch: 1 });
  assert.equal(await s.lookup(op(1), { exact: { ...exact, workspaceId: 'sibling' } }), null);
  assert.equal(await outcome(s.submit(op(2), edit, { exact: { ...exact, workspaceId: 'sibling' } })), 'conflict');
  for (const overrides of [{ key: OWNER }, { key: OTHER_KEY }, { exact: { ...exact, startedAt: EDIT } }, { exact: { ...exact, epoch: 2 } }]) {
    assert.equal(await outcome(s.lookup(op(1), overrides)), 'forbidden');
    assert.equal(await outcome(s.submit(op(1), create, overrides)), 'forbidden');
  }
  await s.b.ctx.db.patch(s.runner, { startedAt: EDIT });
  assert.equal(await outcome(s.lookup(op(1))), 'forbidden');
  assert.equal(await outcome(s.submit(op(1), create)), 'forbidden');
  const primary = { exact: { ...exact, startedAt: EDIT } };
  assert.deepEqual(await s.submit(op(1), create, primary), await s.lookup(op(1), primary));
  await s.b.ctx.db.patch(s.runner, { draining: true });
  assert.equal(await outcome(s.lookup(op(1), primary)), 'forbidden');
  await s.b.ctx.db.patch(s.runner, { draining: false, box: true });
  assert.equal(await outcome(s.submit(op(1), create, primary)), 'forbidden');
  await s.b.ctx.db.patch(s.runner, { box: false });
  await s.b.ctx.db.patch(s.workspace, { transfer: { state: 'staged' } });
  assert.equal(await outcome(s.lookup(op(1), primary)), 'forbidden');
  await s.b.ctx.db.patch(s.workspace, { transfer: undefined, epoch: 2 });
  const epoch2 = { exact: { ...primary.exact, epoch: 2 } };
  assert.equal(await s.lookup(op(1), epoch2), null);
  assert.equal(await outcome(s.submit(op(2), edit, epoch2)), 'conflict');
});

test('only inert receipt rows can be edited, paused or deleted; API 113 and legacy transport are unchanged', async t => {
  const s = await setup(t);
  const classic = { ...schedule, id: OTHER_ID };
  assert.equal(await s.rpc('saveSchedule', { exact, schedule: classic }), null);
  const classicDelete = { action: 'delete', base, scheduleId: OTHER_ID };
  const claim = { exact, runnerId: RID, scheduleId: ID, kind: 'due', expect: DUE, holder: 'laptop:123', botGeneration: 1, expectUpdatedAt: START,
    choice: { runId: `due:${op(80)}`, occurrenceAt: DUE, nextRunAt: NEXT } };
  assert.equal(await outcome(s.submit(op(1), classicDelete)), 'conflict');
  await s.submit(op(2), create);
  assert.deepEqual(s.b.rows('schedules').map(r => r.id), [OTHER_ID], 'phone lookup, owner audit and workspace moves all read the live schedules table');
  s.now(DUE);
  assert.deepEqual(await s.rpc('schedules'), []);
  assert.deepEqual((await s.rpc('schedules', { exact })).map((r: { id: string }) => r.id), [OTHER_ID]);
  assert.deepEqual((await s.rpc('schedulesSince', { exact, since: Date.parse(START) })).rows.map((r: { id: string }) => r.id), [OTHER_ID]);
  assert.equal(await s.rpc('claimSchedule', claim), false);
  assert.equal(await s.rpc('claimSchedule', { ...claim, kind: 'manual', choice: { ...claim.choice, runId: `manual:${op(80)}`, nextRunAt: DUE } }), false);
  assert.equal(await s.rpc('deleteSchedule', { exact, scheduleId: ID, expectedUpdatedAt: START, botGeneration: 1 }), false);
  assert.equal(await outcome(s.rpc('saveSchedule', { exact, schedule: edit.schedule, expectedUpdatedAt: START, botGeneration: 1 })), 'conflict');
  assert.equal(await outcome(s.rpc('saveSchedule', { exact, schedule: { ...schedule, nextRunAt: NEXT } })), 'conflict', 'the parked ID is reserved even without a live row');
  assert.equal(await s.rpc('requestScheduleRun', { scheduleId: ID, at: DUE }), false);
  assert.deepEqual(s.b.rows('scheduleWakes'), []);
  assert.notEqual(await s.rpc('claimSchedule', { ...claim, scheduleId: OTHER_ID }), false);
  assert.equal(await outcome(s.submit(op(1), classicDelete)), 'conflict', 'claim wins on classic row');
  await s.rpc('scheduleRan', { exact, scheduleId: OTHER_ID, holder: claim.holder, botGeneration: 1, expectUpdatedAt: START, runId: claim.choice.runId, lastRun: { at: DUE, outcome: 'sent' }, sent: true });
  assert.equal(await outcome(s.submit(op(1), { ...classicDelete, base: { updatedAt: DUE, botGeneration: 2 } })), 'conflict', 'Convex finish cannot prove target withdrawal');
  await s.submit(op(3), { action: 'delete', base, scheduleId: ID });
  assert.deepEqual((await s.rpc('schedulesSince', { exact, since: Date.parse(START) })).gone, []);
  assert.equal(await outcome(s.rpc('saveSchedule', { exact, schedule: { ...schedule, nextRunAt: NEXT } })), 'conflict');
  const { botTiming: _timing, ...legacy } = schedule;
  assert.equal(await outcome(s.rpc('saveSchedule', { schedule: legacy })), 'forbidden');
  assert.deepEqual(await s.rpc('adoptSchedules', { runnerId: RID, schedules: [legacy] }).then(x => x.held.map((r: { id: string }) => r.id)), [ID]);
  const { runnerId: _runner, botTarget: _target, botCeiling: _ceiling, ...mirror } = legacy;
  await s.rpc('setSchedules', { key: OWNER, runnerId: 'unkeyed', schedules: [mirror] });
  assert.deepEqual(s.b.rows('schedules').map(r => r.id), [OTHER_ID]);
});

test('timing edits cannot rephase an equivalent rule; resuming keeps an interval on its UTC grid', async t => {
  const s = await setup(t);
  await s.submit(op(1), create);
  const equivalent = { ...edit.schedule, botTiming: { ...timing, timeZone: 'US/Eastern' } };
  assert.equal(await outcome(s.submit(op(2), { ...edit, schedule: { ...equivalent, nextRunAt: NEXT } })), 'badArgs');
  const changed = await s.submit(op(2), { ...edit, schedule: equivalent });
  assert.deepEqual(changed.current.botTiming, timing);
  const every = { kind: 'every', everySeconds: 73 };
  const everySchedule = { ...schedule, id: OTHER_ID, botTiming: every };
  await s.submit(op(3), { action: 'create', schedule: everySchedule });
  await s.submit(op(4), { ...pause, base, scheduleId: OTHER_ID, updatedAt: EDIT });
  s.now(DUE);
  const next = new Date(Date.parse(DUE) + 73_000).toISOString();
  const resume = { ...pause, scheduleId: OTHER_ID, paused: false, nextRunAt: next };
  assert.equal(await outcome(s.submit(op(5), { ...resume, nextRunAt: NEXT })), 'badArgs');
  const resumed = await s.submit(op(5), resume);
  assert.equal(resumed.current.nextRunAt, next);
  assert.equal(resumed.current.paused, false);
  assert.deepEqual(resumed.current.botTiming, every);
});

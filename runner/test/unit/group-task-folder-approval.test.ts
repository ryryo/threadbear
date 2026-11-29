import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeClock } from '../../src/clock.ts';
import { RunnerClient } from '../../src/client.ts';
import { nullLogger } from '../../src/log.ts';
import type { EventBody } from '../../src/protocol.ts';
import { RpcServer } from '../../src/rpc.ts';
import { threadKey } from '../../src/rpc-auth.ts';
import { CallerGate } from '../../src/rpc-gate.ts';
import * as approvals from '../../src/runner/approvals.ts';
import type { GroupTaskFolderApprovalInput } from '../../src/runner/approvals.ts';
import type { PendingApproval, Runner, ThreadState } from '../../src/runner.ts';
import { makeHarness } from '../helpers/fakes.ts';

const { approvalsPart, GROUP_TASK_FOLDER_APPROVAL } = approvals;

const details = {
  title: 'Synthetic task with /synthetic/title-alias',
  brief: 'Full synthetic brief.\nSecond line with /synthetic/brief-alias',
  cwd: '/synthetic/root/final ',
  parentCwd: '/synthetic/previous',
  groupFolder: { cwd: '/synthetic/root', confined: true },
  permissionMode: 'ask',
} as const;

function fixture() {
  const clock = new FakeClock();
  const turn = { turnId: 'turn-one', interruptRequested: false };
  const rec = { id: 'thread-one', cwd: details.parentCwd, status: 'running', pendingApprovals: [] as string[] };
  const rt = { turn, generation: 1, approvals: new Map<string, PendingApproval>(), tasks: [] };
  const st = { rec, rt } as unknown as ThreadState;
  const threads = new Map([[rec.id, st]]);
  const events: EventBody[] = [];
  const flags = { condition: true, available: true, selected: true };
  const runner = {
    ...approvalsPart, threads, clock,
    mustGet: () => st,
    appCanAllow: () => { throw new Error('Recent app history is not native authority'); },
    emit: (_st: ThreadState, body: EventBody) => {
      events.push(structuredClone(body));
      return { ...body, seq: events.length };
    },
    isoNow: () => new Date(clock.now()).toISOString(),
    markDirty: () => {},
  } as unknown as Runner;
  const req: GroupTaskFolderApprovalInput = {
    ...details, turnId: turn.turnId,
    canPresent: () => flags.available, current: () => flags.condition,
  };
  const access = { connection: Symbol('native'), selectionId: 'selection-one', current: () => flags.selected };
  const start = (input = req) => runner.requestGroupTaskFolderApproval(rec.id, input);
  const key = () => {
    const approvalId = rec.pendingApprovals.at(-1);
    assert.ok(approvalId);
    return { threadId: rec.id, turnId: turn.turnId, approvalId };
  };
  return { runner, clock, rec, rt, threads, st, events, flags, req, access, start, key };
}

const refused = /approval is unavailable/i;

test('only a subscribed owning desktop can read the Group Task card and allow it through RPC', async t => {
  const h = makeHarness();
  const { thread, turnId } = h.runner.create({ text: 'Start the fixture.', accountId: 'claude-3' });
  h.adapter.last.init();
  const token = 'synthetic-group-task-folder-owner';
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner,
    gate: new CallerGate({ runner: h.runner }), log: nullLogger });
  const clients: RunnerClient[] = [];
  t.after(async () => {
    clients.forEach(client => client.close());
    await server.close();
    await h.runner.shutdown();
  });
  const { port } = await server.listen();
  const connect = async (name: string, threadId?: string, supported = true) => {
    const client = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, threadId ? threadKey(token, threadId) : token, { threadId });
    clients.push(client);
    await client.call('hello', { client: name, groupTaskFolderApproval: supported });
    return client;
  };
  const old = await connect('threadbear-desktop', undefined, false);
  assert.equal(server.groupTaskFolderApprovalDesktop(), false);
  const owner = await connect('threadbear-desktop');
  const other = await connect('threadbear-desktop');
  const browser = await connect('threadbear-website');
  const limited = await connect('threadbear-desktop', thread.id);
  const answer = h.runner.requestGroupTaskFolderApproval(thread.id, {
    ...details, turnId, canPresent: () => server.groupTaskFolderApprovalDesktop(), current: () => true,
  });
  const card = h.events(thread.id).find(event => event.type === 'approval.requested' && event.name === GROUP_TASK_FOLDER_APPROVAL);
  assert.ok(card && card.approvalId);
  const view = { threadId: thread.id, approvalId: card.approvalId };
  const read = (client: RunnerClient) => client.call<{ receipt: string; input: unknown }>('bots.groups.taskFolderApproval', { ...view, action: 'read' });
  const allow = (client: RunnerClient, receipt: string) =>
    client.call('bots.groups.taskFolderApproval', { ...view, action: 'respond', decision: 'allow', receipt });
  await assert.rejects(read(owner), /owning Threadbear desktop/i);
  for (const client of [owner, other, old, browser, limited]) {
    const history = await client.call('threads.subscribe', { threadId: thread.id });
    assert.doesNotMatch(JSON.stringify(history), /synthetic\/(root|previous|title-alias|brief-alias)/);
  }
  await assert.rejects(read(browser), /owning Threadbear desktop/i);
  await assert.rejects(read(old), /owning Threadbear desktop/i);
  await assert.rejects(read(limited));
  const first = await read(owner);
  assert.deepEqual(first.input, details);
  await assert.rejects(allow(other, first.receipt));
  await assert.rejects(owner.call('approvals.respond', { ...view, decision: 'allow' }));
  await owner.call('bots.groups.taskFolderApproval', { ...view, action: 'close', receipt: first.receipt });
  await assert.rejects(allow(owner, first.receipt), /read this Group Task folder approval again/i);
  const beforeUnsubscribe = await read(owner);
  await owner.call('threads.unsubscribe', { threadId: thread.id });
  await owner.call('threads.subscribe', { threadId: thread.id });
  await assert.rejects(allow(owner, beforeUnsubscribe.receipt));
  const latest = await read(owner);
  await owner.call('bots.groups.taskFolderApproval', { ...view, action: 'close', receipt: beforeUnsubscribe.receipt });
  const sibling = h.runner.requestGroupTaskFolderApproval(thread.id, {
    ...details, cwd: '/synthetic/another-task', turnId, canPresent: () => true, current: () => true,
  });
  const siblingId = h.events(thread.id).findLast(event => event.type === 'approval.requested')?.approvalId;
  assert.ok(siblingId && siblingId !== card.approvalId);
  const siblingView = { threadId: thread.id, approvalId: siblingId };
  const siblingCard = await owner.call<{ receipt: string; input: { cwd: string } }>('bots.groups.taskFolderApproval', {
    ...siblingView, action: 'read',
  });
  assert.equal(siblingCard.input.cwd, '/synthetic/another-task');
  await allow(owner, latest.receipt);
  assert.deepEqual(await answer, { decision: 'allow' });
  await assert.rejects(allow(owner, latest.receipt));
  await owner.call('bots.groups.taskFolderApproval', { ...siblingView, action: 'respond', receipt: siblingCard.receipt, decision: 'allow' });
  assert.deepEqual(await sibling, { decision: 'allow' });
});

test('Group Task approval persists a fixed, deny-only placeholder and generic clients cannot allow it', async () => {
  const f = fixture();
  const answer = f.start();
  const { approvalId, threadId } = f.key();
  assert.deepEqual(f.events, [{ type: 'approval.requested', name: GROUP_TASK_FOLDER_APPROVAL,
    title: 'Review the Group Task working directory on the owning desktop.', approvalId, input: {}, options: ['deny'] }]);
  const pending = f.rt.approvals.get(approvalId);
  assert.ok(pending?.kind === 'tool' && pending.main && pending.macOnly);
  assert.equal(pending.fullAllows, undefined);
  assert.equal(pending.itemId, undefined);
  assert.equal(pending.queued, undefined);
  for (const remote of [true, false, undefined]) {
    for (const decision of ['allow', 'allowAlways', 'answered'] as const) {
      assert.throws(() => f.runner.respondApproval({ approvalId, threadId, decision, remote }), refused);
    }
  }
  f.runner.respondApproval({ approvalId, threadId, decision: 'deny', remote: true, message: details.cwd });
  assert.deepEqual(await answer, { decision: 'deny' });
  assert.deepEqual(f.events.at(-1), { type: 'approval.resolved', approvalId, decision: 'deny' });
  assert.equal(f.clock.pending(), 0);
});

test('only the exact live native selection that read the whole card can allow it once', async () => {
  const f = fixture();
  const answer = f.start();
  const key = f.key();
  const read = (at = key, access = f.access) => f.runner.readGroupTaskFolderApproval(at, access);
  const allow = (receipt: string, access = f.access) => f.runner.respondGroupTaskFolderApproval({ ...key, decision: 'allow', receipt }, access);
  for (const field of ['threadId', 'turnId', 'approvalId'] as const) {
    assert.throws(() => read({ ...key, [field]: 'other' }), refused);
  }
  assert.throws(() => read(key, { ...f.access, current: () => false }), refused);
  assert.throws(() => allow('never-read'), refused);
  const first = read();
  assert.deepEqual(first.details, details);
  const { receipt } = read();
  assert.notEqual(receipt, first.receipt);
  assert.throws(() => allow(first.receipt), refused);
  assert.throws(() => allow(receipt, { ...f.access, connection: Symbol('different') }), refused);
  assert.throws(() => allow(receipt, { ...f.access, selectionId: 'new-selection' }), refused);
  assert.throws(() => allow(receipt, { ...f.access, current: () => false }), refused);
  assert.deepEqual(allow(receipt), {});
  assert.deepEqual(await answer, { decision: 'allow' });
  assert.throws(() => allow(receipt), refused);
  assert.deepEqual(f.events.at(-1), { type: 'approval.resolved', approvalId: key.approvalId, decision: 'allow' });
  assert.equal(f.clock.pending(), 0);
});

test('no native approver refuses without creating a pending card or exposing details', async () => {
  const f = fixture();
  f.runner.appCanAllow = () => true;
  f.flags.available = false;
  const answer = await f.start({ ...f.req, canPresent: () => { throw new Error(details.cwd); } });
  assert.deepEqual(answer, { decision: 'deny', noApp: true });
  assert.deepEqual(await f.start(), answer);
  assert.deepEqual(f.events, []);
  assert.deepEqual(f.rec.pendingApprovals, []);
});

test('cancel, expiry, turn or owner loss, and restart cannot reuse a read', async () => {
  for (const lose of ['cancel', 'expiry', 'turn', 'generation', 'condition', 'selection', 'restart'] as const) {
    const f = fixture();
    const signal = new AbortController();
    const answer = f.start({ ...f.req, signal: signal.signal });
    const key = f.key();
    const { receipt } = f.runner.readGroupTaskFolderApproval(key, f.access);
    const allow = () => f.runner.respondGroupTaskFolderApproval({ ...key, decision: 'allow', receipt }, f.access);
    if (lose === 'cancel') signal.abort(details.cwd);
    if (lose === 'expiry') f.clock.advance(5 * 60_000);
    if (lose === 'turn') f.rt.turn = { ...f.rt.turn };
    if (lose === 'generation') f.rt.generation++;
    if (lose === 'condition') f.flags.condition = false;
    if (lose === 'selection') f.flags.selected = false;
    if (lose === 'restart') f.threads.set(key.threadId, { ...f.st, rt: { ...f.st.rt, approvals: new Map() } });
    assert.throws(allow, refused, lose);
    f.clock.advance(5 * 60_000);
    assert.deepEqual(await answer, { decision: 'expired' }, lose);
    const persisted = JSON.stringify(f.events);
    assert.ok(!persisted.includes('/synthetic/'), lose);
    assert.ok(!persisted.includes(receipt), lose);
  }
});

test('the receipt selection is checked again when the waiting caller takes consent', async () => {
  const f = fixture();
  const answer = f.start();
  const key = f.key();
  const { receipt } = f.runner.readGroupTaskFolderApproval(key, f.access);
  f.runner.respondGroupTaskFolderApproval({ ...key, decision: 'allow', receipt }, { ...f.access, current: () => true });
  // Losing the original selection after responding but before the awaiting tool resumes.
  f.flags.selected = false;
  assert.deepEqual(await answer, { decision: 'expired' });
});

test('ordinary approvals still accept a generic allow', async () => {
  const f = fixture();
  f.runner.appCanAllow = () => true;
  const answer = f.runner.agentApprovalCard(f.st, { name: 'synthetic_tool', title: 'Synthetic card', input: {} });
  const { approvalId, threadId } = f.key();
  assert.deepEqual(f.runner.respondApproval({ threadId, approvalId, decision: 'allow' }), {});
  assert.equal((await answer).decision, 'allow');
});

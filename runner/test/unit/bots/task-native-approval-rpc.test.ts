import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { RunnerClient } from '../../../src/client.ts';
import { nullLogger } from '../../../src/log.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { threadKey } from '../../../src/rpc-auth.ts';
import { CallerGate } from '../../../src/rpc-gate.ts';
import { makeHarness } from '../../helpers/fakes.ts';
import { TaskApprovalSelections } from '../../../src/bots/profile-panel/task-approval-selection.ts';

test('native Task approvals use the authorized local desktop connection and close its own selection', async t => {
  const h = makeHarness();
  const token = 'isolated-task-approval-owner';
  const source = h.runner.makeThread({ text: '', worktree: false }).st.rec.id;
  const owners: symbol[] = [];
  const disconnected: symbol[] = [];
  const panel = {
    open: async () => ({ id: 'unused', url: 'unused' }),
    close: () => ({}),
    taskApprovals(params: Record<string, unknown>, connected: () => boolean, owner: symbol) {
      assert.equal(connected(), true);
      assert.equal(params.action, 'select');
      owners.push(owner);
      return { selectionId: String(owners.length) };
    },
    disconnectSchedule: (owner: symbol) => { disconnected.push(owner); },
  };
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger,
    gate: new CallerGate({ runner: h.runner }), botProfilePanel: panel });
  const { port } = await server.listen();
  const clients: RunnerClient[] = [];
  t.after(async () => {
    clients.forEach(client => client.close());
    await server.close();
    await h.runner.shutdown();
  });
  const connect = async (name: string, threadId?: string) => {
    const client = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, threadId ? threadKey(token, threadId) : token, { threadId });
    clients.push(client);
    await client.call('hello', { client: name });
    return client;
  };
  const params = { action: 'select', target: { kind: 'group', groupId: source } };
  const select = (client: RunnerClient) => client.call('bots.taskApprovals', params);
  await assert.rejects(select(await connect('paired-device')), /local Threadbear/i);
  await assert.rejects(select(await connect('threadbear-desktop', source)), /only the owner/i);
  const first = await connect('threadbear-desktop');
  const second = await connect('threadbear-desktop');
  assert.deepEqual(await select(first), { selectionId: '1' });
  assert.deepEqual(await select(second), { selectionId: '2' });
  assert.deepEqual(await select(first), { selectionId: '3' });
  assert.equal(owners[0], owners[2]);
  assert.notEqual(owners[0], owners[1]);
  await first.call('hello', { client: 'paired-device' });
  assert.deepEqual(disconnected, [owners[0]]);
  await assert.rejects(select(first), /local Threadbear/i);
});

test('the native selection expires on replacement, ownership change and disconnect', () => {
  const target = { kind: 'group', groupId: randomUUID() };
  let owned = true;
  let replies = 0;
  const caller = Symbol('first connection');
  const other = Symbol('other connection');
  const selections = new TaskApprovalSelections((scope, connected) => ({
    current: () => connected() && owned && scope.kind === 'group' && scope.groupId === target.groupId,
    read: current => { assert.ok(current()); return ['active']; },
    inspect: current => { assert.ok(current()); return { cards: [], prompts: [] }; },
    open: (taskId, current) => { assert.ok(current()); return { threadId: taskId }; },
    respond: (_input, current) => { assert.ok(current()); return ++replies; },
  }));
  const connected = () => true;
  const select = (connection: symbol) =>
    selections.handle({ action: 'select', target }, connected, connection) as { selectionId: string };
  const act = (receipt: { selectionId: string }, action: 'read' | 'clear', connection: symbol) =>
    selections.handle({ action, ...receipt }, connected, connection);
  const first = select(caller);
  const second = select(other);
  assert.throws(() => act(first, 'read', other), /Reopen/);
  assert.deepEqual(act(second, 'read', other), ['active']);
  const replacement = select(caller);
  assert.throws(() => act(first, 'clear', caller), /Reopen/);
  assert.throws(() => act(first, 'read', caller), /Reopen/);
  assert.throws(() => selections.handle({ action: 'open', ...first, taskId: randomUUID() }, connected, caller), /Reopen/);
  assert.throws(() => selections.handle({ action: 'open', ...replacement, taskId: randomUUID(), executionThreadId: randomUUID() }, connected, caller), /Choose/);
  const respond = { action: 'respond', ...replacement, taskId: randomUUID(), executionThreadId: randomUUID(),
    approvalId: randomUUID(), decision: 'allow' };
  assert.throws(() => selections.handle({ ...respond, decision: 'allowAlways' }, connected, caller), /Choose/);
  assert.equal(selections.handle(respond, connected, caller), 1);
  owned = false;
  assert.throws(() => selections.handle(respond, connected, caller), /Reopen/);
  assert.equal(replies, 1);
  owned = true;
  selections.disconnect(caller);
  assert.throws(() => act(replacement, 'read', caller), /Reopen/);
  assert.deepEqual(act(second, 'read', other), ['active']);
});

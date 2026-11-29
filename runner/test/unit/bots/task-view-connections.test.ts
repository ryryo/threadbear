import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { RunnerClient } from '../../../src/client.ts';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { bindTaskView } from '../../../src/bots/profile-panel/task-view.ts';
import { TaskJournal } from '../../../src/bots/task-journal.ts';
import { BotTaskThreads } from '../../../src/bots/task-threads.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { nullLogger } from '../../../src/log.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { threadKey } from '../../../src/rpc-auth.ts';
import { CallerGate } from '../../../src/rpc-gate.ts';
import { makeHarness } from '../../helpers/fakes.ts';

type Lease = { id: string; url: string };

test('Owner Task views expose one DM and only its Reader; closing one connection cannot revoke another', async t => {
  const h = makeHarness();
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const a = repo.create({ name: 'Editor' });
  const conversations = new BotConversations(h.runner, repo, root);
  const origins = ['First', 'Second'].map(label => conversations.create(a.id, label));
  const journal = new TaskJournal(root, atomicWriteFileSync, () => {});
  let owner = true;
  const tasks = new BotTaskThreads({ runner: h.runner, repo, journal, owns: () => owner, parent: () => undefined });
  const [first, canary] = origins.map((source, index) => {
    const label = index ? 'Unaffiliated DM CANARY' : 'Visible Task answer';
    const task = journal.reserve({ botId: a.id, sourceThreadId: source.threadId, sourceConversationId: source.id,
      title: label, brief: label, operationId: String(index) }, h.runner.isoNow());
    const st = h.runner.makeThread({ text: '', title: label, worktree: false }, {
      id: task.threadId, sessionId: task.nativeSessionId, botLink: { botId: a.id, conversationId: task.id, taskId: task.id },
    }).st;
    const turnId = `bot-task-input:${task.id}`;
    h.runner.emit(st, { type: 'user.message', text: label, images: [], botInput: { id: turnId, conversationId: task.id,
      source: { kind: 'thread', threadId: source.threadId }, task: { id: task.id, role: 'work' } } }, turnId);
    h.runner.emit(st, { type: 'assistant.text', itemId: 'answer', text: label }, turnId);
    return task;
  });
  const runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'runner', enabled: () => true,
    guarded: () => true, owns: () => owner });
  t.mock.method(runtime, 'tasksAvailable', () => owner);
  t.mock.method(runtime, 'tasks', () => tasks);
  const token = 'isolated-task-view-owner';
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger,
    gate: new CallerGate({ runner: h.runner }), botProfilePanel: runtime.profilePanelControl() });
  const connections: RunnerClient[] = [];
  t.after(async () => {
    connections.forEach(client => client.close());
    await server.close();
    await h.runner.shutdown();
  });
  const { port } = await server.listen();
  const connect = async (threadId?: string) => {
    const client = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, threadId ? threadKey(token, threadId) : token, { threadId });
    connections.push(client);
    await client.call('hello', { client: 'threadbear-desktop' });
    return client;
  };
  const open = (client: RunnerClient, index: number) => client.call<Lease>('bots.profilePanel.open', { taskTarget: {
    kind: 'conversation', botId: a.id, conversationId: origins[index].id, threadId: origins[index].threadId,
  } });
  const post = (lease: Lease, suffix: string, input: object = {}, origin?: string) => {
    const { origin: base } = new URL(lease.url);
    return fetch(base + '/api/task-view' + suffix, { method: 'POST', body: JSON.stringify(input),
      headers: { Origin: origin ?? base, 'Content-Type': 'application/json', 'X-Threadbear-Profile': lease.id } });
  };
  const left = await connect();
  const right = await connect();
  const limited = await connect(origins[0].threadId);
  await assert.rejects(open(limited, 0), /only the owner/i);
  const visible = await open(left, 0);
  const hidden = await open(right, 1);
  assert.match(await (await post(visible, '')).text(), /Visible Task answer/);
  assert.doesNotMatch(await (await post(visible, '')).text(), /CANARY|nativeSessionId|sourceThreadId/);
  assert.match(await (await post(visible, '/read', { taskId: first.id })).text(), /Visible Task answer/);
  const foreign = await post(visible, '/read', { taskId: canary.id });
  assert.equal(foreign.status, 403);
  assert.doesNotMatch(await foreign.text(), /CANARY/);
  assert.match(await (await post(hidden, '/read', { taskId: canary.id })).text(), /CANARY/);
  assert.equal((await post(visible, '', {}, 'http://foreign.invalid')).status, 403);
  const st = h.runner.threads.get(first.threadId);
  assert.ok(st?.rec.botLink);
  st.rec.botLink.groupId = randomUUID();
  const longText = '次の作業を続けてください。'.repeat(100);
  const followup = { taskId: first.id, text: longText, operationId: randomUUID() };
  assert.equal((await post(visible, '/read', { taskId: first.id })).status, 403);
  assert.equal((await post(visible, '/send', followup)).status, 403);
  assert.equal((await post(visible, '/stop', { taskId: first.id, expectedRevision: first.revision })).status, 403);
  assert.equal(journal.get(first.id).state.status, 'reserved');
  delete st.rec.botLink.groupId;
  const send = t.mock.method(tasks, 'send', () => ({ turnId: 'accepted-followup' }));
  const sent = await post(visible, '/send', followup);
  assert.equal(sent.status, 200);
  assert.deepEqual(send.mock.calls[0].arguments, [first.id, longText, followup.operationId]);
  send.mock.restore();
  assert.equal((await post(visible, '/stop', { taskId: canary.id, expectedRevision: canary.revision })).status, 403);
  assert.equal(journal.get(canary.id).state.status, 'reserved');
  assert.equal((await post(visible, '/stop', { taskId: first.id, expectedRevision: first.revision + 1 })).status, 409);
  assert.equal(journal.get(first.id).state.status, 'reserved');
  const stopped = await post(visible, '/stop', { taskId: first.id, expectedRevision: first.revision });
  assert.equal(stopped.status, 200);
  assert.deepEqual(await stopped.json(), { stopped: true, saved: true });
  assert.equal(journal.get(first.id).state.status, 'stopped');
  await right.call('bots.profilePanel.close', { id: visible.id });
  assert.equal((await post(visible, '')).status, 200);
  const reopened = await open(left, 0);
  assert.equal((await post(visible, '')).status, 403);
  assert.equal((await post(reopened, '')).status, 200);
  await left.call('bots.profilePanel.close', { id: reopened.id });
  assert.equal((await post(reopened, '')).status, 403);
  assert.equal((await post(reopened, '/read', { taskId: first.id })).status, 403);
  assert.equal((await post(reopened, '/send', followup)).status, 403);
  assert.equal((await post(reopened, '/stop', { taskId: first.id, expectedRevision: first.revision })).status, 403);
  const reconnected = await open(left, 0);
  right.close();
  owner = false;
  assert.equal((await post(reconnected, '/read', { taskId: first.id })).status, 403);
});

test('Group Task view includes older rounds of current members and excludes another Group for the same Bot', async t => {
  const h = makeHarness();
  t.after(() => h.runner.shutdown());
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const admin = repo.create({ name: 'Owner' });
  const writer = repo.create({ name: 'Writer' });
  const groups = new BotGroups({ runner: h.runner, owns: () => true, store: new GroupStore(root, repo, () => {}) });
  const journal = new TaskJournal(root, atomicWriteFileSync, () => {});
  const tasks = new BotTaskThreads({ runner: h.runner, repo, journal, owns: () => true, parent: () => undefined });
  const place = (title: string) => {
    const group = groups.create({ title, adminId: admin.id, teamId: repo.workspaceId(), memberIds: [admin.id, writer.id] });
    const link = { id: randomUUID(), threadId: randomUUID(), sessionId: randomUUID() };
    h.runner.makeThread({ text: '', title, worktree: false }, { id: link.threadId, sessionId: link.sessionId,
      botLink: { botId: writer.id, conversationId: link.id, groupId: group.id } });
    groups.store.change(group.id, book => { book.threads[writer.id] = link; });
    journal.reserve({ botId: writer.id, sourceThreadId: link.threadId, sourceConversationId: link.id, title,
      operationId: randomUUID(), brief: title, group: { groupId: group.id, roundId: randomUUID(), callId: randomUUID() } }, h.runner.isoNow());
    return group;
  };
  const alpha = place('Earlier Task');
  const beta = place('Sibling Group CANARY');
  const view = (groupId: string) => bindTaskView({ target: { kind: 'group', groupId }, tasks, groups: () => groups, repo, runner: h.runner });
  assert.match(JSON.stringify(view(alpha.id).view()), /Earlier Task/);
  assert.doesNotMatch(JSON.stringify(view(alpha.id).view()), /CANARY/);
  assert.match(JSON.stringify(view(beta.id).view()), /CANARY/);
  await groups.update(alpha.id, alpha.revision, { memberIds: [admin.id] });
  assert.doesNotMatch(JSON.stringify(view(alpha.id).view()), /Earlier Task/);
  assert.match(JSON.stringify(view(beta.id).view()), /CANARY/);
});

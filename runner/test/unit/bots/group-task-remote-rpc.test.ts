import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { RunnerClient } from '../../../src/client.ts';
import { nullLogger } from '../../../src/log.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { botTaskMethods } from '../../../src/bots/task-rpc.ts';
import type { BotTaskThreads } from '../../../src/bots/task-threads.ts';
import type { PersistedEvent } from '../../../src/protocol.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';
import { patiently } from '../../helpers/patience.ts';

for (const source of ['saved folder', 'same-folder native approval']) test(`a Group Task with ${source} keeps approval details on its desktop across live and replay RPCs`, async t => {
  const h = makeHarness();
  const taskId = randomUUID();
  const botId = randomUUID();
  const sourceId = randomUUID();
  const cwd = tmpDir('group-rpc-work-folder-');
  const trusted = h.runner.makeThread({ title: 'private-task-canary', text: '', cwd, worktree: false },
    { id: randomUUID(), sessionId: randomUUID(), botLink: { botId, conversationId: taskId, taskId },
      ...(source === 'saved folder' ? { trustedTaskCwd: cwd } : { localGroupTask: true as const }) }).st;
  trusted.rec.preview = 'The approved task finished';
  const ordinary = h.runner.makeThread({ title: 'public-normal-task', text: '', worktree: false }).st;
  const savedTask = { id: taskId, title: 'private-task-canary', briefPreview: 'private-brief-canary', folder: cwd,
    ...(source === 'saved folder' ? { localGroupFolder: true } : { localGroupTask: true }),
  };
  const tasks = {
    list: () => ({ rows: [savedTask, { id: randomUUID(), title: 'public-normal-task', briefPreview: 'ordinary-brief' }] }),
    taskResult: () => ({ task: savedTask, result: { text: 'A normal completed result', whole: true } }),
  } as unknown as BotTaskThreads;
  const token = 'test-rpc-group-owner';
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger,
    methods: botTaskMethods(() => tasks) });
  const clients: RunnerClient[] = [];
  t.after(async () => {
    clients.forEach(client => client.close());
    await server.close();
    await h.runner.shutdown();
  });
  const { port } = await server.listen();
  const connection = async (kind: string) => {
    const c = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, token);
    clients.push(c);
    await c.call('hello', { client: kind });
    return c;
  };
  const desktop = await connection('threadbear-desktop');
  const generic = await connection('threadbear-feature-spec');
  const threadId = trusted.rec.id;
  const path = { threadId };
  const list = { ids: [threadId, ordinary.rec.id] };
  const genericNotes: unknown[] = [];
  generic.onNotification((method, params) => { if (method === 'thread.event') genericNotes.push(params); });
  await generic.call('threads.subscribe', path);
  const log = h.store.log(threadId);
  const turnId = randomUUID();
  const input: PersistedEvent = { type: 'user.message', seq: log.lastSeq + 1, threadId, turnId, ts: h.runner.isoNow(),
    origin: 'runner', images: [], text: 'private-brief-canary', botInput: {
      conversationId: taskId, id: 'bot-task-input:' + taskId, source: { kind: 'thread', threadId: sourceId }, task: { id: taskId, role: 'work' },
    } };
  const later: PersistedEvent = { type: 'user.message', seq: input.seq + 1, threadId, turnId, ts: h.runner.isoNow(),
    images: [], text: 'later-owner-input', botInput: { conversationId: taskId, id: 'later-input', source: { kind: 'owner' } } };
  log.append(input);
  log.append(later);
  h.runner.publish({ method: 'thread.event', params: { threadId, event: input } });
  h.runner.publish({ method: 'thread.event', params: { threadId, event: later } });
  await patiently(() => genericNotes.length === 2);
  const localList = JSON.stringify(await desktop.call('threads.list', list));
  assert.match(localList, /private-task-canary/);
  assert.ok(localList.includes(cwd));
  assert.match(JSON.stringify(await desktop.call('threads.events', path)), /private-brief-canary/);
  const projected = JSON.stringify(await generic.call('threads.list', list));
  assert.doesNotMatch(projected, /private-task-canary/);
  assert.ok(!projected.includes(cwd));
  assert.match(projected, /The approved task finished/);
  assert.match(projected, /public-normal-task/);
  const remoteTasks = JSON.stringify(await generic.call('bots.tasks.list', { botId, localTaskDetails: true }));
  const remoteTask = JSON.stringify(await generic.call('bots.tasks.read', { taskId, localTaskDetails: true }));
  assert.doesNotMatch(remoteTasks + remoteTask, /private-(task|brief)-canary/);
  assert.ok(!(remoteTasks + remoteTask).includes(cwd));
  assert.match(remoteTasks, /ordinary-brief/);
  assert.match(remoteTask, /A normal completed result/);
  assert.match(JSON.stringify(await desktop.call('bots.tasks.read', { taskId })), /private-brief-canary/);
  for (const value of [genericNotes, await generic.call('threads.events', path), await generic.call('threads.subscribe', path)]) {
    const wire = JSON.stringify(value);
    assert.doesNotMatch(wire, /private-brief-canary/);
    assert.match(wire, /later-owner-input/);
  }
  assert.doesNotMatch(JSON.stringify(await generic.call('threads.search', { query: 'private-task-canary' })), new RegExp(threadId));
  assert.match(JSON.stringify(await desktop.call('threads.search', { query: 'private-task-canary' })), new RegExp(threadId));
});

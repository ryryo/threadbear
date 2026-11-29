import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { makeHarness, tick } from '../../helpers/fakes.ts';
import { patiently } from '../../helpers/patience.ts';
import { RunnerClient } from '../../../src/client.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { nullLogger } from '../../../src/log.ts';

const token = 'r04-test-token-0123456789';
const bad = (error: { code: number }) => error.code === -32602;

function harness() {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const h = makeHarness(undefined, {}, { botContext: () => 'Context', resolveBotExecution: rec => rec.botLink && ({
    ...rec.botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'model-b', effort: null,
  }) });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'Old turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  h.store.save(st.rec);
  return { h, st, session: h.adapter.last };
}

async function serve(runner: ReturnType<typeof harness>['h']['runner'], extra: Partial<ConstructorParameters<typeof RpcServer>[0]> = {}) {
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner, log: nullLogger, ...extra });
  const { port } = await server.listen();
  const url = `ws://127.0.0.1:${port}/rpc`;
  const client = await RunnerClient.connect(url, token);
  return { url, client, async close() { client.close(); await server.close(); } };
}

test('direct owner RPC preserves the key across an unavailable reply, the fence and a restart', async t => {
  const { h, st, session } = harness();
  const rpc = await serve(h.runner);
  t.after(() => rpc.close());
  const submissionId = randomUUID();
  const request = { threadId: st.rec.id, text: 'Keyed input', submissionId, runnerId: null };
  const noReply = new WebSocket(rpc.url, { headers: { Authorization: `Bearer ${token}` } });
  await once(noReply, 'open');
  // Send without a JSON-RPC id so no reply can be used to learn the turn id.
  noReply.send(JSON.stringify({ jsonrpc: '2.0', method: 'threads.send', params: request }));
  try { await patiently(() => Boolean(h.store.load(st.rec.id)?.queue.length)); }
  finally { noReply.close(); }
  assert.deepEqual(await rpc.client.call('threads.send', request), { turnId: submissionId });
  assert.deepEqual(h.store.load(st.rec.id)?.queue.map(q => q.turnId), [submissionId]);
  await assert.rejects(rpc.client.call('threads.send', { ...request, text: 'Other content' }), bad);
  session.init();
  session.result();
  await tick();
  assert.deepEqual(session.sent.slice(1).map(input => input.id), [submissionId]);
  session.result();
  await h.runner.shutdown();
  const reboot = h.restart();
  t.after(() => reboot.runner.shutdown());
  const restarted = await serve(reboot.runner);
  t.after(() => restarted.close());
  assert.deepEqual(await restarted.client.call('threads.send', request), { turnId: submissionId });
  assert.equal(reboot.adapter.sessions.length, 0);
});

test('invalid, out-of-scope and wrong-Runner keys cannot be acknowledged or forwarded', async t => {
  const { h, st, session } = harness();
  session.init();
  const forwarded: string[] = [];
  const rpc = await serve(h.runner, { remote: {
    owns: id => id === 'peer-thread', call: async id => { forwarded.push(id); }, summaries: () => [], search: async () => [],
  } });
  t.after(() => rpc.close());
  t.after(() => h.runner.shutdown());
  const request = { threadId: st.rec.id, text: 'Keyed input', submissionId: randomUUID() };
  for (const submissionId of [null, 12, 'x', `${request.submissionId}\n`]) {
    await assert.rejects(rpc.client.call('threads.send', { ...request, submissionId }), bad);
  }
  await assert.rejects(rpc.client.call('threads.send', { ...request, origin: 'runner' }));
  await assert.rejects(rpc.client.call('threads.send', { ...request, runnerId: 'other' }));
  await assert.rejects(rpc.client.call('threads.send', { ...request, threadId: 'peer-thread', runnerId: null }));
  assert.deepEqual(forwarded, []);
  assert.equal(session.sent.length, 1);
  assert.deepEqual(st.rec.queue, []);
  const { thread: ordinary } = h.runner.create({ accountId: 'claude-3', text: 'Ordinary turn' });
  const ordinarySession = h.adapter.last;
  ordinarySession.init();
  await assert.rejects(rpc.client.call('threads.send', { ...request, threadId: ordinary.id }));
  const normal = await rpc.client.call('threads.send', { threadId: ordinary.id, text: 'Ordinary follow-up' });
  assert.deepEqual(normal, { turnId: h.runner.mustGet(ordinary.id).rt.turn?.turnId });
  assert.equal(ordinarySession.sent.length, 2);
});

test('cancel before any user row does not allow the same submission to reappear', async t => {
  const { h, st, session } = harness();
  session.init();
  const rpc = await serve(h.runner);
  t.after(() => rpc.close());
  t.after(() => h.runner.shutdown());
  const request = { threadId: st.rec.id, text: 'Queued', submissionId: randomUUID() };
  const admitted = await rpc.client.call('threads.send', request);
  assert.deepEqual(admitted, { turnId: request.submissionId });
  h.runner.unqueue(st.rec.id, request.submissionId);
  assert.deepEqual(h.store.load(st.rec.id)?.queue, []);
  assert.deepEqual(await rpc.client.call('threads.send', request), admitted);
  session.result();
  await tick();
  assert.equal(session.sent.length, 1);
});

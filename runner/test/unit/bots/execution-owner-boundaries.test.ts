import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { makeHarness } from '../../helpers/fakes.ts';
import { RunnerClient } from '../../../src/client.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { nullLogger } from '../../../src/log.ts';

function fixture() {
  const h = makeHarness(undefined, {}, { botContext: () => 'Context', resolveBotExecution: rec => rec.botLink && ({
    ...rec.botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'model-b', effort: null,
  }) });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'Old turn', permissionMode: 'full' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = { botId: 'bot', conversationId: 'chat' };
  const session = h.adapter.last;
  session.init();
  return { h, st, session };
}

async function setup(t: { after: (fn: () => Promise<void>) => void }, onlyOwn: boolean) {
  const { h, st, session } = fixture();
  const token = 'r04-test-token-0123456789';
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger, onlyOwn });
  const { port } = await server.listen();
  const client = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, token, { server: onlyOwn ? 'drain' : 'primary' });
  t.after(async () => { client.close(); await server.close(); await h.runner.shutdown(); });
  return { st, session, client };
}

test('a keyed submission cannot fall through to the generic ceiling hold', async t => {
  const { st, session, client } = await setup(t, false);
  const request = { threadId: st.rec.id, text: 'Prompt', submissionId: randomUUID(), ceiling: 'ask' };
  await assert.rejects(client.call('threads.send', request), (error: { code: number }) => error.code === -32602);
  assert.equal(session.sent.length, 1);
  assert.deepEqual(st.rec.queue, []);
});

test('the primary credential on the drain socket does not prove original caller ownership', async t => {
  const { st, session, client } = await setup(t, true);
  await client.call('threads.send', { threadId: st.rec.id, text: 'Forwarded text' });
  assert.deepEqual(st.rec.queue, [], 'an authenticated forwarder is not evidence of a direct owner input');
  assert.equal(session.sent.length, 2, 'ordinary forwarding behavior is unchanged');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness, tick } from '../../helpers/fakes.ts';

test('a pre-init managed input binds to the first confirmed native session, not a later /clear', async t => {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const h = makeHarness(undefined, {}, { botContext: () => 'Context', resolveBotExecution: () => ({
    ...botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'model-b', effort: null,
  }) });
  t.after(() => h.runner.shutdown());
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'First turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  const session = h.adapter.last;
  const clear = h.runner.send(thread.id, '/clear').turnId;
  const managed = h.runner.send(thread.id, 'Managed follow-up', [], { botSource: { kind: 'owner' } }).turnId;
  const nativeA = 'first-confirmed-session';
  session.init(nativeA);
  session.result();
  await tick();
  assert.equal(session.sent.at(-1)?.id, clear, 'the preceding ordinary command still runs');
  session.init('replacement-session');
  session.result();
  await tick();
  assert.deepEqual(session.models, []);
  const head = h.store.load(thread.id)?.queue[0];
  assert.equal(head?.turnId, managed);
  assert.equal(head?.botExecutionRoute?.nativeSessionId, nativeA);
});

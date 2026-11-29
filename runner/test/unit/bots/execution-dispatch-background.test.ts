import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness, tick } from '../../helpers/fakes.ts';

test('a foreign CLI result cannot finish a Bot input still preparing', async () => {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const h = makeHarness(undefined, {}, { botContext: () => 'Bot context', resolveBotExecution: () => ({
    ...botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'requested', effort: 'high',
  }) });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'Old turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  const session = h.adapter.last;
  session.init();
  const original = session.setModel.bind(session);
  let release = () => {};
  let attempts = 0;
  session.setModel = model => ++attempts === 1 ? new Promise<void>(resolve => { release = resolve; }) : original(model);
  const { turnId } = h.runner.send(thread.id, 'Next input', [], { botSource: { kind: 'owner' } });
  session.result();
  await tick();
  session.out({ kind: 'cliTurn' });
  session.result('completed', undefined, undefined, { own: true, queuedTurns: 0 });
  assert.equal(st.rt.turn?.turnId, turnId, 'foreign completion did not complete this attempt');
  release();
  await tick();
  assert.equal(attempts, 2, 'the foreign completion releases the queue without manual recovery');
  assert.equal(session.efforts.length, 1);
  assert.equal(session.sent.length, 2);
  assert.equal(session.sent.at(-1)?.id, turnId);
});

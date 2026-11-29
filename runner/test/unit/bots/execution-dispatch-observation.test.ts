import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness, tick } from '../../helpers/fakes.ts';

test('Claude observations before the selected input starts are not attributed to it', async () => {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const h = makeHarness(undefined, {}, { botContext: () => 'Bot context', resolveBotExecution: () => ({
    ...botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'requested', effort: 'high',
  }) });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'Old turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  const session = h.adapter.last;
  session.init();
  const { turnId } = h.runner.send(thread.id, 'Next input', [], { botSource: { kind: 'owner' } });
  session.result();
  await tick();
  session.init(st.rec.nativeSessionId, 'background-model');
  session.out({ kind: 'cliTurn' });
  session.effort('low');
  session.result('completed', undefined, undefined, { own: true });
  session.out({ kind: 'messageState', id: turnId, state: 'started' });
  session.result('completed', undefined, undefined, { answered: [turnId] });
  assert.equal(h.runner.botExecutionObservation(thread.id), undefined);
});

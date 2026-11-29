import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness, tick } from '../../helpers/fakes.ts';
import { SessionNotFoundError } from '../../../src/adapters/types.ts';

test('a managed follow-up cannot move to the prior ordinary turn’s fresh fallback session', async t => {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const h = makeHarness(undefined, {}, { botContext: () => 'Context', resolveBotExecution: () => ({
    ...botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'model-b', effort: null,
  }) });
  t.after(() => h.runner.shutdown());
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'First turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  const first = h.adapter.last;
  first.init();
  const nativeId = st.rec.nativeSessionId;
  first.result();
  h.runner.releaseSession(st);
  await tick();
  const ordinary = h.runner.send(thread.id, 'Ordinary resume').turnId;
  assert.equal(h.adapter.last.opts.resume, true);
  const managed = h.runner.send(thread.id, 'Managed follow-up', [], { botSource: { kind: 'owner' } }).turnId;
  h.runner.onExited(st, st.rt.generation, new SessionNotFoundError('no conversation found'));
  const fresh = h.adapter.last;
  assert.notEqual(fresh.opts.sessionId, nativeId);
  assert.equal(fresh.sent[0]?.id, ordinary, 'the existing ordinary turn still gets its fallback');
  fresh.init();
  fresh.result();
  await tick();
  assert.deepEqual(fresh.models, []);
  assert.deepEqual(fresh.sent.map(input => input.id), [ordinary]);
  assert.equal(h.store.load(thread.id)?.queue[0]?.turnId, managed);
});

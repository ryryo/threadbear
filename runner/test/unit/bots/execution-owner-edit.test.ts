import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { makeHarness, tick } from '../../helpers/fakes.ts';

test('rewinding earlier work cannot resurrect a keyed submission with no transcript row', async t => {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const h = makeHarness(undefined, {}, { botContext: () => 'Context', resolveBotExecution: () => ({
    ...botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'model-b', effort: null,
  }) });
  t.after(() => h.runner.shutdown());
  h.adapter.rewind = async () => ({ fresh: true });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'First turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  const session = h.adapter.last;
  session.init();
  const opts = { submissionId: randomUUID(), botSource: { kind: 'owner' as const } };
  const admitted = h.runner.send(thread.id, 'Queued follow-up', [], opts);
  const firstSeq = h.events(thread.id).find(e => e.type === 'user.message')!.seq;
  const edit = h.runner.editMessage(thread.id, firstSeq, 'Rewritten first turn');
  session.result('interrupted');
  const rewritten = await edit;
  const fresh = h.adapter.last;
  fresh.init();
  fresh.result();
  await tick();
  assert.deepEqual(st.rec.queue, []);
  assert.deepEqual(h.runner.send(thread.id, 'Queued follow-up', [], opts), admitted);
  await tick();
  assert.deepEqual(fresh.sent.map(input => input.id), [rewritten.turnId]);
});

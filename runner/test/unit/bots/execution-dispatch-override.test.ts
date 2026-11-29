import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness } from '../../helpers/fakes.ts';

test('a held Bot input cannot be stranded by a direct override and can be cancelled with Stop', () => {
  const h = makeHarness(undefined, {}, { botContext: () => 'Bot context', resolveBotExecution: () => 'wait' });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'Old turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = { botId: 'bot', conversationId: 'chat' };
  h.adapter.last.init();
  const held = h.runner.send(thread.id, 'Never send this', [], { botSource: { kind: 'owner' } });
  h.adapter.last.result();
  assert.deepEqual(st.rec.queue.map(q => q.turnId), [held.turnId]);
  assert.throws(() => h.runner.update({ threadId: thread.id, effort: null }), /queued Bot input/);
  assert.equal(st.rec.botExecutionOverride, undefined);
  h.runner.interrupt(thread.id, { byMike: true });
  assert.deepEqual(h.store.load(thread.id)?.queue, []);
  h.runner.update({ threadId: thread.id, effort: null });
  assert.equal(st.rec.botExecutionOverride, true);
});

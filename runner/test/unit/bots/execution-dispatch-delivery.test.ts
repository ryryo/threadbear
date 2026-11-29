import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness, tick } from '../../helpers/fakes.ts';
import { ClaudeNormalizer } from '../../../src/adapters/claude/normalize.ts';
import { fileContext } from '../../../src/adapters/context.ts';

async function setup(t: { after: (fn: () => Promise<void>) => void }, prepare?: () => never) {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const h = makeHarness(undefined, {}, { botContext: () => 'Context', resolveBotExecution: () => ({
    ...botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'requested', effort: null,
  }) });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'Old turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  const session = h.adapter.last;
  session.init();
  const normalizer = new ClaudeNormalizer(fileContext(st.rec.cwd, st.rec.cwd, st.rec.cwd));
  const frame = (message: Parameters<ClaudeNormalizer['handle']>[0]) => {
    for (const output of normalizer.handle(message)) session.out(output);
  };
  if (prepare) session.setModel = prepare;
  const { turnId } = h.runner.send(thread.id, 'Next input', [], { botSource: { kind: 'owner' } });
  session.result();
  await tick();
  t.after(() => h.runner.shutdown());
  const ended = () => h.events(thread.id).findLast(e => e.type === 'turn.completed' && e.turnId === turnId);
  return { h, st, session, normalizer, frame, turnId, ended };
}

test('real-shaped anonymous Claude success after the fence stays delivery unknown, never replayed', async t => {
  const { h, st, session, normalizer, frame, turnId, ended } = await setup(t);
  assert.equal(session.sent.at(-1)?.id, turnId);
  assert.deepEqual(h.store.load(st.rec.id)?.queue, []);
  normalizer.sent();
  frame({ type: 'system', subtype: 'init', session_id: st.rec.nativeSessionId, model: 'requested' });
  frame({ type: 'result', subtype: 'success', duration_ms: 10 });
  assert.equal(ended()?.outcome, 'failed');
  assert.equal(ended()?.botInputDelivery, 'unknown');
  assert.equal(h.runner.botExecutionObservation(st.rec.id), undefined);
  await h.runner.shutdown();
  const reboot = h.restart();
  t.after(() => reboot.runner.shutdown());
  reboot.runner.resumeBotExecution(st.rec.id);
  assert.equal(reboot.adapter.sessions.length, 0);
  assert.deepEqual(reboot.runner.mustGet(st.rec.id).rec.queue, []);
});

test('Claude lifecycle for this UUID yields acknowledged delivery on its result', async t => {
  const { st, normalizer, frame, turnId, ended } = await setup(t);
  normalizer.sent();
  frame({ type: 'command_lifecycle', command_uuid: turnId, state: 'started' });
  frame({ type: 'system', subtype: 'init', session_id: st.rec.nativeSessionId, model: 'requested' });
  frame({ type: 'result', subtype: 'success', user_message_uuids: [turnId] });
  assert.equal(ended()?.outcome, 'completed');
  assert.equal(ended()?.botInputDelivery, 'acknowledged');
});

test('a failure before the fence explicitly stays not dispatched and queued', async t => {
  const { h, st, session, turnId, ended } = await setup(t, () => { throw new Error('setter refused'); });
  assert.equal(ended()?.botInputDelivery, 'notDispatched');
  assert.equal(session.sent.length, 1);
  assert.equal(h.store.load(st.rec.id)?.queue[0]?.turnId, turnId);
});

test('an unrelated result with pending CLI work cannot close the selected input', async t => {
  const { st, session, turnId, ended } = await setup(t);
  session.result('completed', undefined, undefined, { answered: ['someone-else'], queuedTurns: 1 });
  assert.equal(ended(), undefined);
  assert.equal(st.rt.turn?.turnId, turnId);
  session.result('completed', undefined, undefined, { answered: [turnId] });
  assert.equal(ended()?.botInputDelivery, 'acknowledged');
});

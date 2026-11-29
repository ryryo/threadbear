import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness, tick } from '../../helpers/fakes.ts';
import type { BotExecutionSelection } from '../../../src/bots/execution-dispatch.ts';

function setup() {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const selected: BotExecutionSelection = {
    ...botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'model-b', effort: 'high',
  };
  let desired: BotExecutionSelection | 'wait' | undefined = selected;
  const h = makeHarness(undefined, {}, { botContext: () => 'Context', resolveBotExecution: () => desired });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'Old turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  const session = h.adapter.last;
  const send = (queue = false) => h.runner.send(thread.id, 'Next input', [], { queue, botSource: { kind: 'owner' } }).turnId;
  return { h, st, session, send, selected, set: (next: typeof desired) => { desired = next; } };
}

test('a proven next input admitted before first init waits for the native session', async () => {
  const { h, st, session, send } = setup();
  const id = send();
  assert.equal(h.store.load(st.rec.id)?.queue[0]?.botExecution, true);
  assert.equal(session.sent.length, 1, 'do not steer into the first turn');
  session.init();
  session.result();
  await tick();
  assert.deepEqual(session.models, ['model-b']);
  assert.equal(session.sent.at(-1)?.id, id);
});

test('a queued direct owner input is reclassified at dispatch when selection identity appears', async () => {
  const { st, session, send, set, selected } = setup();
  session.init();
  set(undefined);
  const id = send(true);
  assert.equal(session.sent.length, 1);
  assert.equal(st.rec.queue[0]?.turnId, id);
  set(selected);
  session.result();
  await tick();
  assert.deepEqual(session.models, ['model-b']);
  assert.equal(session.sent.at(-1)?.id, id);
});

test('an unused idle Bot can still start its first turn', async () => {
  const { st, session, send } = setup();
  session.result();
  await tick();
  assert.equal(st.rec.sessionUsed, false);
  const id = send();
  assert.equal(session.sent.at(-1)?.id, id);
  assert.deepEqual(session.models, []);
});

test('a known excluded unqueued owner input can still steer the old turn', () => {
  const { st, session, send, set } = setup();
  session.init();
  set(undefined);
  assert.equal(send(), st.rt.turn?.turnId);
  assert.equal(session.sent.length, 2);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness, tick } from '../../helpers/fakes.ts';

async function setup() {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const h = makeHarness(undefined, {}, { botContext: () => 'Context', resolveBotExecution: () => ({
    ...botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'model-b', effort: null,
  }) });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'Old turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  const session = h.adapter.last;
  session.init();
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  const original = session.setModel.bind(session);
  let calls = 0;
  session.setModel = model => ++calls === 1 ? pending : original(model);
  const { turnId } = h.runner.send(thread.id, 'Next input', [], { botSource: { kind: 'owner' } });
  session.result();
  await tick();
  assert.equal(calls, 1);
  return { h, st, session, turnId, resolve, reject, calls: () => calls };
}

test('foreign completion during a setter wakes the same head after the first attempt ends', async () => {
  const { session, turnId, resolve, calls } = await setup();
  session.out({ kind: 'cliTurn' });
  session.result('completed', undefined, undefined, { own: true, queuedTurns: 0 });
  resolve();
  await tick();
  assert.equal(calls(), 2);
  assert.equal(session.sent.at(-1)?.id, turnId);
});

test('a settings repair signalled during a rejected setter is not lost', async () => {
  const { h, st, session, turnId, reject, calls } = await setup();
  h.runner.resumeBotExecution(st.rec.id);
  reject(new Error('old model setter failed'));
  await tick();
  assert.equal(calls(), 2);
  assert.equal(session.sent.at(-1)?.id, turnId);
});

test('a rejected setter without a new signal stays queued without spinning', async () => {
  const { h, st, session, turnId, reject, calls } = await setup();
  reject(new Error('not repaired'));
  await tick();
  assert.equal(calls(), 1);
  assert.equal(session.sent.length, 1);
  assert.equal(h.store.load(st.rec.id)?.queue[0]?.turnId, turnId);
});

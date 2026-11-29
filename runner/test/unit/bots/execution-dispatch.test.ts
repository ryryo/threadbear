import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness, tick } from '../../helpers/fakes.ts';
import type { ThreadRecord } from '../../../src/store.ts';
import type { BotExecutionSelection } from '../../../src/bots/execution-dispatch.ts';

function setup() {
  const link = { botId: 'bot', conversationId: 'chat' };
  const selection: BotExecutionSelection = {
    ...link, operationId: 'op-1', accountId: 'claude-3', provider: 'claude', model: 'model-1', effort: 'high',
  };
  let desired: BotExecutionSelection | 'wait' = selection;
  const h = makeHarness(undefined, {}, {
    botContext: () => 'Bot context',
    resolveBotExecution: (rec: ThreadRecord) => rec.botLink?.botId === link.botId ? desired : undefined,
  });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'Old turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = link;
  h.store.save(st.rec);
  const session = h.adapter.last;
  session.init(st.rec.nativeSessionId, 'old-model');
  const sends = () => h.adapter.sessions.flatMap(s => s.sent);
  const send = (text = 'Next input') => h.runner.send(thread.id, text, [], { messageId: 'next', botSource: { kind: 'owner' } });
  return { h, st, session, sends, send, selection, set: (next: typeof desired) => { desired = next; } };
}

test('the next input waits for the same Claude conversation, then uses the newest selection', async () => {
  const { h, st, session, sends, send, selection, set } = setup();
  const nativeId = st.rec.nativeSessionId;
  const { turnId } = send();
  assert.equal(turnId, 'next');
  assert.equal(sends().length, 1, 'does not steer the old turn');
  assert.equal(h.store.load(st.rec.id)?.queue[0]?.turnId, turnId);
  set({ ...selection, model: 'model-2', operationId: 'op-2', effort: null });
  session.result();
  await tick();
  assert.deepEqual(session.models, ['model-2']);
  assert.deepEqual(session.efforts, [undefined]);
  assert.equal(sends().at(-1)?.id, turnId);
  assert.equal(h.adapter.sessions.length, 1);
  assert.equal(st.rec.nativeSessionId, nativeId);
  assert.deepEqual(h.store.load(st.rec.id)?.queue, []);
  assert.equal(h.runner.botExecutionObservation(st.rec.id), undefined, 'acknowledging setters is not an observation');
  session.out({ kind: 'messageState', id: turnId, state: 'started' });
  session.init(nativeId, 'model-2');
  session.effort('medium');
  session.result('completed', undefined, undefined, { answered: [turnId] });
  assert.deepEqual(h.runner.botExecutionObservation(st.rec.id), {
    ...selection, operationId: 'op-2', inputId: turnId, generation: st.rt.generation, nativeSessionId: nativeId, model: 'model-2', effort: 'medium',
  });
});

test('a newer choice arriving during a setter is prepared, not sent on the superseded choice', async () => {
  const { h, session, sends, send, selection, set } = setup();
  let release = () => {};
  const wait = new Promise<void>(resolve => { release = resolve; });
  const original = session.setModel.bind(session);
  session.setModel = async model => { await original(model); if (model === 'model-1') await wait; };
  send();
  session.result();
  await tick();
  assert.deepEqual(session.models, ['model-1']);
  assert.equal(sends().length, 1);
  set({ ...selection, model: 'model-2', operationId: 'op-2', effort: 'low' });
  release();
  await tick();
  assert.deepEqual(session.models, ['model-1', 'model-2']);
  assert.deepEqual(session.efforts, ['low']);
  assert.equal(sends().at(-1)?.id, 'next');
  await h.runner.shutdown();
});

test('unavailable and unprepared inputs stay queued across a restart', async () => {
  const { h, st, session, send, selection, set } = setup();
  const nativeId = st.rec.nativeSessionId;
  set('wait');
  send();
  session.result();
  assert.equal(session.sent.length, 1);
  await h.runner.shutdown();
  const restarted = h.restart();
  assert.equal(restarted.runner.mustGet(st.rec.id).rec.queue[0]?.turnId, 'next');
  assert.equal(restarted.adapter.sessions.length, 0);
  set(selection);
  restarted.runner.resumeBotExecution(st.rec.id);
  await tick();
  assert.equal(restarted.adapter.last.opts.resume, true);
  assert.equal(restarted.adapter.last.opts.sessionId, nativeId);
  assert.equal(restarted.adapter.last.sent.at(-1)?.id, 'next');
});

test('Stop during preparation cancels the input durably', async () => {
  const { h, st, session, sends, send } = setup();
  let release = () => {};
  session.setModel = () => new Promise<void>(resolve => { release = resolve; });
  send();
  session.result();
  await tick();
  h.runner.interrupt(st.rec.id, { byMike: true });
  assert.deepEqual(h.store.load(st.rec.id)?.queue, []);
  release();
  await tick();
  assert.equal(sends().length, 1);
  assert.equal(st.rec.interruptedMessages, undefined);
});

test('an ambiguous adapter send is not kept for replay', async () => {
  const { h, st, session, sends, send } = setup();
  const original = session.send.bind(session);
  session.send = input => { original(input); throw new Error('transport disappeared'); };
  send();
  session.result();
  await tick();
  assert.equal(sends().filter(s => s.id === 'next').length, 1);
  await h.runner.shutdown();
  const restarted = h.restart();
  assert.deepEqual(restarted.runner.mustGet(st.rec.id).rec.queue, []);
  restarted.runner.resumeBotExecution(st.rec.id);
  assert.equal(restarted.adapter.sessions.length, 0);
});

test('a same-value thread choice opts out of Bot inheritance', () => {
  const { h, st, session, send } = setup();
  h.runner.update({ threadId: st.rec.id, effort: null });
  assert.equal(h.store.load(st.rec.id)?.botExecutionOverride, true);
  assert.notEqual(send().turnId, 'next');
  assert.equal(session.sent.length, 2);
});

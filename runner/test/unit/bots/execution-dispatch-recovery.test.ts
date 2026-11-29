import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeHarness, tick } from '../../helpers/fakes.ts';
import type { ThreadRecord } from '../../../src/store.ts';

function setup() {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const selection = { ...botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude' as const, model: 'model-1', effort: 'high' as const };
  const h = makeHarness(undefined, {}, {
    botContext: () => 'Context',
    resolveBotExecution: (rec: ThreadRecord) => rec.botLink && selection,
  });
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'Old turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  const session = h.adapter.last;
  session.init(st.rec.nativeSessionId, 'old-model');
  const send = () => h.runner.send(thread.id, 'Next input', [], { botSource: { kind: 'owner' }, messageId: 'next' });
  return { h, st, session, send };
}

test('a repeated delivery ID after ambiguous handoff is receipted, not sent again', async () => {
  const { session, send } = setup();
  const original = session.send.bind(session);
  session.send = input => { original(input); throw new Error('Lost response'); };
  send();
  session.result();
  await tick();
  session.send = original;
  assert.equal(send().turnId, 'next');
  await tick();
  assert.deepEqual(session.sent.filter(input => input.id === 'next').map(input => input.id), ['next']);
});

test('an unauthenticated authorship hint does not opt a peer send into R04', () => {
  const { h, st, session } = setup();
  h.runner.send(st.rec.id, 'Peer message without attribution in body', [], { botSource: { kind: 'thread', threadId: 'peer' } });
  assert.equal(st.rec.queue.length, 0);
  assert.match(session.sent.at(-1)!.text, /Peer message without attribution/);
});

test('a failed dispatch write keeps the queue and reuses the user receipt on reboot', async t => {
  const { h, st, session, send } = setup();
  const save = h.store.save.bind(h.store);
  let fail = true;
  t.mock.method(h.store, 'save', (rec: ThreadRecord) => {
    if (fail && rec.botExecutionTurnId === 'next' && rec.queue.length === 0) {
      fail = false;
      throw new Error('disk busy');
    }
    save(rec);
  });
  send();
  session.result();
  await tick();
  assert.equal(fail, false);
  assert.equal(session.sent.length, 1);
  assert.equal(h.store.load(st.rec.id)?.queue[0]?.turnId, 'next');
  const realLog = h.store.log(st.rec.id);
  const receipt = () => realLog.read(1, Infinity).filter(e => e.type === 'user.message' && e.turnId === 'next');
  assert.equal(receipt().length, 1);
  await h.runner.shutdown();
  const restarted = h.restart();
  restarted.runner.resumeBotExecution(st.rec.id);
  await tick();
  assert.equal(restarted.adapter.last.sent.at(-1)?.id, 'next');
  const rebootLog = restarted.store.log(st.rec.id);
  assert.equal(rebootLog.read(1, rebootLog.lastSeq).filter(e => e.type === 'user.message' && e.turnId === 'next').length, 1);
});

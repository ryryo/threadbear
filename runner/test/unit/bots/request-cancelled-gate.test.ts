import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRequests } from '../../../src/bots/request-service.ts';
import { RequestStateStore } from '../../../src/bots/request-state.ts';
import type { EventBody, PersistedEvent } from '../../../src/protocol.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

function fixture(t: TestContext) {
  const home = tmpDir();
  const root = join(home, 'bots');
  const journal = join(root, 'requests.json');
  const repo = new BotRepository(root, 'runner');
  let requests: BotRequests;
  let owns = true;
  let supports = true;
  let peer: string | undefined;
  let protectFailure: Error | undefined;
  let retainedWrites = 0;
  const h = makeHarness(home, {}, {
    botContext: rec => conversations.context(rec), botRequestQueue: (id, ref) => requests.queue(id, ref),
  });
  const conversations = new BotConversations(h.runner, repo, root);
  const open = () => new BotRequests({
    root, runner: h.runner, repo, owns: () => owns, peerOwns: id => id === peer, protect: () => {},
    canProtectCancelledResult: () => supports,
    protectCancelledResult: () => {
      if (protectFailure) throw protectFailure;
      if (!supports) throw new Error('This Bot feature needs the updated Bot supervisor to be running');
      retainedWrites++;
    },
    warn: () => assert.fail('unexpected reconciliation error'),
  });
  requests = open();
  t.after(() => h.runner.shutdown());
  const editor = repo.create({ name: 'Editor' });
  const writer = repo.create({ name: 'Writer' });
  const source = conversations.create(editor.id, 'source');
  const target = conversations.create(writer.id, 'recipient');
  const sourceState = h.runner.threads.get(source.threadId)!;
  const targetState = h.runner.threads.get(target.threadId)!;
  const log = h.store.log(target.threadId);
  const send = (when: 'queue' | 'now' = 'queue') => requests.sendBot(source.threadId, {
    to: writer.id, conversationId: target.id, name: 'brief', text: 'Write this brief', when,
  }, async () => 'full');
  const read = (id: string) => requests.ownerRead(source.threadId, id);
  const cancel = (id: string) => requests.ownerCancel(source.threadId, id, read(id).row.revision);
  const retry = (id: string) => requests.ownerRetry(source.threadId, id, read(id).row.revision);
  const list = () => requests.ownerList(source.threadId);
  const start = async () => {
    const { requestId } = await send();
    await tick();
    const cli = h.adapter.last;
    cli.init();
    return { requestId, cli };
  };
  return { h, repo, root, journal, editor, writer, source, target, sourceState, targetState, log, send, start, read, list, cancel, retry,
    reopen: () => { requests = open(); }, own: (value: boolean) => { owns = value; }, keepPeer: (id?: string) => { peer = id; },
    support: (value: boolean) => { supports = value; }, failProtection: (e: Error) => { protectFailure = e; },
    retainedWrites: () => retainedWrites,
  };
}

const short = 'R11 exact confidential answer';
const long = short.repeat(150);

function logProof(f: ReturnType<typeof fixture>, id: string) {
  const all = f.log.read(1, f.log.lastSeq);
  const input = all.find(e => e.type === 'user.message' && e.botInput?.request?.id === id);
  assert.ok(input?.type === 'user.message' && input.turnId);
  const answer = all.find(e => e.type === 'assistant.text' && e.turnId === input.turnId);
  const done = all.find(e => e.type === 'turn.completed' && e.turnId === input.turnId);
  return { input, answer, done };
}

function append(f: ReturnType<typeof fixture>, event: EventBody & { turnId: string }): PersistedEvent {
  const saved = { ...event, threadId: f.target.threadId, ts: new Date().toISOString(), seq: f.log.lastSeq + 1 };
  f.log.append(saved);
  return saved;
}

function failedChild(f: ReturnType<typeof fixture>, parentId: string) {
  const store = new RequestStateStore(f.root, () => {});
  const child = store.admit({ id: 'legacy-child', parentRequestId: parentId, sourceBotId: f.writer.id, targetBotId: randomUUID(),
    sourceThreadId: f.target.threadId, sourceConversationId: f.target.id, targetThreadId: randomUUID(), targetConversationId: randomUUID(),
    acceptedAt: new Date().toISOString(), when: 'queue' });
  return store.advance(child.id, child.revision, { status: 'failed', reason: 'No result delivered' });
}

test('the earlier input can finish after a later authenticated steer the CLI did not read', async t => {
  const f = fixture(t);
  const earlier = f.h.runner.send(f.target.threadId, 'Unrelated earlier input').turnId;
  await tick();
  const cli = f.h.adapter.last;
  cli.init();
  const { requestId, when, turnId } = await f.send('now');
  assert.equal(when, 'now');
  assert.equal(turnId, earlier);
  const accepted = logProof(f, requestId).input;
  const cancelled = f.cancel(requestId);
  cli.text('earlier-output', 'The answer to the earlier input');
  cli.result('completed', undefined, undefined, { answers: earlier, unreceived: [accepted.botInput!.id], queuedTurns: 0 });
  await tick();
  assert.ok(logProof(f, requestId).answer!.seq > accepted.seq);
  assert.deepEqual(f.retry(requestId), cancelled);
  assert.deepEqual(f.read(requestId), { row: cancelled, result: undefined });
  assert.equal(f.retainedWrites(), 0);
});

for (const cut of ['input', 'answer', 'done'] as const) test(`late retention refuses a rewind excluding the ${cut}`, async t => {
  const f = fixture(t);
  const { requestId, cli } = await f.start();
  const cancelled = f.cancel(requestId);
  cli.text('late', short);
  cli.result();
  await tick();
  const seq = logProof(f, requestId)[cut]!.seq;
  f.targetState.rec.rewinds = [{ from: seq, to: seq }];
  assert.deepEqual(f.retry(requestId), cancelled);
  assert.deepEqual(f.read(requestId), { row: cancelled, result: undefined });
  assert.equal(f.retainedWrites(), 0);
});

test('a legacy failed child without a delivered result cannot turn the interim answer into a late reply', async t => {
  const f = fixture(t);
  const { requestId, cli } = await f.start();
  assert.equal(failedChild(f, requestId).state.status, 'failed');
  f.reopen();
  const cancelled = f.cancel(requestId);
  cli.text('interim', 'Still waiting on the child');
  cli.result();
  await tick();
  assert.deepEqual(f.retry(requestId), cancelled);
  assert.deepEqual(f.read(requestId), { row: cancelled, result: undefined });
});

test('a child continuation sharing a turn with another input cannot be kept', async t => {
  const f = fixture(t);
  const { requestId, cli } = await f.start();
  const child = failedChild(f, requestId);
  const stored = new RequestStateStore(f.root, () => {});
  const result = { source: { threadId: child.targetThreadId, seq: 1 }, text: 'Child reply' };
  const childTurn = 'child-turn';
  writeFileSync(f.journal, JSON.stringify(stored.list().map(row => row.id === child.id ? { ...row,
    state: { status: 'returned', turnId: childTurn, replyId: `bot-reply:${child.id}`, result },
  } : row)));
  f.reopen();
  cli.text('interim', 'Waiting for the child');
  cli.result();
  await tick();
  const cancelled = f.cancel(requestId);
  const turnId = 'earlier-unrelated-turn';
  append(f, { type: 'user.message', turnId, text: 'Another input', images: [] });
  append(f, { type: 'user.message', turnId, text: 'Child reply', images: [], botInput: {
    id: `bot-reply:${child.id}`, conversationId: f.target.id, source: { kind: 'thread', threadId: child.targetThreadId },
    request: { id: child.id, role: 'result' },
  } });
  append(f, { type: 'assistant.text', turnId, itemId: 'other-answer', text: 'Answer to the other input' });
  append(f, { type: 'turn.completed', turnId, outcome: 'completed', durationMs: 1 });
  assert.deepEqual(f.retry(requestId), cancelled);
  assert.deepEqual(f.read(requestId), { row: cancelled, result: undefined });
});

async function kept(t: TestContext, text: string) {
  const f = fixture(t);
  const { requestId, cli } = await f.start();
  f.cancel(requestId);
  cli.text('late', text);
  cli.result();
  await tick();
  const retained = f.retry(requestId);
  assert.deepEqual(f.read(requestId), { row: retained, result: { text, whole: true } });
  assert.equal(retained.state.status, 'cancelled');
  assert.ok(retained.state.reply);
  return { ...f, requestId, retained, reply: retained.state.reply };
}

for (const [side, text] of [['source', short], ['target', long]] as const) test(`Private conversion of the ${side} cuts the reply out of every owner response`, async t => {
  const f = await kept(t, text);
  const bot = side === 'source' ? f.editor : f.writer;
  const operationId = randomUUID();
  // The repository is already Private even while an older record remains on disk.
  f.repo.setPrivate(bot.id, bot.revision, f.root, operationId, [], () => {});
  const before = readFileSync(f.journal);
  const { row, result } = f.read(f.requestId);
  assert.equal(result, undefined);
  assert.deepEqual(row.state, { status: 'cancelled', reason: 'Cancelled by the owner' });
  assert.deepEqual(f.list(), [row]);
  assert.deepEqual(f.retry(f.requestId), row);
  assert.deepEqual(readFileSync(f.journal), before);
});

for (const kind of ['rewound reply', 'without peer', 'workspace not owned', 'recipient relinked'] as const) test(`an authorized preview cannot bypass ${kind}`, async t => {
  const f = await kept(t, long);
  if (kind === 'rewound reply') f.targetState.rec.rewinds = [{ from: f.reply.result.source.seq, to: f.reply.result.source.seq }];
  if (kind === 'without peer') f.h.runner.threads.delete(f.target.threadId);
  if (kind === 'workspace not owned') f.own(false);
  if (kind === 'recipient relinked') f.targetState.rec.botLink = { botId: f.writer.id, conversationId: randomUUID() };
  const { row, result } = f.read(f.requestId);
  assert.equal(result, undefined);
  assert.deepEqual(row.state, { status: 'cancelled', reason: 'Cancelled by the owner' });
  assert.deepEqual(f.list(), [row]);
  if (kind === 'without peer') {
    f.keepPeer(f.target.threadId);
    assert.deepEqual(f.read(f.requestId), { row: f.retained, result: { text: long, whole: true } });
  }
});

test('authorized long text read failure, absent event or mismatched hash returns only the preview; a later read recovers', async t => {
  const f = await kept(t, long);
  const seq = f.reply.result.source.seq;
  assert.deepEqual(f.reply.result, {
    source: { threadId: f.target.threadId, seq: logProof(f, f.requestId).answer?.seq },
    text: long.slice(0, 2_000), length: long.length, hash: createHash('sha256').update(long).digest('hex'),
  });
  const read = f.log.read.bind(f.log);
  const event = read(seq, seq)[0];
  assert.equal(event.type, 'assistant.text');
  let mode = 'unreadable';
  t.mock.method(f.log, 'read', (start: number, end: number) => {
    if (start !== seq || end !== seq) return read(start, end);
    if (mode === 'unreadable') throw new Error('log unavailable');
    if (mode === 'absent') return [];
    if (mode === 'wrong hash') return [{ ...event, text: 'X' + event.text.slice(1) }];
    return read(start, end);
  });
  for (mode of ['unreadable', 'absent', 'wrong hash']) {
    assert.deepEqual(f.read(f.requestId), { row: f.retained, result: { text: f.reply.result.text, whole: false } });
    assert.deepEqual(f.list(), [f.retained]);
  }
  mode = 'recovered';
  assert.deepEqual(f.read(f.requestId), { row: f.retained, result: { text: long, whole: true } });
});

for (const outgoing of ['returning', 'uncertain'] as const) for (const supports of [false, true]) {
  test(`cancelling ${outgoing} with ${supports ? 'updated' : 'old'} format support is durable and drops the queued reply`, async t => {
    const f = fixture(t);
    const { requestId, cli } = await f.start();
    f.sourceState.rec.archivedAt = new Date().toISOString();
    if (outgoing === 'uncertain') t.mock.method(f.h.store.log(f.source.threadId), 'read', () => { throw new Error('cannot read reply proof'); });
    cli.text('settled', short);
    cli.result();
    await tick();
    const before = f.retry(requestId);
    assert.equal(before.state.status, outgoing);
    const replyId = `bot-reply:${requestId}`;
    f.sourceState.rec.queue.push({ turnId: replyId, text: short, images: [], botInput: { id: replyId, conversationId: f.source.id,
      source: { kind: 'thread', threadId: f.target.threadId }, request: { id: requestId, role: 'result' } } });
    f.h.store.save(f.sourceState.rec);
    f.support(supports);
    const cancelled = f.cancel(requestId);
    assert.equal(cancelled.revision, before.revision + 1);
    assert.equal(cancelled.state.status, 'cancelled');
    assert.equal(cancelled.state.reply?.result.text, supports ? short : undefined);
    assert.deepEqual(new RequestStateStore(f.root, () => {}).get(requestId), JSON.parse(JSON.stringify(cancelled)));
    assert.deepEqual(f.h.store.load(f.source.threadId)?.queue, []);
    assert.equal(f.retainedWrites(), supports ? 1 : 0);
  });
}

test('a supported retention protection error is not mistaken for old-format compatibility', async t => {
  const f = fixture(t);
  const { requestId, cli } = await f.start();
  f.sourceState.rec.archivedAt = new Date().toISOString();
  cli.text('settled', short);
  cli.result();
  await tick();
  const row = f.retry(requestId);
  assert.equal(row.state.status, 'returning');
  const before = readFileSync(f.journal);
  const fault = Object.assign(new Error('marker write failed'), { code: 'ENOSPC' });
  f.failProtection(fault);
  assert.throws(() => f.cancel(requestId), fault);
  assert.deepEqual(readFileSync(f.journal), before);
  assert.deepEqual(f.read(requestId).row, row);
});

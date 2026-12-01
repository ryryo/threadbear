import assert from 'node:assert/strict';
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRequests } from '../../../src/bots/request-service.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { acceptKeptBotRequest, BotRequestHandover } from '../../../src/bots/request-handover.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';
import { buildThreadbearTools } from '../../../src/threadbear-mcp.ts';
import { PrimaryLink, ThreadRouter } from '../../../src/handover.ts';
import { botRequestMethods } from '../../../src/bots/rpc.ts';
import { CallerGate } from '../../../src/rpc-gate.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { RunnerClient } from '../../../src/client.ts';
import { threadKey } from '../../../src/rpc-auth.ts';
import { nullLogger } from '../../../src/log.ts';

test('a delegated result goes once to the originating Bot conversation and keeps its whole Japanese reply', async () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  let conversations: BotConversations;
  let requests: BotRequests;
  const h = makeHarness(home, {}, {
    botContext: record => conversations.context(record),
    botRequestQueue: (id, ref) => requests.queue(id, ref),
  });
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const editor = repo.create({ name: '編集者' });
  const writer = repo.create({ name: 'ライター' });
  const original = conversations.create(editor.id, 'editor-a');
  const unrelated = conversations.create(editor.id, 'editor-b');
  const target = conversations.create(writer.id, 'writer-a');
  const makeService = (runner = h.runner) => new BotRequests({
    root, runner, repo, owns: () => true, protect: () => {}, warn: () => assert.fail('Could not reconcile the test request'),
  });
  requests = makeService();
  h.runner.send(original.threadId, 'Check the draft');
  await tick();
  const sourceSession = h.adapter.last;
  sourceSession.init();
  sourceSession.result();
  await tick();

  const request = { to: writer.id, text: '見出しを提案してください。', name: 'headline', when: 'queue' as const };
  const authorize = async () => 'full' as const;
  const accepted = await requests.sendBot(original.threadId, request, authorize);
  assert.equal(accepted.threadId, target.threadId);
  assert.deepEqual(await requests.sendBot(original.threadId, request, authorize), accepted);
  await tick();
  const targetSession = h.adapter.last;
  assert.notEqual(targetSession, sourceSession);
  assert.equal(targetSession.sent.length, 1);
  targetSession.init();
  const full = '長い日本語の返事。'.repeat(450);
  targetSession.text('result', full);
  targetSession.result();
  await tick();

  requests = makeService();
  requests.recover(target.threadId);
  await tick();
  assert.match(sourceSession.sent.at(-1)?.text ?? '', /Bot result for/);
  assert.ok(sourceSession.sent.at(-1)?.text.endsWith(full));
  requests.recover();
  assert.equal(sourceSession.sent.filter(input => input.text.includes('Bot result for')).length, 1);
  assert.deepEqual(requests.ownerRead(original.threadId, accepted.requestId).result, { text: full, whole: true });
  assert.equal(requests.ownerList(unrelated.threadId).length, 0);
  assert.throws(() => requests.ownerRead(unrelated.threadId, accepted.requestId), /another conversation/);
});


test('the primary returns a saved reply from a kept Bot recipient exactly once', async t => {
  const fixture = setup();
  const { h: old, source, target, writer, requests } = fixture;
  const accepted = await requests.sendBot(source.threadId, {
    to: writer.id, text: 'Check the heading', name: 'kept-reply', when: 'queue',
  }, async () => 'full');
  await tick();
  const keptSession = old.adapter.last;
  keptSession.init();
  const root = join(old.home, 'bots');
  let current: BotRequests;
  const next = makeHarness(old.home, {}, {
    botContext: rec => fixture.conversations.context(rec),
    botRequestQueue: (id, ref) => current.queue(id, ref),
  }, { skip: new Set([target.threadId]) });
  old.runner.threads.delete(source.threadId);
  assert.ok(!next.runner.threads.has(target.threadId));
  // Even if the primary had opened an earlier copy of the log, the completed
  // output is read from the live peer's saved events.
  next.store.log(target.threadId);
  let kept = false;
  const peerOwns = (id: string) => kept && id === target.threadId;
  current = new BotRequests({
    root, runner: next.runner, repo: new BotRepository(root, 'runner'),
    owns: () => true, protect: () => {}, warn: () => assert.fail('The kept result could not be reconciled'),
    peerOwns,
  });
  const runtime = new BotRuntime({
    home: old.home, runner: () => next.runner, owner: () => 'runner',
    owns: () => true, guarded: () => true, peerOwns,
  });
  t.mock.method(runtime, 'requestsAvailable', () => true);
  t.mock.method(runtime, 'requests', () => current);
  runtime.startRequests();
  t.after(() => runtime.stopRequests());
  const text = '日本語の確定した見出し案。'.repeat(360);
  keptSession.text('answer', text);
  keptSession.result();
  await tick();
  const log = old.store.log(target.threadId).file;
  appendFileSync(log, '{"seq":');
  const before = readFileSync(log);
  const completion = old.notes.find(n => n.method === 'thread.event' && n.params.threadId === target.threadId &&
    n.params.event.type === 'turn.completed');
  assert.ok(completion);
  next.runner.publish(completion);
  await tick();
  assert.equal(current.ownerRead(source.threadId, accepted.requestId).result, undefined);
  kept = true;
  next.runner.publish(completion);
  await tick();
  const result = current.ownerRead(source.threadId, accepted.requestId).result;
  assert.ok(result?.whole, 'the primary should read the complete reply');
  assert.equal(result.text === text, true, 'the original Japanese reply should stay intact');
  assert.deepEqual(readFileSync(log), before, 'the primary must not trim a peer’s partial append');
  next.runner.publish(completion);
  await tick();
  const messages = next.store.log(source.threadId).read(1, next.store.log(source.threadId).lastSeq);
  assert.equal(messages.filter(event => event.type === 'user.message' && event.botInput?.request?.role === 'result').length, 1);
});

test('a kept Bot source authorizes and records a request on the new primary, then receives its reply after adoption', async t => {
  const { h: old, source, target, writer, conversations } = setup();
  const root = join(old.home, 'bots');
  old.runner.update({ threadId: source.threadId, permissionMode: 'ask' });
  old.runner.send(source.threadId, 'Prepare a heading');
  await tick();
  const sourceSession = old.adapter.last;
  sourceSession.init();
  const turnId = old.runner.threads.get(source.threadId)!.rt.turn!.turnId;
  let current: BotRequests;
  const next = makeHarness(old.home, {}, {
    botContext: rec => conversations.context(rec),
    botRequestQueue: (id, ref) => current.queue(id, ref),
  }, { skip: new Set([source.threadId]) });
  let kept = true;
  current = new BotRequests({
    root, runner: next.runner, repo: new BotRepository(root, 'runner'),
    owns: () => true, protect: () => {}, warn: () => assert.fail('Could not reconcile the request'),
    peerOwns: id => kept && id === source.threadId,
  });
  const draft = { to: writer.id, text: '見出し案をください。', name: 'new-on-primary', when: 'queue' as const };
  let checks = 0;
  const authorize = async (destination: { threadId: string }, text: string) => {
    checks++;
    assert.equal(destination.threadId, target.threadId);
    assert.equal(text, draft.text);
    return 'full' as const;
  };
  const bridge = new BotRequestHandover();
  const token = 'isolated-bot-owner';
  const drain = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: old.runner, log: nullLogger, onlyOwn: true,
    gate: new CallerGate({ runner: old.runner }), methods: { 'drain.bots.authorizeRequest': bridge.authorize } });
  const oldAddress = await drain.listen();
  const peer = await RunnerClient.connect(`ws://127.0.0.1:${oldAddress.port}/rpc`, token, { server: 'drain' });
  const primary = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: next.runner, log: nullLogger,
    gate: new CallerGate({ runner: next.runner }),
    methods: { 'drain.bots.request': acceptKeptBotRequest(() => current, (_id, method, params) => peer.call(method, params)) } });
  const primaryAddress = await primary.listen();
  const main = new PrimaryLink('127.0.0.1', primaryAddress.port, token);
  t.after(async () => {
    main.close();
    peer.close();
    await Promise.all([primary.close(), drain.close()]);
  });
  const route = (turn: string, approve = authorize) => bridge.send(main, source.threadId, turn, draft, approve, () => 'ask');
  await assert.rejects(route('wrong-turn'), /active turn/);
  await assert.rejects(route(turnId, async () => { throw new Error('Owner declined the request'); }), /Owner declined/);
  assert.equal(next.adapter.sessions.length, 0);
  const receipt = await route(turnId);
  assert.deepEqual(await route(turnId), receipt);
  assert.equal(checks, 1);
  await tick();
  const targetSession = next.adapter.last;
  assert.equal(targetSession.sent.length, 1);
  targetSession.init();
  targetSession.text('answer', '新しい見出し');
  targetSession.result();
  await tick();
  current.recover();
  assert.equal(sourceSession.sent.length, 1);
  sourceSession.result();
  await tick();
  kept = false;
  next.runner.adopt(source.threadId);
  current.recover();
  await tick();
  current.recover();
  assert.equal(current.ownerRead(source.threadId, receipt.requestId).row.state.status, 'returned');
  const journal = next.store.log(source.threadId);
  const results = journal.read(1, journal.lastSeq).filter(event => event.type === 'user.message' &&
    event.botInput?.request?.id === receipt.requestId && event.botInput.request.role === 'result');
  assert.equal(results.length, 1);
});

function setup() {
  const home = tmpDir();
  const root = join(home, 'bots');
  let conversations: BotConversations;
  let requests: BotRequests;
  const h = makeHarness(home, {}, {
    botContext: record => conversations.context(record),
    botRequestQueue: (id, ref) => requests.queue(id, ref),
  });
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const source = conversations.create(repo.create({ name: 'Editor' }).id, 'editor');
  const writer = repo.create({ name: 'Writer' });
  const target = conversations.create(writer.id, 'writer');
  const reopen = (warn = () => {}) => {
    requests = new BotRequests({ root, runner: h.runner, repo, owns: () => true, protect: () => {}, warn });
    return requests;
  };
  return { h, repo, conversations, source, target, writer, requests: reopen(), reopen };
}

test('only the owner uses request RPCs and a JSON caller cannot insert a Bot request correlation', async t => {
  const { h, source, target, writer, requests } = setup();
  const { runner } = h;
  const token = 'test-owner-token';
  const server = new RpcServer({
    host: '127.0.0.1', port: 0, token, runner, log: nullLogger,
    gate: new CallerGate({ runner }), methods: botRequestMethods(() => requests),
  });
  const { port } = await server.listen();
  const url = `ws://127.0.0.1:${port}/rpc`;
  const owner = await RunnerClient.connect(url, token);
  const caller = runner.makeThread({ text: '', permissionMode: 'full' }).st.rec.id;
  const agent = await RunnerClient.connect(url, threadKey(token, caller), { threadId: caller });
  t.after(async () => { owner.close(); agent.close(); await server.close(); });
  const params = { threadId: source.threadId, botId: writer.id, name: 'a', text: 'Summarize this', when: 'queue' };
  await assert.rejects(agent.call('bots.requests.send', params), /owner/);
  await assert.rejects(agent.call('bots.requests.abandon', { threadId: source.threadId, requestId: 'not-mine', expectedRevision: 1 }), /owner/);
  await assert.rejects(agent.call('drain.bots.request', params), /owner/);
  await assert.rejects(agent.call('drain.bots.authorizeRequest', params), /owner/);
  const receipt = await owner.call<{ requestId: string }>('bots.requests.send', params);
  await tick();
  await assert.rejects(agent.call('bots.requests.list', { threadId: source.threadId }), /owner/);
  assert.equal(requests.ownerList(source.threadId).length, 1);
  await agent.call('threads.send', { threadId: target.threadId, text: 'Ordinary message', botRequest: { id: receipt.requestId, role: 'result' } });
  await tick();
  const journal = h.store.log(target.threadId);
  const inputs = journal.read(1, journal.lastSeq).filter(event => event.type === 'user.message');
  assert.equal(inputs.find(event => event.text === 'Summarize this')?.botInput?.request?.role, 'request');
  assert.equal(inputs.find(event => event.text === 'Ordinary message')?.botInput?.request, undefined);
});

test('message_bot shares the permission ceiling checked for the destination named in the card', async () => {
  const { h, source, target, writer, requests } = setup();
  const { runner } = h;
  runner.update({ threadId: source.threadId, permissionMode: 'ask' });
  runner.update({ threadId: target.threadId, permissionMode: 'auto' });
  runner.send(source.threadId, 'Review the phrasing');
  await tick();
  h.adapter.last.init();
  const control = new ThreadRouter(runner, () => undefined, undefined, source.threadId);
  const tools = buildThreadbearTools(control, source.threadId, Date.now, undefined, undefined, undefined, { botRequests: requests });
  const tool = tools.find(item => item.name === 'message_bot');
  assert.ok(tool);
  const pending = tool.handler({ bot: writer.name, request: 'proofread', text: 'Check the headline', when: 'queue' } as never, {});
  let approval: { approvalId: string } | undefined;
  for (let i = 0; i < 50 && !approval; i++) {
    await tick();
    approval = h.events(source.threadId).find(event => event.type === 'approval.requested') as typeof approval;
  }
  assert.ok(approval);
  runner.update({ threadId: target.threadId, permissionMode: 'full' });
  runner.respondApproval({ threadId: source.threadId, approvalId: approval.approvalId, decision: 'allow' });
  assert.equal((await pending as { isError?: boolean }).isError, true);
  await tick();
  assert.equal(h.adapter.sessions.some(session => session.opts.threadId === target.threadId), false);
});

test('checking a cancelled delivery does not rerun it, and an owner starts a separate attempt only once', async () => {
  const { h, source, target, writer, requests } = setup();
  h.runner.send(target.threadId, 'Current work');
  await tick();
  const accepted = await requests.sendOwner(source.threadId, { to: writer.id, name: 'first', text: 'First brief', when: 'queue' });
  const first = requests.ownerGet(source.threadId, accepted.requestId);
  const cancelled = requests.ownerCancel(source.threadId, first.id, first.revision);
  assert.equal(requests.ownerRetry(source.threadId, first.id, cancelled.revision).state.status, 'cancelled');
  assert.equal(h.store.load(target.threadId)?.queue.length, 0);

  const attempt = await requests.ownerRerun(source.threadId, first.id, cancelled.revision, 'New brief', 'operation');
  assert.notEqual(attempt.requestId, first.id);
  assert.equal(attempt.threadId, first.targetThreadId);
  assert.equal(requests.ownerGet(source.threadId, attempt.requestId).rerunOf, first.id);
  assert.deepEqual(await requests.ownerRerun(source.threadId, first.id, cancelled.revision, 'New brief', 'operation'), attempt);
  assert.deepEqual(h.store.load(target.threadId)?.queue.map(input => input.text), ['New brief']);
});

test('a parent request returns the continuation after a child, and cancelling the parent does not wake it', async () => {
  for (const cancel of [false, true]) {
    const { h, repo, conversations, source, target, writer, requests } = setup();
    const worker = repo.create({ name: 'Reader' });
    const childTarget = conversations.create(worker.id, 'reader');
    const parent = await requests.sendOwner(source.threadId, { to: writer.id, name: 'parent', text: 'Ask for a second opinion', when: 'queue' });
    await tick();
    const parentSession = h.adapter.last;
    parentSession.init();
    await requests.sendBot(target.threadId, { to: worker.id, name: 'child', text: 'Give a second opinion', when: 'queue' }, async () => 'full');
    await tick();
    const childSession = h.adapter.last;
    childSession.init();
    parentSession.text('earlier', 'I asked for a second opinion.');
    parentSession.result();
    await tick();
    requests.recover(target.threadId);
    const current = requests.ownerGet(source.threadId, parent.requestId);
    assert.notEqual(current.state.status, 'returned');
    if (cancel) requests.ownerCancel(source.threadId, current.id, current.revision);

    childSession.text('opinion', 'The heading could be clearer.');
    childSession.result();
    await tick();
    requests.recover(childTarget.threadId);
    await tick();
    if (cancel) {
      assert.equal(parentSession.sent.length, 1);
      continue;
    }
    assert.match(parentSession.sent.at(-1)?.text ?? '', /The heading could be clearer/);
    parentSession.text('conclusion', 'Use a clearer heading.');
    parentSession.result();
    await tick();
    requests.recover(target.threadId);
    assert.deepEqual(requests.ownerRead(source.threadId, parent.requestId).result, { text: 'Use a clearer heading.', whole: true });
  }
});

test('abandoning one child returns one no-reply notice after recovery and stores late text without waking the parent', async t => {
  const { h, repo, conversations, source, target, writer, requests, reopen } = setup();
  const reader = repo.create({ name: 'Reader' });
  const tester = repo.create({ name: 'Tester' });
  const readerThread = conversations.create(reader.id, 'reader');
  const testerThread = conversations.create(tester.id, 'tester');
  const parent = await requests.sendOwner(source.threadId, {
    to: writer.id, name: 'parent', text: 'Ask Reader and Tester', when: 'queue',
  });
  await tick();
  const parentSession = h.adapter.last;
  parentSession.init();
  const ask = (id: string, name: string) => requests.sendBot(target.threadId, {
    to: id, name, text: 'Check the heading', when: 'queue',
  }, async () => 'full');
  const left = await ask(reader.id, 'first');
  await tick();
  const readerSession = h.adapter.last;
  readerSession.init();
  const right = await ask(tester.id, 'second');
  await tick();
  const testerSession = h.adapter.last;
  testerSession.init();
  parentSession.text('earlier', 'I asked both reviewers.');
  parentSession.result();
  await tick();
  const child = requests.ownerGet(target.threadId, left.requestId);
  const sibling = requests.ownerGet(target.threadId, right.requestId);
  const root = requests.ownerGet(source.threadId, parent.requestId);
  assert.throws(() => requests.ownerAbandon(target.threadId, child.id, child.revision - 1), /changed/);
  assert.throws(() => requests.ownerAbandon(source.threadId, child.id, child.revision), /another conversation/);
  assert.throws(() => requests.ownerAbandon(source.threadId, root.id, root.revision), /waiting parent/);

  const send = h.runner.send.bind(h.runner);
  const lost = t.mock.method(h.runner, 'send', (...args: Parameters<typeof send>) => {
    const result = send(...args);
    if (args[3]?.messageId === `bot-reply:${child.id}`) throw new Error('Notice acknowledgement was lost');
    return result;
  });
  assert.throws(() => requests.ownerAbandon(target.threadId, child.id, child.revision), /acknowledgement was lost/);
  lost.mock.restore();
  await tick();
  const reopened = reopen(() => assert.fail('Could not recover the abandoned request'));
  reopened.recover();
  reopened.recover();
  const notice = 'No reply came back from Reader, and the user gave up waiting for it. This is its result: go on with the work you were given.';
  assert.equal(parentSession.sent.filter(input => input.text.includes(notice)).length, 1);
  const siblingAfter = reopened.ownerGet(target.threadId, sibling.id).state;
  assert.equal(siblingAfter.status, 'running');
  assert.ok('turnId' in sibling.state && 'turnId' in siblingAfter);
  assert.equal(siblingAfter.turnId, sibling.state.turnId);
  assert.equal(reopened.ownerGet(target.threadId, child.id).state.status, 'abandoned');
  assert.throws(() => reopened.ownerAbandon(target.threadId, child.id, child.revision), /changed/);
  parentSession.text('without-reader', 'Reader did not reply. I still need Tester.');
  parentSession.result();
  await tick();
  reopened.recover(target.threadId);
  assert.notEqual(reopened.ownerGet(source.threadId, root.id).state.status, 'returned');

  const late = '遅れて届いた長い回答。'.repeat(410);
  readerSession.text('late', late);
  readerSession.result();
  await tick();
  reopened.recover(readerThread.threadId);
  reopened.recover();
  assert.deepEqual(reopened.ownerRead(target.threadId, child.id).result, { text: late, whole: true });
  assert.equal(parentSession.sent.length, 2);

  testerSession.text('answer', 'The title should be short.');
  testerSession.result();
  await tick();
  reopened.recover(testerThread.threadId);
  await tick();
  assert.match(parentSession.sent.at(-1)?.text ?? '', /The title should be short\./);
  parentSession.text('conclusion', 'Use a short title. Reader’s reply was unavailable.');
  parentSession.result();
  await tick();
  reopened.recover(target.threadId);
  assert.deepEqual(reopened.ownerRead(source.threadId, root.id).result,
    { text: 'Use a short title. Reader’s reply was unavailable.', whole: true });
});

test('abandoning a queued child stops only that input and can recover a notice that was never written', async t => {
  const { h, repo, conversations, source, target, writer, requests, reopen } = setup();
  const reader = repo.create({ name: 'Reader' });
  const readerThread = conversations.create(reader.id, 'reader');
  await requests.sendOwner(source.threadId, {
    to: writer.id, name: 'root', text: 'Ask Reader for a heading', when: 'queue',
  });
  await tick();
  const parent = h.adapter.last;
  parent.init();
  h.runner.send(readerThread.threadId, 'Independent task');
  await tick();
  const worker = h.adapter.last;
  worker.init();
  const receipt = await requests.sendBot(target.threadId, {
    to: reader.id, name: 'child', text: 'Check a heading', when: 'queue',
  }, async () => 'full');
  await tick();
  assert.equal(worker.sent.length, 1);
  parent.text('waiting', 'I am waiting for Reader.');
  parent.result();
  await tick();
  const child = requests.ownerGet(target.threadId, receipt.requestId);
  assert.equal(child.state.status, 'queued');

  const send = h.runner.send.bind(h.runner);
  const rejected = t.mock.method(h.runner, 'send', (...args: Parameters<typeof send>) => {
    if (args[3]?.messageId === `bot-reply:${child.id}`) throw new Error('Notice was not written');
    return send(...args);
  });
  assert.throws(() => requests.ownerAbandon(target.threadId, child.id, child.revision), /not written/);
  rejected.mock.restore();
  assert.equal(parent.sent.length, 1);
  const recovered = reopen(() => assert.fail('Could not reconcile the saved notice'));
  recovered.recover();
  await tick();
  assert.equal(parent.sent.length, 2);
  assert.match(parent.sent[1]?.text ?? '', /the user gave up waiting/);
  assert.equal(worker.sent.length, 1);
  worker.text('independent', 'The unrelated task completed.');
  worker.result();
  await tick();
  recovered.recover();
  assert.equal(worker.sent.length, 1);
  assert.equal(parent.sent.length, 2);
  assert.equal(recovered.ownerRead(target.threadId, child.id).result, undefined);
});

test('the original conversation can read the late full reply after cancelling a running request', async () => {
  const { h, source, target, writer, requests } = setup();
  const accepted = await requests.sendOwner(source.threadId, {
    to: writer.id, name: 'late-after-cancel', text: 'Check the heading', when: 'queue',
  });
  await tick();
  const worker = h.adapter.last;
  worker.init();
  requests.recover(target.threadId);
  const row = requests.ownerGet(source.threadId, accepted.requestId);
  assert.equal(row.state.status, 'running');
  requests.ownerCancel(source.threadId, row.id, row.revision);
  assert.equal(requests.ownerRead(source.threadId, row.id).result, undefined);
  assert.equal('lateResultAvailable' in requests.ownerList(source.threadId)[0], false);
  const text = '遅れて届いた取消済みの委任結果。'.repeat(390);
  worker.text('late-answer', text);
  worker.result();
  await tick();
  requests.recover(target.threadId);
  assert.equal(requests.ownerGet(source.threadId, row.id).state.status, 'cancelled');
  assert.throws(() => requests.ownerRead(target.threadId, row.id), /another conversation/);
  const log = h.store.log(source.threadId);
  assert.equal(log.read(1, log.lastSeq).some(event => event.type === 'user.message'
    && event.botInput?.request?.id === row.id && event.botInput.request.role === 'result'), false);
  assert.deepEqual(requests.ownerList(source.threadId)[0], {
    ...requests.ownerGet(source.threadId, row.id),
    lateResultAvailable: true,
  });
  assert.equal(requests.ownerList(target.threadId).length, 0);
  assert.deepEqual(requests.ownerRead(source.threadId, row.id).result, { text, whole: true });
});

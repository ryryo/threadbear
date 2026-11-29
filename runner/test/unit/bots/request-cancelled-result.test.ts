import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRequests } from '../../../src/bots/request-service.ts';
import { readRequestJournal, RequestStateStore } from '../../../src/bots/request-state.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { BotWorkspaceTransfer } from '../../../src/bots/workspace-transfer.ts';
import { archive, sha256, unarchive } from '../../../src/move-pack.ts';
import { botRequestMethods } from '../../../src/bots/rpc.ts';
import { RunnerClient } from '../../../src/client.ts';
import { nullLogger } from '../../../src/log.ts';
import type { EventBody, PersistedEvent } from '../../../src/protocol.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { threadKey } from '../../../src/rpc-auth.ts';
import { CallerGate } from '../../../src/rpc-gate.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

const launch = await import(new URL('../../../launch.mjs', import.meta.url).href) as {
  releaseCanUseBotData: (dir: string, id: string) => boolean;
};
const format = 24;
const envelope = 14;
const allow = async () => 'full' as const;
const full = '長い日本語の確定した返事。'.repeat(1800) + '末尾';

function fixture(t: TestContext) {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const protections: string[] = [];
  let requests: BotRequests;
  let conversations: BotConversations;
  let h: ReturnType<typeof makeHarness>;
  const reopen = (start?: Parameters<typeof makeHarness>[3], peerOwns?: (id: string) => boolean) => {
    h = makeHarness(home, {}, { botContext: rec => conversations.context(rec), botRequestQueue: (id, ref) => requests.queue(id, ref) }, start);
    conversations = new BotConversations(h.runner, repo, root);
    requests = new BotRequests({ root, runner: h.runner, repo, owns: () => true, protect: () => protections.push('ordinary'),
      protectCancelledResult: () => protections.push('retained'), warn: () => assert.fail('Could not reconcile request'), peerOwns });
    const active = h.runner;
    t.after(() => active.shutdown());
    return { h, requests };
  };
  const initial = reopen();
  const editor = repo.create({ name: 'Editor' });
  const writer = repo.create({ name: 'Writer' });
  const source = conversations!.create(editor.id, 'source');
  const unrelated = conversations!.create(editor.id, 'other source');
  const target = conversations!.create(writer.id, 'recipient');
  const journal = join(root, 'requests.json');
  const send = (name = 'brief') => initial.requests.sendBot(source.threadId, { to: writer.id, conversationId: target.id, name, text: 'Read the draft', when: 'queue' }, allow);
  const get = (id: string) => initial.requests.ownerGet(source.threadId, id);
  const cancel = (id: string) => initial.requests.ownerCancel(source.threadId, id, get(id).revision);
  return { ...initial, home, repo, protections, source, unrelated, target, journal, send, get, cancel, reopen };
}

function logEvents(h: ReturnType<typeof makeHarness>, id: string): PersistedEvent[] {
  const log = h.store.log(id);
  return log.read(1, log.lastSeq);
}

type LogBody = EventBody extends infer Body ? Body extends EventBody ? Omit<Body, 'turnId'> : never : never;

function append(h: ReturnType<typeof makeHarness>, threadId: string, turnId: string, ...bodies: LogBody[]) {
  const log = h.store.log(threadId);
  for (const body of bodies) log.append({ ...body, threadId, turnId, seq: log.lastSeq + 1, ts: new Date().toISOString() });
}

const completed = { type: 'turn.completed', outcome: 'completed', durationMs: 10 } as const;

test('a cancelled delivery keeps its exact late ThreadStore answer without returning it or rerunning', async t => {
  const f = fixture(t);
  const { requestId } = await f.send();
  await tick();
  const cli = f.h.adapter.last;
  cli.init();
  assert.equal(cli.sent.length, 1);
  const cancelled = f.cancel(requestId);
  assert.equal(cancelled.state.status, 'cancelled');
  assert.equal(f.requests.ownerRead(f.source.threadId, requestId).result, undefined);
  assert.equal(cli.interrupts, 0);

  // The primary only reads a kept recipient after the draining peer proves ownership.
  let peer = false;
  const next = f.reopen({ skip: new Set([f.target.threadId]) }, id => peer && id === f.target.threadId);
  const runtime = new BotRuntime({ home: f.home, runner: () => next.h.runner, owner: () => 'runner',
    enabled: () => true, guarded: () => true, owns: () => true, peerOwns: id => peer && id === f.target.threadId });
  t.mock.method(runtime, 'requestsAvailable', () => true);
  t.mock.method(runtime, 'requests', () => next.requests);
  runtime.startRequests();
  t.after(() => runtime.stopRequests());
  cli.text('late-result', full);
  cli.result();
  await tick();
  next.requests.recover();
  assert.deepEqual(next.requests.ownerGet(f.source.threadId, requestId), JSON.parse(JSON.stringify(cancelled)));
  const completion = f.h.notes.find(note => note.method === 'thread.event' && note.params.threadId === f.target.threadId && note.params.event.type === 'turn.completed');
  assert.ok(completion);
  peer = true;
  next.h.runner.publish(completion);
  await tick();
  const saved = next.requests.ownerRead(f.source.threadId, requestId);
  assert.ok(saved.result?.whole, 'the cancelled request should retain its full result');
  assert.ok(saved.result.text === full, 'the result should include the exact final text');
  assert.equal(saved.row.state.status, 'cancelled');
  assert.equal(saved.row.revision, cancelled.revision + 1);
  const [answer] = logEvents(f.h, f.target.threadId).filter(event => event.type === 'assistant.text' && event.text === full);
  assert.ok(answer);
  assert.deepEqual(saved.row.state.reply?.result, {
    source: { threadId: f.target.threadId, seq: answer.seq },
    text: full.slice(0, 2_000), length: 23_402,
    hash: '6811d7afe801ddb69155f1749a68cc5edcc728ca23747930c750bd419ae4d129',
  });
  assert.equal(saved.row.state.reply?.turnId, answer.turnId);
  assert.doesNotMatch(readFileSync(f.journal, 'utf8'), /末尾/);
  assert.equal(f.protections.filter(kind => kind === 'retained').length, 1);
  next.h.runner.publish(completion);
  await tick();
  assert.deepEqual(next.requests.ownerRetry(f.source.threadId, requestId, saved.row.revision), saved.row);

  await f.h.runner.shutdown();
  await next.h.runner.shutdown();
  const restarted = f.reopen();
  restarted.requests.recover();
  await tick();
  assert.deepEqual(restarted.requests.ownerRead(f.source.threadId, requestId), saved);
  assert.throws(() => restarted.requests.ownerRead(f.unrelated.threadId, requestId), /another conversation/);
  assert.throws(() => restarted.requests.ownerRead(f.target.threadId, requestId), /another conversation/);
  assert.equal(cli.sent.length, 1);
  assert.equal(next.h.adapter.sessions.length + restarted.h.adapter.sessions.length, 0);
  assert.equal(logEvents(restarted.h, f.source.threadId).some(event => event.type === 'user.message' && event.botInput?.request?.id === requestId), false);
  assert.deepEqual(restarted.h.store.load(f.source.threadId)?.queue, []);
  assert.deepEqual(restarted.h.store.load(f.target.threadId)?.queue, []);
  assert.equal(f.protections.filter(kind => kind === 'retained').length, 1);

  const token = 'request-test-owner';
  const runner = restarted.h.runner;
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner, log: nullLogger,
    gate: new CallerGate({ runner }), methods: botRequestMethods(() => restarted.requests) });
  const { port } = await server.listen();
  const url = `ws://127.0.0.1:${port}/rpc`;
  const owner = await RunnerClient.connect(url, token);
  const thread = await RunnerClient.connect(url, threadKey(token, f.source.threadId), { threadId: f.source.threadId });
  t.after(async () => { owner.close(); thread.close(); await server.close(); });
  const params = { threadId: f.source.threadId, requestId };
  assert.deepEqual(await owner.call('bots.requests.get', params), JSON.parse(JSON.stringify(saved)));
  await assert.rejects(owner.call('bots.requests.get', { ...params, threadId: f.target.threadId }), /another conversation/);
  await assert.rejects(thread.call('bots.requests.get', params), /owner/);
});

for (const status of ['returning', 'uncertain'] as const) test(`cancelling ${status} preserves its already recorded reply`, async t => {
  const f = fixture(t);
  const { requestId } = await f.send();
  await tick();
  f.h.adapter.last.init();
  // An archived source holds the return; for uncertain, read failure must not
  // be mistaken for evidence that a reply was not sent.
  if (status === 'returning') f.h.runner.threads.get(f.source.threadId)!.rec.archivedAt = new Date().toISOString();
  else {
    const log = f.h.store.log(f.source.threadId);
    t.mock.method(log, 'read', () => { throw new Error('Source log unavailable'); });
  }
  f.h.adapter.last.text('early-answer', full);
  f.h.adapter.last.result();
  await tick();
  f.requests.recover(f.target.threadId);
  const before = f.get(requestId);
  assert.equal(before.state.status, status);
  const saved = f.requests.ownerRead(f.source.threadId, requestId).result;
  assert.deepEqual(saved, { text: full, whole: true });
  const row = f.cancel(requestId);
  assert.equal(row.state.status, 'cancelled');
  const retained = f.requests.ownerRead(f.source.threadId, requestId).result;
  assert.ok(retained?.whole && retained.text === saved.text, 'cancelling must not drop the recorded result');
  // A later observation, even with different text in the same turn, cannot
  // replace the immutable reference or increment revision again.
  const answer = logEvents(f.h, f.target.threadId).find(event => event.type === 'assistant.text' && event.text === full);
  assert.ok(answer?.turnId);
  append(f.h, f.target.threadId, answer.turnId, { type: 'assistant.text', itemId: 'duplicate', text: 'Different text' }, completed);
  const persisted = readFileSync(f.journal);
  f.requests.recover();
  assert.deepEqual(readFileSync(f.journal), persisted);
  assert.deepEqual(f.requests.ownerRead(f.source.threadId, requestId).result, saved);
  assert.equal(f.h.adapter.sessions.length, 1);
});

for (const kind of ['unstarted', 'other input', 'other turn', 'withheld', 'interrupted'] as const) test(`cancellation does not retain an answer for ${kind}`, async t => {
  const f = fixture(t);
  if (kind === 'unstarted') {
    f.h.runner.send(f.target.threadId, 'Unrelated work holds the queue');
    await tick();
  }
  const { requestId } = await f.send();
  await tick();
  const cli = f.h.adapter.last;
  cli.init();
  const threadId = f.target.threadId;
  const accepted = logEvents(f.h, threadId).find(event => event.type === 'user.message' && event.botInput?.request?.id === requestId);
  if (kind === 'withheld') {
    assert.ok(accepted);
    f.h.runner.threads.get(threadId)!.rec.withheldSeqs = [accepted.seq];
  }
  const row = f.cancel(requestId);
  const turnId = accepted?.turnId;
  if (kind === 'other input') {
    assert.ok(turnId);
    append(f.h, threadId, turnId, { type: 'user.message', text: 'Unrelated steering', images: [] },
      { type: 'assistant.text', itemId: 'unrelated', text: 'Unrelated answer' }, completed);
  } else if (kind === 'other turn') {
    assert.ok(turnId);
    append(f.h, threadId, 'different-turn', { type: 'assistant.text', itemId: 'unrelated', text: 'Unrelated answer' }, completed);
  } else {
    cli.text('not-a-result', 'Not an attributable finished answer');
    cli.result(kind === 'interrupted' ? 'interrupted' : 'completed');
    await tick();
  }
  f.requests.recover();
  assert.deepEqual(f.get(requestId), row);
  assert.equal(f.requests.ownerRead(f.source.threadId, requestId).result, undefined);
  assert.equal(f.protections.includes('retained'), false);
  assert.equal(cli.sent.length, 1);
  assert.deepEqual(f.h.store.load(threadId)?.queue, []);
});

test('cancellation uses the exact child continuation and never substitutes a waiting parent’s interim text', async t => {
  const f = fixture(t);
  const extra = new BotConversations(f.h.runner, f.repo, join(f.home, 'bots'));
  const reviewer = f.repo.create({ name: 'Reviewer' });
  const recipient = extra.create(reviewer.id, 'reviewer');
  const parent = await f.send();
  await tick();
  const parentCli = f.h.adapter.last;
  parentCli.init();
  const child = await f.requests.sendBot(f.target.threadId, { to: reviewer.id, name: 'child', text: 'Review it', when: 'queue' }, allow);
  await tick();
  const childCli = f.h.adapter.last;
  childCli.init();
  parentCli.text('interim', 'Still waiting for the reviewer.');
  parentCli.result();
  await tick();
  childCli.text('review', 'Keep the opening short.');
  childCli.result();
  await tick();
  f.requests.recover(recipient.threadId);
  await tick();
  assert.match(parentCli.sent.at(-1)?.text ?? '', /Keep the opening short/);
  const savedInput = logEvents(f.h, f.target.threadId).find(event => event.type === 'user.message' && event.botInput?.request?.id === child.requestId);
  assert.ok(savedInput?.turnId);
  const cancelled = f.cancel(parent.requestId);
  f.requests.recover();
  assert.deepEqual(f.get(parent.requestId), cancelled);
  parentCli.text('final', 'Revised opening.');
  parentCli.result();
  await tick();
  f.requests.recover();
  const { row, result } = f.requests.ownerRead(f.source.threadId, parent.requestId);
  assert.deepEqual(result, { text: 'Revised opening.', whole: true });
  assert.equal(row.state.status, 'cancelled');
  assert.equal(row.state.reply?.turnId, savedInput.turnId);
  assert.equal(parentCli.sent.length, 2);
  assert.equal(logEvents(f.h, f.source.threadId).some(event => event.type === 'user.message'), false);
});

test('real Runner protection refuses the old IPC supervisor before writing, then saves on the current supervisor', async t => {
  const f = fixture(t);
  const { requestId } = await f.send();
  await tick();
  const cli = f.h.adapter.last;
  cli.init();
  f.cancel(requestId);
  cli.text('late-answer', full);
  cli.result();
  await tick();
  await f.h.runner.shutdown();
  const previous = format - 1;
  const marker = join(f.home, 'bots-format.json');
  writeFileSync(marker, `${previous}\n`);
  const before = readFileSync(f.journal);
  const source = `
    import { makeHarness } from ${JSON.stringify(new URL('../../helpers/fakes.ts', import.meta.url).href)};
    import { BotRuntime } from ${JSON.stringify(new URL('../../../src/bots/runtime.ts', import.meta.url).href)};
    const [home, source, id] = process.argv.slice(1);
    const h = makeHarness(home);
    const runtime = new BotRuntime({ home, runner: () => h.runner, owner: () => 'runner', enabled: () => true, guarded: () => true, owns: () => true });
    const service = runtime.requests();
    const row = service.ownerGet(source, id);
    service.ownerRetry(source, id, row.revision);
    await h.runner.shutdown();
    process.disconnect();`;
  const supervise = async (version: number) => {
    const child = spawn(process.execPath, ['--input-type=module', '--eval', source, f.home, f.source.threadId, requestId], {
      env: { ...process.env, THREADBEAR_SUPERVISED: '1', THREADBEAR_BOT_FORMAT_GUARD: '1',
        THREADBEAR_BOT_FORMAT_GUARD_VERSION: String(version), THREADBEAR_BOT_FORMAT_HOME: f.home },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
    let stderr = '';
    child.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });
    const [code] = await once(child, 'close');
    return { code, stderr };
  };
  const old = await supervise(previous);
  assert.equal(old.code, 1, old.stderr);
  assert.match(old.stderr, /updated Bot supervisor/);
  assert.deepEqual(readFileSync(f.journal), before);
  assert.equal(readFileSync(marker, 'utf8').trim(), String(previous));
  const updated = await supervise(format);
  assert.equal(updated.code, 0, updated.stderr);
  assert.equal(readFileSync(marker, 'utf8').trim(), String(format));
  const reopened = f.reopen();
  assert.deepEqual(reopened.requests.ownerRead(f.source.threadId, requestId).result, { text: full, whole: true });
  const dir = join(f.home, 'runner');
  for (const [id, max] of [['previous', previous], ['current', format]] as const) {
    const compat = join(dir, 'releases', id, 'src', 'bots');
    mkdirSync(compat, { recursive: true });
    writeFileSync(join(compat, 'format.json'), '1\n');
    writeFileSync(join(compat, 'format-compatible.json'), JSON.stringify(Array.from({ length: max }, (_, i) => i + 1)));
  }
  assert.equal(launch.releaseCanUseBotData(dir, 'current'), true);
  assert.equal(launch.releaseCanUseBotData(dir, 'previous'), false);
});

test('the workspace requires envelope 14 only for a retained cancelled reply and protects it before staging', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const target = repo.create({ name: 'Writer' });
  const identity = repo.workspaceIdentity();
  const journal = join(root, 'requests.json');
  const requests = new RequestStateStore(root, () => {});
  const row = requests.admit({ id: 'request', targetBotId: target.id, when: 'queue', acceptedAt: new Date().toISOString(),
    sourceConversationId: 'origin', sourceThreadId: 'source-thread', targetConversationId: 'destination', targetThreadId: 'target-thread' });
  const cancelled = requests.advance(row.id, row.revision, { status: 'cancelled', reason: 'Cancelled by the owner' });
  const reply = { turnId: 'turn', replyId: 'bot-reply:request', result: { source: { threadId: row.targetThreadId, seq: 8 }, text: 'Exact retained reply' } };
  const moveId = 'transfer';
  const options = { moveId, identity, target: 'receiver', idle: () => true, threadFiles: [] };
  const versions: (number | undefined)[] = [];
  const sender = new BotWorkspaceTransfer(home, 'runner', n => versions.push(n));
  const legacy = sender.freeze({ ...options, moveId: 'legacy' });
  const legacyHome = tmpDir();
  const legacyReceiver = new BotWorkspaceTransfer(legacyHome, 'receiver', n => assert.equal(n, undefined));
  assert.equal(legacyReceiver.stage({ moveId: 'legacy', ...legacy }).format, 1);
  sender.closeSource({ state: 'cancelled', workspaceId: identity.workspaceId, ownerRunnerId: 'runner', epoch: identity.epoch, moveId: 'legacy' }, 'legacy');
  const withReply = { ...cancelled, state: { ...cancelled.state, reply } };
  const malformed = { ...withReply, state: { ...withReply.state, reply: { ...reply, result: { ...reply.result, source: { threadId: 'wrong', seq: 8 } } } } };
  assert.throws(() => readRequestJournal(JSON.stringify([malformed])), /Invalid Bot request row/);
  writeFileSync(journal, JSON.stringify([withReply]));
  const pack = sender.freeze(options);
  const [header, ...entries] = unarchive(pack.packed);
  const manifest = JSON.parse(header.data.toString('utf8')) as { format: number };
  assert.equal(manifest.format, envelope);
  assert.deepEqual(versions.filter(n => n !== undefined), [format]);
  const downgraded = archive([{ ...header, data: Buffer.from(JSON.stringify({ ...manifest, format: envelope - 1 })) }, ...entries]);
  const dest = tmpDir();
  const old = new BotWorkspaceTransfer(dest, 'receiver', n => {
    if (n === format) throw new Error('Old supervisor');
  });
  assert.throws(() => old.stage({ moveId, ...pack }), /Old supervisor/);
  assert.throws(() => old.stage({ moveId, packed: downgraded, checksum: sha256(downgraded) }), /required Bot workspace format/);
  assert.equal(old.progress(), undefined);
  assert.equal(existsSync(join(dest, 'bots', 'requests.json')), false);
  const staged: (number | undefined)[] = [];
  const receiver = new BotWorkspaceTransfer(dest, 'receiver', n => staged.push(n));
  assert.equal(receiver.stage({ moveId, ...pack }).format, envelope);
  assert.deepEqual(staged.filter(n => n !== undefined), [format]);
  receiver.accept({ state: 'claimed', moveId, workspaceId: identity.workspaceId, ownerRunnerId: 'receiver', epoch: identity.epoch + 1 }, moveId);
  assert.deepEqual(new RequestStateStore(join(dest, 'bots'), () => {}).get(row.id), withReply);
});

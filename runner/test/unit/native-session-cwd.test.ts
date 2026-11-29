import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { AcpAdapter } from '../../src/adapters/acp/adapter.ts';
import { ACP_AGENTS } from '../../src/adapters/acp/agents.ts';
import { ClaudeAdapter } from '../../src/adapters/claude/adapter.ts';
import { CodexAdapter } from '../../src/adapters/codex/adapter.ts';
import { SessionNotFoundError, type AdapterOutput, type AgentAdapter, type AgentSession, type StartSessionOptions } from '../../src/adapters/types.ts';
import { nullLogger } from '../../src/log.ts';
import { ProcessRegistry } from '../../src/proc.ts';
import { FakeCodex } from '../helpers/fake-app-server.ts';

const input = { id: 'group-input', text: 'Group prompt', images: [] };
const refusal = new Error('The Group work folder changed.');

function fixture(t: TestContext, provider: StartSessionOptions['account']['provider']) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-session-cwd-')));
  const cwd = path.join(root, 'selected ');
  fs.mkdirSync(cwd);
  const old = fs.mkdtempSync(path.join(root, 'old-'));
  const original = fs.statSync(cwd);
  const assertWorkingDirectory = () => {
    const current = fs.statSync(cwd);
    if (current.ino !== original.ino || current.dev !== original.dev) throw refusal;
  };
  const options: StartSessionOptions = {
    threadId: 'runner-thread', cwd, account: { id: `${provider}-fixture`, provider, title: 'Fixture', configDir: root },
    sessionId: 'released-native-session', resume: false, permissionMode: 'full', mediaDir: root, blobsDir: root, tmpDir: root,
    assertWorkingDirectory,
  };
  const outputs: AdapterOutput[] = [];
  const exited = Promise.withResolvers<Error | undefined>();
  const sessions: AgentSession[] = [];
  t.after(async () => {
    for (const s of sessions) await s.end({ hard: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root, cwd, old, options, outputs, exited: exited.promise,
    deps: { registry: new ProcessRegistry(root, nullLogger), log: nullLogger },
    replace() {
      // Keep the original directory alive so its inode cannot be reused.
      fs.renameSync(cwd, path.join(root, 'moved-aside'));
      fs.mkdirSync(cwd);
    },
    start(adapter: AgentAdapter, overrides: Partial<StartSessionOptions> = {}) {
      const session = adapter.start({ ...options, ...overrides }, {
        output: (out) => outputs.push(out),
        exited: exited.resolve,
        requestApproval: async () => ({ decision: 'deny' }),
        requestQuestion: async () => ({ answers: null }),
      });
      sessions.push(session);
      return session;
    },
  };
}

async function codex(t: TestContext) {
  const fake = await FakeCodex.create();
  t.after(() => fake.close());
  const f = fixture(t, 'codex');
  const adapter = new CodexAdapter({ ...f.deps, codexBinary: () => fake.bin,
    timings: { spawnRetryMs: 50, spawnRetryForMs: 5000, closingRetryStartMs: 20, closeWaitMs: 300 },
  });
  return { ...f, fake, adapter };
}

async function exitError(f: { exited: Promise<Error | undefined>; outputs: AdapterOutput[] }) {
  const error = await Promise.race([f.exited, delay(3000, undefined, { ref: false })]);
  assert.ok(error, 'the session should fail to start');
  assert.equal(f.outputs.some((out) => out.kind === 'session'), false, 'do not publish a native session on failure');
  assert.ok(!(error instanceof SessionNotFoundError), 'a folder refusal must not discard the released native session');
  return error;
}

test('Codex rechecks the work folder before spawning, including a spawn retry', async (t) => {
  const f = await codex(t);
  f.start(f.adapter);
  const first = await f.fake.next();
  await first.request('initialize');
  f.replace();
  first.exit(1);
  const next = await Promise.race([f.exited, f.fake.next(5000)]);
  assert.equal(next, refusal, 'do not attempt a second spawn in a replacement directory');
  assert.equal(f.fake.all.length, 1);
});

for (const method of ['thread/start', 'thread/resume'] as const) {
  test(`Codex rechecks after initialize, before ${method}`, async (t) => {
    const f = await codex(t);
    f.start(f.adapter, { resume: method === 'thread/resume' }).send(input);
    const conn = await f.fake.next();
    f.replace();
    await conn.init();
    const next = await Promise.race([f.exited, conn.request(method)]);
    assert.equal(next, refusal);
    assert.deepEqual(conn.sent(method), []);
    assert.deepEqual(conn.sent('turn/start'), []);
  });

  test(`Codex refuses an old effective cwd from ${method}, even if thread.cwd looks right`, async (t) => {
    const f = await codex(t);
    f.start(f.adapter, { resume: method === 'thread/resume' }).send(input);
    const conn = await f.fake.next();
    await conn.init();
    const request = await conn.request(method);
    assert.equal(request.params.cwd, f.cwd);
    conn.respond(request.id, { thread: { id: f.options.sessionId, cwd: f.cwd }, cwd: f.old });
    const next = await Promise.race([exitError(f), conn.request('turn/start')]);
    assert.match(String(next), /Codex.*working directory/i);
    assert.deepEqual(conn.sent('turn/start'), []);
    assert.deepEqual(conn.sent('thread/archive'), []);
    assert.deepEqual(conn.sent('thread/start'), method === 'thread/start' ? [request] : []);
  });
}

test('Codex rechecks the work folder before a closing-session retry', async (t) => {
  const f = await codex(t);
  f.start(f.adapter, { resume: true }).send(input);
  const conn = await f.fake.next();
  await conn.init();
  const resume = await conn.request('thread/resume');
  f.replace();
  conn.fail(resume.id, -32600, 'The thread is closing; retry thread/resume');
  const next = await Promise.race([f.exited, conn.request('thread/resume')]);
  assert.equal(next, refusal);
  assert.deepEqual(conn.sent('thread/resume'), [resume]);
  assert.deepEqual(conn.sent('thread/start'), []);
  assert.deepEqual(conn.sent('turn/start'), []);
});

test('Codex holds queued input even when an own turn finishes before resume confirms the cwd', async (t) => {
  const f = await codex(t);
  f.start(f.adapter, { resume: true }).send(input);
  const conn = await f.fake.next();
  await conn.init();
  const resume = await conn.request('thread/resume');
  const threadId = f.options.sessionId;
  const turn = { id: 'own-turn', items: [], error: null };
  conn.notify('thread/settings/updated', { threadId, threadSettings: { model: 'unverified-model' } });
  conn.notify('turn/started', { threadId, turn: { ...turn, status: 'inProgress' } });
  conn.notify('turn/completed', { threadId, turn: { ...turn, status: 'completed' } });
  // The reply to this request drains notifications through the adapter inbox.
  await conn.serverRequest('test/barrier', {});
  assert.deepEqual(conn.sent('turn/start'), [], 'a native notification cannot open the send gate');
  conn.respond(resume.id, { thread: { id: threadId }, cwd: f.old });
  assert.match((await exitError(f)).message, /Codex.*working directory/i);
  assert.deepEqual(conn.sent('turn/start'), []);
});

test('Codex resumes the released ID and dispatches the same input in the confirmed cwd', async (t) => {
  const f = await codex(t);
  const s = f.start(f.adapter, { resume: true });
  s.send(input);
  const conn = await f.fake.next();
  assert.equal(conn.hello.cwd, f.cwd);
  await conn.init();
  const resume = await conn.request('thread/resume');
  assert.equal(resume.params.cwd, f.cwd);
  assert.equal(resume.params.threadId, f.options.sessionId);
  conn.notify('thread/status/changed', { threadId: f.options.sessionId, status: { type: 'notLoaded' } });
  // The top-level cwd is the effective configuration; thread.cwd can be historical.
  conn.respond(resume.id, { thread: { id: f.options.sessionId, cwd: f.old }, cwd: f.cwd });
  const turn = await conn.request('turn/start');
  assert.equal(turn.params.threadId, f.options.sessionId);
  assert.equal(turn.params.clientUserMessageId, input.id);
  assert.equal(turn.params.cwd, undefined, 'no need to repeat a confirmed cwd');
  assert.deepEqual(conn.sent('thread/start'), []);
  assert.deepEqual(f.outputs.filter((out) => out.kind === 'session'), [{ kind: 'session', nativeSessionId: f.options.sessionId }]);
});

// Stand-in only: never launches an installed provider or reaches a model.
function fakePeer(root: string) {
  const wire = path.join(root, 'wire');
  const binary = path.join(root, 'fake-native.cjs');
  const release = path.join(root, 'release');
  fs.writeFileSync(wire, '');
  fs.writeFileSync(binary, `#!${process.execPath}\n${String.raw`
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { TB_WIRE, TB_RELEASE, TB_OPEN } = process.env;
const record = (value) => fs.appendFileSync(TB_WIRE, JSON.stringify(value) + '\n');
record({ method: '$spawn', params: { cwd: process.cwd() } });
createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line);
  record(message);
  const reply = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  if (message.method === 'initialize') {
    while (!fs.existsSync(TB_RELEASE)) await delay(5);
    reply({ protocolVersion: 1, agentInfo: { name: 'OpenCode', version: '2.3.0' }, agentCapabilities: TB_OPEN === 'session/resume' ? { sessionCapabilities: { resume: {} } } : { loadSession: true } });
  } else if (message.method === TB_OPEN) reply({ sessionId: 'released-native-session', modes: { currentModeId: 'build' } });
  else if (message.method === 'session/prompt') reply({ stopReason: 'end_turn' });
});
`}`, { mode: 0o700 });
  return {
    binary, env: { TB_WIRE: wire, TB_RELEASE: release }, release: () => fs.writeFileSync(release, ''),
    methods: () => fs.readFileSync(wire, 'utf8').split('\n').filter(Boolean).map((line) => (JSON.parse(line) as { method?: string }).method),
  };
}

async function until(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'timed out waiting for the native peer');
    await delay(5);
  }
}

for (const method of ['session/new', 'session/resume', 'session/load'] as const) {
  test(`ACP rechecks after initialize, before ${method}`, { skip: process.platform === 'win32' }, async (t) => {
    const f = fixture(t, 'opencode');
    const peer = fakePeer(f.root);
    const adapter = new AcpAdapter({ ...f.deps, binary: () => peer.binary, agent: ACP_AGENTS.opencode, timings: { closeWaitMs: 300 } });
    f.start(adapter, { resume: method !== 'session/new', env: { ...peer.env, TB_OPEN: method } }).send(input);
    await until(() => peer.methods().includes('initialize'));
    f.replace();
    peer.release();
    const error = await exitError(f);
    assert.equal(error, refusal);
    assert.deepEqual(peer.methods(), ['$spawn', 'initialize']);
  });
}

test('Antigravity rejects the exact cwd requirement before resolving or starting its binary', (t) => {
  const f = fixture(t, 'antigravity');
  let lookups = 0;
  const adapter = new AcpAdapter({ ...f.deps, agent: ACP_AGENTS.antigravity, binary: () => { lookups++; return undefined; } });
  assert.throws(() => f.start(adapter), /Antigravity.*working directory/i);
  assert.equal(adapter.supportsExactSessionCwd, false);
  assert.equal(lookups, 0);
  assert.throws(() => f.start(adapter, { assertWorkingDirectory: undefined }), /can't find Gemini/);
  assert.equal(lookups, 1, 'keep the ordinary Antigravity path');
});

test('Claude rejects an invalid folder before invoking the SDK', (t) => {
  const f = fixture(t, 'claude');
  const adapter = new ClaudeAdapter({ ...f.deps, claudePath: 'unused', queryFn: () => assert.fail('SDK called on an invalid folder') });
  f.replace();
  assert.throws(() => f.start(adapter, { resume: true }), (error) => error === refusal);
});

test('Claude rechecks when the SDK invokes its spawn callback', { skip: process.platform === 'win32' }, async (t) => {
  const f = fixture(t, 'claude');
  const peer = fakePeer(f.root);
  const adapter = new ClaudeAdapter({ ...f.deps, claudePath: peer.binary, queryFn: (request) => {
    assert.equal(request.options?.cwd, f.cwd);
    assert.equal(request.options?.resume, f.options.sessionId);
    f.replace();
    return query(request);
  } });
  // The SDK may report a spawn exception synchronously or through its iterator.
  let error: unknown;
  try { f.start(adapter, { resume: true, env: peer.env }); } catch (e) { error = e; }
  if (!error) error = await exitError(f);
  assert.match(String(error), /The Group work folder changed/);
  assert.deepEqual(peer.methods(), []);
});

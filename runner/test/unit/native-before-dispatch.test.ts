import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { AcpAdapter } from '../../src/adapters/acp/adapter.ts';
import { ACP_AGENTS } from '../../src/adapters/acp/agents.ts';
import { ClaudeAdapter } from '../../src/adapters/claude/adapter.ts';
import type { AdapterOutput, AgentSession, SessionSink, StartSessionOptions, UserInput } from '../../src/adapters/types.ts';
import { nullLogger } from '../../src/log.ts';
import { ProcessRegistry } from '../../src/proc.ts';

// Stdio peers only: the tests exercise the real SDK/ACP connections and
// capture the requests those peers actually received, not adapter internals.
const peer = String.raw`
const { appendFileSync, existsSync } = require('node:fs');
const { createInterface } = require('node:readline');
const { setTimeout: delay } = require('node:timers/promises');
const { TB_TEST_WIRE, TB_TEST_RELEASE, TB_TEST_SESSION } = process.env;
const send = (msg) => console.log(JSON.stringify(msg));
const values = { mode: 'build', model: 'fake/one', effort: 'low' };
const options = () => Object.entries(values).map(([id, currentValue]) => ({
  id, currentValue, type: 'select', category: id === 'effort' ? 'thought_level' : id,
  options: (id === 'effort' ? ['low', 'high'] : [currentValue]).map(value => ({ value })),
}));
createInterface({ input: process.stdin }).on('line', async line => {
  appendFileSync(TB_TEST_WIRE, line + '\n');
  const frame = JSON.parse(line);
  const claude = (msg) => send({ session_id: TB_TEST_SESSION, ...msg });
  if (frame.type === 'control_request') {
    claude({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: {} } });
  } else if (frame.type === 'user') {
    claude({ type: 'system', subtype: 'init', model: 'fixture-model' });
    claude({ type: 'command_lifecycle', state: 'started', command_uuid: frame.uuid });
    claude({ type: 'result', subtype: 'success', user_message_uuid: frame.uuid, duration_ms: 1 });
  }
  const reply = (result) => send({ jsonrpc: '2.0', id: frame.id, result });
  switch (frame.method) {
    case 'initialize':
      reply({ protocolVersion: 1, agentInfo: { name: 'OpenCode', version: '2.3.0' } });
      break;
    case 'session/new':
      reply({ sessionId: TB_TEST_SESSION, configOptions: options() });
      break;
    case 'session/set_config_option': {
      const { configId, value } = frame.params;
      values[configId] = value;
      if (configId === 'effort') while (!existsSync(TB_TEST_RELEASE)) await delay(10);
      reply({ configOptions: options() });
      break;
    }
    case 'session/prompt':
      reply({ stopReason: 'end_turn' });
  }
});
`;

function fixture(t: TestContext, provider: 'claude' | 'opencode') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-native-egress-'));
  const gate = path.join(root, 'release');
  const wire = path.join(root, 'wire.jsonl');
  const binary = path.join(root, 'fake-agent.cjs');
  fs.writeFileSync(binary, `#!${process.execPath}\n${peer}`, { mode: 0o700 });
  fs.writeFileSync(wire, '');
  const outputs: AdapterOutput[] = [];
  let session: AgentSession | undefined;
  t.after(async () => {
    fs.writeFileSync(gate, '');
    await session?.end({ hard: true });
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sessionId = crypto.randomUUID();
  const env = { TB_TEST_WIRE: wire, TB_TEST_RELEASE: gate, TB_TEST_SESSION: sessionId };
  const opts: StartSessionOptions = {
    threadId: 'thread', cwd: root, account: { id: `${provider}-fixture`, provider, configDir: root, title: 'Fixture' },
    permissionMode: 'full', sessionId, resume: false, mediaDir: root, blobsDir: root, tmpDir: root, env,
  };
  const sink: SessionSink = {
    output: (out) => outputs.push(out),
    requestApproval: async () => ({ decision: 'deny' }),
    requestQuestion: async () => ({ answers: null }),
    exited() {},
  };
  return {
    binary, opts, env, gate, outputs, deps: { registry: new ProcessRegistry(root, nullLogger), log: nullLogger },
    start: (adapter: ClaudeAdapter | AcpAdapter) => (session = adapter.start(opts, sink)),
    frames: () => fs.readFileSync(wire, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line) as {
      type?: string; uuid?: string; method?: string; params?: { configId?: string; value?: string };
    }),
  };
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() >= deadline) assert.fail('Timed out waiting for the native peer');
    await delay(10);
  }
}

const denied = 'group-input';
const normal: UserInput = { id: 'normal-input', text: 'Normal input', images: [] };
const reason = 'The Group work folder changed while this input was waiting.';
function guardedInput() {
  let valid = true;
  let calls = 0;
  const input: UserInput = {
    id: denied, text: 'Do not send this Group input', images: [],
    beforeDispatch() {
      calls++;
      if (!valid) throw new Error(reason);
    },
  };
  return { input, invalidate: () => { valid = false; }, calls: () => calls };
}

const results = (outputs: AdapterOutput[]) => outputs.flatMap((out) => out.kind === 'result' ? [out.result] : []);
function assertResults(outputs: AdapterOutput[]) {
  const [refused, succeeded] = results(outputs);
  assert.equal(refused.outcome, 'failed');
  assert.equal(refused.error, reason);
  assert.equal(refused.answers, denied);
  assert.deepEqual(refused.answered, [denied]);
  assert.deepEqual(refused.unreceived, [denied]);
  assert.equal(succeeded.outcome, 'completed');
  assert.equal(succeeded.answers, normal.id);
  assert.deepEqual(outputs.filter((out) => out.kind === 'inputAccepted'), [{ kind: 'inputAccepted', inputId: normal.id }]);
}

test('Claude checks guarded input on dequeue, skips the rejected SDK frame, and keeps streaming', async (t) => {
  const f = fixture(t, 'claude');
  let requested = false;
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const session = f.start(new ClaudeAdapter({ ...f.deps, claudePath: f.binary, queryFn: ({ prompt, options }) => query({
    options,
    prompt: typeof prompt === 'string' ? prompt : (async function* () {
      requested = true;
      await release.promise;
      yield* prompt;
    })(),
  }) }));
  const guard = guardedInput();
  await until(() => requested);
  session.send(guard.input);
  assert.equal(guard.calls(), 0, 'send() is too early to check the folder');
  guard.invalidate();
  session.send(normal);
  release.resolve();
  await until(() => results(f.outputs).length >= 2);
  const frames = f.frames().filter((frame) => frame.type === 'user');
  assert.deepEqual(frames.map((frame) => frame.uuid), [normal.id], 'only the normal input reached Claude');
  assert.equal(guard.calls(), 1);
  assertResults(f.outputs);
});

test('ACP checks guarded input after async settings, skips the rejected prompt, and keeps the preamble', async (t) => {
  const f = fixture(t, 'opencode');
  f.opts.instructions = 'Preamble for the first native prompt';
  const session = f.start(new AcpAdapter({ ...f.deps, agent: ACP_AGENTS.opencode, binary: () => f.binary,
    env: f.env, timings: { closeWaitMs: 300 },
  }));
  await until(() => f.outputs.some((out) => out.kind === 'session'));
  await session.setPermissionMode('plan');
  await session.setModel('fake/two');
  await session.setEffort('high');
  const guard = guardedInput();
  session.send(guard.input);
  const settings = () => f.frames().filter((frame) => frame.method === 'session/set_config_option').map((frame) => frame.params?.configId);
  await until(() => settings().includes('effort'));
  assert.deepEqual(settings(), ['mode', 'model', 'effort']);
  assert.equal(guard.calls(), 0, 'settings have not finished applying');
  guard.invalidate();
  session.send(normal);
  fs.writeFileSync(f.gate, '');
  await until(() => results(f.outputs).length >= 2);
  assert.deepEqual(f.frames().filter((frame) => frame.method === 'session/prompt').map((frame) => frame.params), [{
    sessionId: f.opts.sessionId,
    prompt: [{ type: 'text', text: f.opts.instructions }, { type: 'text', text: normal.text }],
  }], 'only the normal input reached ACP, with the original session preamble');
  assert.equal(guard.calls(), 1);
  assertResults(f.outputs);
});

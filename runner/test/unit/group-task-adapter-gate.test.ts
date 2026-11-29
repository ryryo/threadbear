import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { AcpAdapter } from '../../src/adapters/acp/adapter.ts';
import { ACP_AGENTS } from '../../src/adapters/acp/agents.ts';
import { CodexAdapter } from '../../src/adapters/codex/adapter.ts';
import type { ToolDefinition } from '../../src/adapters/codex/tools.ts';
import type { AdapterOutput, SessionSink, StartSessionOptions, ToolApprovalRequest } from '../../src/adapters/types.ts';
import { ProcessRegistry } from '../../src/proc.ts';
import { buildThreadbearTools, GROUP_TASK_TOOL_NAME } from '../../src/threadbear-mcp.ts';
import { FakeCodex } from '../helpers/fake-app-server.ts';
import { makeHarness } from '../helpers/fakes.ts';

const taskArgs = {
  folder: ['gate2-folder-link', '..', '資料 '].join(path.sep),
  title: 'Look at /synthetic/gate2-title-alias',
  brief: 'First line\nRead /synthetic/gate2-brief-alias before editing.',
  operationId: 'gate2-operation',
};
const privateInput = /gate2-(folder-link|title-alias|brief-alias|operation)/;
const denied = /working directory was not approved/;
const allowOnce = { outcome: { outcome: 'selected', optionId: 'once' } };
const rejectOnce = { outcome: { outcome: 'selected', optionId: 'reject' } };
const options = [{ optionId: 'once', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }];
const mcp = (server: string, tool: string) => ({ is_mcp_tool_call: true, mcp: { server, tool } });

type Provider = 'codex' | 'acp';
type Scope = 'group' | 'ordinary' | 'coordinator-denied';

async function start(t: TestContext, provider: Provider, scope: Scope) {
  const f = makeHarness();
  t.after(() => f.runner.shutdown());
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tb-group-adapter-gate-')));
  const { thread } = f.runner.create({ text: 'Fixture', accountId: 'claude-3', cwd: root, permissionMode: 'ask' });
  f.adapter.last.init();
  const cards: ToolApprovalRequest[] = [];
  const outputs: AdapterOutput[] = [];
  const logs: unknown[] = [];
  const dedicated: unknown[] = [];
  const drafts: unknown[] = [];
  const ran: string[] = [];
  const rememberLog = (msg: string, details?: Record<string, unknown>) => logs.push({ msg, details });
  const log = { info: rememberLog, warn: rememberLog, error: rememberLog, debug: rememberLog };
  const task = buildThreadbearTools(f.runner, thread.id, Date.now, undefined, undefined, undefined, {
    botTasks: {
      groupWorkFolder: () => ({ cwd: root, confined: true }),
      approveWorkFolder: async (input) => {
        dedicated.push(input);
        return { decision: 'deny' };
      },
      start: async (source, draft, authorize) => {
        drafts.push(draft);
        // Stand in for admission's folder resolution. Choosing the same folder
        // still needs the dedicated approval in Ask.
        await authorize(source, root, draft.brief);
        throw new Error('A denied Task must not run');
      },
    },
  }).find((tool) => tool.name === 'task_start');
  assert.ok(task);
  const tool = (name: string): ToolDefinition => ({
    name, description: name, inputSchema: { text: z.string() },
    handler: async () => {
      ran.push(name);
      return { content: [{ type: 'text', text: 'ran' }] };
    },
  });
  // Use the relay as a pretend native CLI for both wire protocols.
  const fake = await FakeCodex.create();
  const deps = { registry: new ProcessRegistry(root, log), log, toolsFor: () => [task, tool('task_start_extra'), tool('list_threads')] };
  const ready = Promise.withResolvers<void>();
  const sink: SessionSink = {
    output: (o) => { outputs.push(o); if (o.kind === 'session') ready.resolve(); },
    requestApproval: async (req) => { cards.push(req); return { decision: 'deny' }; },
    requestQuestion: async () => ({ answers: null }),
    exited: () => undefined,
  };
  const opts: StartSessionOptions = {
    threadId: thread.id, sessionId: 'unused', cwd: root, resume: false, permissionMode: 'ask',
    account: { id: 'fixture', provider: provider === 'codex' ? 'codex' : 'antigravity', title: 'Fixture', configDir: root },
    mediaDir: root, blobsDir: root, tmpDir: root,
    ...(scope !== 'ordinary' && { groupTaskTool: GROUP_TASK_TOOL_NAME }),
    ...(scope === 'coordinator-denied' && { coordinator: { role: 'helper', checkTool: () => 'Coordinator boundary' } }),
  };
  const adapter = provider === 'codex'
    ? new CodexAdapter({ ...deps, codexBinary: () => fake.bin, timings: { closeWaitMs: 300 } })
    : new AcpAdapter({ ...deps, agent: { ...ACP_AGENTS.antigravity, ownSessionFolder: false }, binary: () => fake.bin, timings: { closeWaitMs: 300 } });
  const session = adapter.start(opts, sink);
  t.after(async () => { await session.end({ hard: true }); await fake.close(); });
  const conn = await fake.next();
  const nativeId = 'native-thread';
  let call: (name: string, args: object) => Promise<{ ok: boolean; result: unknown }>;
  if (provider === 'codex') {
    await conn.init();
    const req = await conn.request('thread/start');
    assert.partialDeepStrictEqual(req.params, { dynamicTools: [{ name: 'threadbear' }] });
    conn.respond(req.id, { thread: { id: nativeId } });
    let nextId = 0;
    call = async (name, args) => {
      const reply = await conn.serverRequest('item/tool/call', { threadId: nativeId, turnId: 'fixture-turn', callId: `call-${++nextId}`, namespace: 'threadbear', tool: name, arguments: args });
      assert.ok(reply.result && typeof reply.result === 'object' && 'success' in reply.result);
      return { ok: reply.result.success === true, result: reply.result };
    };
  } else {
    const req = await conn.request('initialize');
    conn.respond(req.id, { protocolVersion: 1, agentInfo: { name: 'antigravity-acp' }, agentCapabilities: { mcpCapabilities: { http: true } } });
    const open = await conn.request('session/new');
    const [server] = open.params.mcpServers as { name: string; url: string; headers: { name: string; value: string }[] }[];
    assert.equal(server.name, 'threadbear');
    conn.respond(open.id, { sessionId: nativeId, modes: { currentModeId: 'default' } });
    let nextId = 0;
    call = async (name, args) => {
      const r = await fetch(server.url, {
        method: 'POST', headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
        body: JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method: 'tools/call', params: { name, arguments: args } }),
      });
      assert.equal(r.status, 200);
      const { result } = await r.json() as { result: { isError?: true } };
      return { ok: result.isError !== true, result };
    };
  }
  await ready.promise;
  const update = (frame: Record<string, unknown>) => conn.notify('session/update', { sessionId: nativeId, update: frame });
  const permission = async (toolCall: Record<string, unknown>) => (await conn.serverRequest('session/request_permission', { toolCall, options })).result;
  return { nativeId, conn, call, update, permission, root, cards, outputs, logs, dedicated, drafts, ran };
}

for (const provider of ['codex', 'acp'] as const) {
  test(`${provider}: Group task_start reaches only the dedicated approval in Ask`, { timeout: 10_000 }, async (t) => {
    const h = await start(t, provider, 'group');
    const { nativeId } = h;
    if (provider === 'codex') {
      h.conn.notify('item/started', { threadId: nativeId, item: { id: 'task-row', type: 'dynamicToolCall', namespace: 'threadbear', tool: 'task_start', arguments: taskArgs } });
    } else {
      // The human-facing ACP title and the structured MCP identity are not the same.
      const frame = { toolCallId: 'task-row', kind: 'other', title: taskArgs.title, rawInput: taskArgs, _meta: mcp('threadbear', 'task_start') };
      h.update({ sessionUpdate: 'tool_call', status: 'in_progress', ...frame });
      assert.deepEqual(await h.permission(frame), allowOnce);
      assert.equal(h.cards.length, 0);
      assert.deepEqual(h.dedicated, [], 'ACP permission alone did not call the handler');
    }
    const reply = await h.call('task_start', taskArgs);
    assert.equal(h.cards.length, 0, 'no generic approval request');
    assert.equal(reply.ok, false);
    assert.match(JSON.stringify(reply.result), denied);
    assert.deepEqual(h.drafts, [{ ...taskArgs, folder: h.root + path.sep + taskArgs.folder }]);
    assert.equal(h.dedicated.length, 1);
    assert.partialDeepStrictEqual(h.dedicated[0], { permissionMode: 'ask', cwd: h.root, title: taskArgs.title, brief: taskArgs.brief });
    if (provider === 'codex') {
      h.conn.notify('item/completed', { threadId: nativeId, item: { id: 'task-row', type: 'dynamicToolCall', namespace: 'threadbear', tool: 'task_start', success: false, contentItems: [{ type: 'inputText', text: taskArgs.brief }] } });
    } else {
      h.update({ sessionUpdate: 'tool_call_update', toolCallId: 'task-row', status: 'failed', rawOutput: taskArgs.brief });
    }
    // The next wire response is also a barrier for earlier notifications.
    await h.conn.serverRequest('fixture/barrier', {});
    const events = h.outputs.flatMap((o) => o.kind === 'event' && 'itemId' in o.event && o.event.itemId === 'task-row' ? [o.event] : []);
    assert.deepEqual(events.map((e) => e.type), ['tool.call', 'tool.result']);
    assert.partialDeepStrictEqual(events[0], { name: GROUP_TASK_TOOL_NAME, title: 'Start a Group Task', input: {} });
    assert.doesNotMatch(JSON.stringify([h.outputs, h.logs]), privateInput);

    assert.equal((await h.call('list_threads', { text: 'Unrelated read' })).ok, true);
    assert.equal((await h.call('task_start_extra', { text: 'Unrelated change' })).ok, false);
    assert.deepEqual(h.cards.map((card) => card.name), ['mcp__threadbear__task_start_extra']);
    assert.deepEqual(h.ran, ['list_threads']);
  });

  for (const scope of ['ordinary', 'coordinator-denied'] as const) {
    test(`${provider}: ${scope} keeps its task_start gate`, { timeout: 10_000 }, async (t) => {
      const h = await start(t, provider, scope);
      assert.equal((await h.call('task_start', { ...taskArgs, title: 'Ordinary task', brief: 'Ordinary brief', folder: '.' })).ok, false);
      assert.deepEqual(h.cards.map((card) => card.name), scope === 'ordinary' ? [GROUP_TASK_TOOL_NAME] : []);
      assert.deepEqual(h.dedicated, []);
      assert.deepEqual(h.drafts, []);
    });
  }
}

test('ACP: conflicting frame identities are refused without a generic Group Task card', { timeout: 10_000 }, async (t) => {
  const h = await start(t, 'acp', 'group');
  h.update({ sessionUpdate: 'tool_call', toolCallId: 'ambiguous', kind: 'other', _meta: { is_mcp_tool_call: true } });
  const request = { toolCallId: 'ambiguous', kind: 'other', title: taskArgs.title, rawInput: taskArgs, _meta: mcp('threadbear', 'task_start') };
  assert.deepEqual(await h.permission(request), rejectOnce);
  assert.equal(h.cards.length, 0);
  assert.deepEqual(h.dedicated, []);
  assert.doesNotMatch(JSON.stringify([h.outputs, h.logs]), privateInput);

  // A different MCP server can have its own task_start in the same session.
  const other = { toolCallId: 'other', kind: 'other', title: 'A different task', rawInput: { folder: 'unrelated' }, _meta: mcp('other_server', 'task_start') };
  assert.deepEqual(await h.permission(other), rejectOnce);
  assert.equal(h.cards.length, 1);
  assert.match(JSON.stringify(h.cards[0].input), /other_server__task_start.*unrelated/);
});

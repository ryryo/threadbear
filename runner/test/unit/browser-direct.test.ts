import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DesktopBrowserBroker, type BrowserCommand } from '../../src/browser-direct.ts';
import { identifyDesktopPeer } from '../../src/browser-desktop-peer.ts';
import { buildThreadbearTools } from '../../src/threadbear-mcp.ts';
import { CodexTools, type ToolDefinition } from '../../src/adapters/codex/tools.ts';
import { makeHarness } from '../helpers/fakes.ts';

test('a result can only settle its original desktop request once', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  let id = '';
  const outcome = broker.run(desktop, 'thread-a', { action: 'click', tab: 'tab-a', ref: 'ref' }, undefined, (request) => {
    id = request.id;
    assert.equal(request.thread, 'thread-a');
    assert.equal(request.action, 'click');
    if (request.action === 'click') assert.equal(request.tab, 'tab-a');
  });
  assert.equal(broker.complete({}, id, { status: 'done' }), false);
  assert.equal(broker.complete(desktop, id, { status: 'done', png: 'iVBORw0KGgo=' }), false);
  assert.equal(broker.complete(desktop, id, { status: 'done' }), true);
  assert.equal(broker.complete(desktop, id, { status: 'done' }), false);
  assert.deepEqual(await outcome, { status: 'done' });
});

test('desktop replacement does not replay a possibly dispatched mutation', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  let sent = 0;
  const outcome = broker.run(desktop, 'thread-a', { action: 'open', url: 'https://example.com' }, undefined, () => { sent++; });
  broker.disconnected(desktop);
  assert.equal((await outcome).status, 'outcome_unknown');
  assert.equal(sent, 1);
});

test('OS process-generation and bundle checks reject moved sockets and replaced apps', async () => {
  const original = { pid: 14, started: 'generation-1' };
  const executable = '/Applications/Threadbear GPUI.app/Contents/MacOS/threadbear-gpui';
  const code = { executable, hash: '3'.repeat(40) };
  const identity = (second = original, running = code) => {
    let calls = 0;
    return identifyDesktopPeer({
      holder: async () => (++calls === 1 ? original : second),
      bundle: async () => code,
      process: async () => running,
    });
  };
  assert.equal(await identity(), true);
  assert.equal(await identity({ ...original, started: 'generation-2' }), false);
  assert.equal(await identity({ ...original, pid: 15 }), false);
  assert.equal(await identity(original, { ...code, hash: '7'.repeat(40) }), false);
  assert.equal(await identity(original, { ...code, executable: '/tmp/threadbear-gpui' }), false);
});

test('provider tools keep the usual permission policy and preserve a screenshot as image content', async () => {
  const h = makeHarness();
  const { thread } = h.runner.create({ text: 'Browser', accountId: 'claude-3' });
  const commands: BrowserCommand[] = [];
  const png = 'iVBORw0KGgo=';
  const tools = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, {
    provider: 'codex', browser: async command => {
      commands.push(command);
      return command.action === 'screenshot' ? { status: 'done', png } : { status: 'done' };
    },
  });
  let mode: 'ask' | 'full' = 'ask';
  let asks = 0;
  const codex = new CodexTools(tools as ToolDefinition[], {
    requestApproval: async () => { asks++; return { decision: 'deny' }; },
    cwd: () => h.home, mode: () => mode, rules: () => [], addRules: () => {},
  });
  const invoke = (tool: string, args: BrowserCommand) => codex.call({
    threadId: 'unused', turnId: 'unused', callId: 'fixture', namespace: 'threadbear', tool, arguments: args,
  }, { fromChild: false, signal: new AbortController().signal });
  const screenshot = { action: 'screenshot', tab: 'tab-abc-1' } as const;
  const image = await invoke('browser_read', screenshot);
  assert.equal(image.success, true);
  assert.deepEqual(image.contentItems.at(-1), { type: 'inputImage', imageUrl: `data:image/png;base64,${png}` });
  assert.equal(asks, 0);
  const navigate = { action: 'navigate', url: 'https://example.com/', tab: 'tab-abc-1' } as const;
  assert.equal((await invoke('browser_act', navigate)).success, false);
  assert.equal(asks, 1);
  assert.deepEqual(commands, [screenshot]);
  mode = 'full';
  assert.equal((await invoke('browser_act', navigate)).success, true);
  assert.equal(asks, 1);
  assert.deepEqual(commands, [screenshot, navigate]);
});

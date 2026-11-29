import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserAct, browserDirectSupports, browserRead, DesktopBrowserBroker, readBrowserDirectOperations, type BrowserCommand } from '../../src/browser-direct.ts';
import { identifyDesktopPeer } from '../../src/browser-desktop-peer.ts';
import { buildThreadbearTools } from '../../src/threadbear-mcp.ts';
import { CodexTools, type ToolDefinition } from '../../src/adapters/codex/tools.ts';
import { makeHarness } from '../helpers/fakes.ts';
import { makePng } from '../helpers/png.ts';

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

test('native keyboard requires an exact tab and supported committed input', () => {
  const target = { action: 'native_keyboard', tab: 'tab-abc-1', ref: 'a-b:1' } as const;
  const command = browserAct.parse({ ...target, text: 'aé😀\n' });
  assert.equal(browserDirectSupports(command), false);
  const peers = readBrowserDirectOperations(['native_pointer', 'native_keyboard']);
  assert.equal(browserDirectSupports(command, peers), true);
  assert.equal(browserAct.safeParse({ ...target, key: 'Enter', modifiers: ['shift'] }).success, true);
  for (const input of [
    { text: '' }, { text: 'a\tb' }, { key: 'Tab' }, { key: 'Enter', modifiers: ['meta'] },
    { text: 'a', key: 'Enter' }, { text: 'a', modifiers: ['shift'] },
  ]) assert.equal(browserAct.safeParse({ ...target, ...input }).success, false);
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

test('only an open on a desktop with the startup extension has the longer deadline', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const extensions = readBrowserDirectOperations(['open_wait', 'unknown', 'open_wait']);
  assert.deepEqual([...extensions], ['open_wait']);
  assert.deepEqual([...readBrowserDirectOperations('open_wait')], []);
  const open = { action: 'open', url: 'https://example.com/' } as const;
  const cases = [
    { command: open, limit: 12_000, operations: undefined },
    { command: open, limit: 70_000, operations: extensions },
    { command: { action: 'list' } as const, limit: 12_000, operations: extensions },
  ];
  for (const { command, limit, operations } of cases) {
    const before = Date.now();
    const result = await broker.run(desktop, 'thread-a', command, undefined, request => {
      assert.ok(request.deadline >= before + limit);
      assert.ok(request.deadline <= Date.now() + limit);
      const response = command.action === 'open'
        ? { status: 'done', tab: 'tab-abc-1' }
        : { status: 'done', tabs: [], visibleTab: null };
      assert.equal(broker.complete(desktop, request.id, response), true);
    }, undefined, operations);
    assert.equal(result.status, 'done');
  }
});

test('save is an optional true on capture actions only', () => {
  const base = { action: 'capture', tab: 'tab-abc-1', format: 'png' } as const;
  assert.equal(browserRead.safeParse({ ...base, save: true }).success, true);
  assert.equal(browserRead.safeParse({ ...base, save: false }).success, false);
  assert.equal(browserRead.safeParse({ ...base, save: 'yes' }).success, false);
  assert.equal(browserRead.safeParse({ action: 'capture_full_page', tab: 'tab-abc-1', save: true }).success, true);
  assert.equal(browserRead.safeParse({ action: 'screenshot', tab: 'tab-abc-1', save: true }).success, false);
  const peer = readBrowserDirectOperations(['capture', 'capture_full_page']);
  assert.equal(browserDirectSupports(browserRead.parse({ ...base, save: true }), peer), true);
  assert.equal(browserDirectSupports(browserRead.parse({ action: 'capture_full_page', tab: 'tab-abc-1', save: true }), peer), true);
});

test('history is typed, local to an exact tab, and requires desktop capability', () => {
  const oldPeer = readBrowserDirectOperations(['open_wait']);
  const newPeer = readBrowserDirectOperations(['open_wait', 'history']);
  const history = browserAct.parse({ action: 'history', tab: 'tab-abc-1', operation: 'reload_without_cache' });
  assert.equal(browserDirectSupports(history, oldPeer), false);
  assert.equal(browserDirectSupports(history, newPeer), true);
  assert.equal(browserDirectSupports({ action: 'list' }, oldPeer), true);
  assert.equal(browserAct.safeParse({ ...history, url: 'https://example.com/' }).success, false);
  assert.equal(browserAct.safeParse({ ...history, operation: 'eval' }).success, false);
});

test('an isolated open requires a peer that can create a temporary profile', () => {
  const url = 'https://example.com/';
  const ordinary = browserAct.parse({ action: 'open', url });
  const isolated = browserAct.parse({ action: 'open', url, isolated: true });
  const older = readBrowserDirectOperations(['open_wait']);
  const newer = readBrowserDirectOperations(['open_wait', 'isolated_profile']);
  assert.equal(browserDirectSupports(ordinary, older), true);
  assert.equal(browserDirectSupports(isolated, older), false);
  assert.equal(browserDirectSupports(isolated, newer), true);
  assert.equal(browserAct.safeParse({ action: 'open', url, isolated: false }).success, false);
  assert.equal(browserAct.safeParse({ action: 'open', url, profile: '../profile' }).success, false);
});

test('image capture negotiates support and refuses a mismatched return format', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const clip = { x: 0, y: 5, width: 4, height: 3 };
  const command = browserRead.parse({ action: 'capture', tab: 'tab-abc-1', format: 'jpeg', clip });
  assert.equal(browserRead.safeParse({ ...command, clip: { ...clip, width: 0 } }).success, false);
  assert.equal(browserRead.safeParse({ ...command, format: 'gif' }).success, false);
  assert.equal(browserDirectSupports(command), false);
  const ops = readBrowserDirectOperations(['capture']);
  assert.equal(browserDirectSupports(command, ops), true);
  const outcome = broker.run(desktop, 'thread-a', command, undefined, request => {
    const size = { width: 8, height: 6 };
    assert.equal(broker.complete(desktop, request.id, { status: 'done', image: {
      ...size, mimeType: 'image/png', data: 'iVBORw0KGgo=',
    } }), false);
    assert.equal(broker.complete(desktop, request.id, { status: 'done', image: {
      ...size, mimeType: 'image/jpeg', data: '/9j/2Q==',
    } }), true);
  }, undefined, ops);
  assert.equal((await outcome).image?.mimeType, 'image/jpeg');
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
      if (command.action === 'screenshot') return { status: 'done', png };
      if (command.action === 'capture_full_page' && command.save) {
        return {
          status: 'done',
          image: { data: png, mimeType: 'image/png', width: 2, height: 3 },
          saved: { status: 'saved', artifact: {
            id: 'browser-abcd', mediaType: 'image/png', width: 2, height: 3, bytes: 8,
          } },
        };
      }
      return { status: 'done' };
    },
  });
  let mode: 'ask' | 'full' = 'ask';
  let asks = 0;
  const codex = new CodexTools(tools as ToolDefinition[], {
    requestApproval: async () => { asks++; return { decision: 'deny' }; },
    cwd: () => h.home, mode: () => mode, rules: () => [], addRules: () => {},
  });
  const invoke = (tool: string, args: Record<string, unknown>) => codex.call({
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
  const save = { action: 'capture_full_page', tab: 'tab-abc-1', save: true } as const;
  const captured = await invoke('browser_read', save);
  assert.equal(captured.success, true);
  const receipt = captured.contentItems.find(item => item.type === 'inputText');
  assert.ok(receipt);
  assert.equal(JSON.parse(receipt.text).saved.artifact.id, 'browser-abcd');
  assert.deepEqual(captured.contentItems.at(-1), { type: 'inputImage', imageUrl: `data:image/png;base64,${png}` });
  assert.deepEqual(commands, [screenshot, navigate, save]);

  const tab = screenshot.tab;
  const rawScript = { action: 'evaluate', tab, script: '1 + 1' };
  const rawProtocol = { action: 'cdp', tab, method: 'Runtime.evaluate', params: { expression: '1 + 1' } };
  assert.equal((await invoke('browser_read', rawScript)).success, false);
  assert.equal((await invoke('browser_act', rawScript)).success, false);
  assert.equal((await invoke('browser_act', rawProtocol)).success, false);
  assert.equal((await invoke('browser_cdp', rawProtocol)).success, false);
  assert.equal(browserRead.safeParse({ ...screenshot, script: rawScript.script }).success, false);
  assert.deepEqual(commands, [screenshot, navigate, save], 'untyped requests never reach the desktop');
});

test('save keeps its decision Runner-side and attaches only the original reply path-free', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const png = makePng(2, 2);
  const command = browserRead.parse({ action: 'capture', tab: 'tab-abc-1', format: 'png', save: true });
  let id = '';
  let retained = 0;
  const outcome = broker.run(desktop, 'thread-a', command, undefined, (request) => {
    id = request.id;
    assert.equal('save' in request, false, 'save is stripped before the desktop');
  }, undefined, undefined, (image, context) => {
    retained++;
    assert.equal(context.id, id);
    assert.equal(context.thread, 'thread-a');
    assert.equal(context.tab, 'tab-abc-1');
    return {
      status: 'saved',
      artifact: {
        id: 'browser-image-1', mediaType: image.mimeType,
        width: image.width, height: image.height, bytes: png.length,
      },
    };
  });
  const image = { data: png.toString('base64'), mimeType: 'image/png', width: 2, height: 2 };
  const desktopClaim = {
    status: 'done',
    image,
    saved: { status: 'saved', artifact: { id: 'desktop-claim' } },
  };
  assert.equal(broker.complete({}, id, desktopClaim), false, 'wrong desktop');
  assert.equal(broker.complete(desktop, 'not-the-request', desktopClaim), false, 'wrong request');
  assert.equal(broker.complete(desktop, id, desktopClaim), true);
  const result = await outcome;
  assert.equal(retained, 1);
  assert.deepEqual(result.image, image);
  assert.deepEqual(result.saved, {
    status: 'saved',
    artifact: { id: 'browser-image-1', mediaType: 'image/png', width: 2, height: 2, bytes: png.length },
  });
  assert.ok(!JSON.stringify(result).includes('path'), 'no path or temporary path is exposed');
  assert.ok(!JSON.stringify(result).includes('desktop-claim'), 'the desktop cannot claim an artifact');
});

test('capture_full_page save attaches only Runner metadata to the original PNG', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const png = makePng(5, 3);
  const image = { data: png.toString('base64'), mimeType: 'image/png', width: 5, height: 3 };
  let id = '';
  const outcome = broker.run(
    desktop,
    'thread-a',
    browserRead.parse({ action: 'capture_full_page', tab: 'tab-abc-1', save: true }),
    undefined,
    (request) => {
      id = request.id;
      assert.equal('save' in request, false);
    },
    undefined,
    undefined,
    (original) => ({
      status: 'saved',
      artifact: {
        id: 'full-page-1', mediaType: original.mimeType,
        width: original.width, height: original.height, bytes: png.length,
      },
    }),
  );
  assert.equal(broker.complete(desktop, id, { status: 'done', image }), true);
  const result = await outcome;
  assert.deepEqual(result.image, image);
  assert.deepEqual(result.saved, {
    status: 'saved',
    artifact: { id: 'full-page-1', mediaType: 'image/png', width: 5, height: 3, bytes: png.length },
  });
  assert.ok(!JSON.stringify(result).includes('path'));
});

test('a save never runs after its original owner desktop disconnects', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const png = makePng(2, 2);
  const image = { data: png.toString('base64'), mimeType: 'image/png', width: 2, height: 2 };
  let id = '';
  let retained = 0;
  const outcome = broker.run(
    desktop,
    'thread-a',
    browserRead.parse({ action: 'capture', tab: 'tab-abc-1', format: 'png', save: true }),
    undefined,
    (request) => { id = request.id; },
    undefined,
    undefined,
    () => { retained++; return { status: 'not_saved', reason: 'must not run' }; },
  );
  broker.disconnected(desktop);
  assert.equal(broker.complete(desktop, id, { status: 'done', image }), false);
  assert.equal((await outcome).status, 'not_executed');
  assert.equal(retained, 0);
});

test('a save refusal or a late abort never changes the capture result', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const png = makePng(3, 2);
  const image = { data: png.toString('base64'), mimeType: 'image/png', width: 3, height: 2 };

  let id = '';
  const controller = new AbortController();
  let retained = 0;
  const aborted = broker.run(
    desktop,
    'thread-a',
    browserRead.parse({ action: 'capture_full_page', tab: 'tab-abc-1', save: true }),
    controller.signal,
    (request) => { id = request.id; },
    undefined,
    undefined,
    () => { retained++; return { status: 'not_saved', reason: 'No room' }; },
  );
  controller.abort();
  assert.equal(broker.complete(desktop, id, { status: 'done', image }), false);
  assert.equal((await aborted).status, 'not_executed');
  assert.equal(retained, 0, 'a late abort never starts a save');

  const refused = broker.run(
    desktop,
    'thread-a',
    browserRead.parse({ action: 'capture', tab: 'tab-abc-1', format: 'png', save: true }),
    undefined,
    (request) => { id = request.id; },
    undefined,
    undefined,
    () => ({ status: 'not_saved', reason: 'This thread has no room for another picture.' }),
  );
  assert.equal(broker.complete(desktop, id, { status: 'done', image }), true);
  const result = await refused;
  assert.equal(result.status, 'done');
  assert.deepEqual(result.image, image);
  assert.deepEqual(result.saved, {
    status: 'not_saved',
    reason: 'This thread has no room for another picture.',
  });
  assert.ok(!JSON.stringify(result).includes('path'));

  const unauthorized = broker.run(
    desktop,
    'thread-a',
    browserRead.parse({ action: 'capture', tab: 'tab-abc-1', format: 'png', save: true }),
    undefined,
    (request) => { id = request.id; },
    undefined,
    undefined,
    () => ({ status: 'not_saved', reason: 'The Browser capture is no longer authorized.' }),
  );
  assert.equal(broker.complete(desktop, id, { status: 'done', image }), true);
  const denied = await unauthorized;
  assert.equal(denied.status, 'done');
  assert.deepEqual(denied.image, image);
  assert.deepEqual(denied.saved, {
    status: 'not_saved',
    reason: 'The Browser capture is no longer authorized.',
  });
  assert.ok(!JSON.stringify(denied).includes('path'));
});

test('plain capture keeps its old reply and never invokes retention', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const png = makePng(2, 2);
  const image = { data: png.toString('base64'), mimeType: 'image/png', width: 2, height: 2 };
  let id = '';
  let retained = 0;
  const outcome = broker.run(desktop, 'thread-a', { action: 'capture', tab: 'tab-abc-1', format: 'png' }, undefined, (request) => {
    id = request.id;
    assert.equal('save' in request, false);
  }, undefined, undefined, () => {
    retained++;
    return { status: 'not_saved', reason: 'must not run' };
  });
  assert.equal(broker.complete(desktop, id, {
    status: 'done', image, saved: { status: 'saved', artifact: { id: 'desktop-claim' } },
  }), true);
  const result = await outcome;
  assert.deepEqual(result, { status: 'done', image });
  assert.equal(retained, 0);
  assert.equal('saved' in result, false);
});

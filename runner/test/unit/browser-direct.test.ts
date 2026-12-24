import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserAct, browserDirectSupports, browserRead, DesktopBrowserBroker, readBrowserDirectOperations, type BrowserCommand } from '../../src/browser-direct.ts';
import { desktopBundleCandidates, desktopBundleForExecutable, identifyDesktopPeer } from '../../src/browser-desktop-peer.ts';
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

test('insert text requires an exact tab, bounded committed text, and a peer capability', () => {
  const target = { action: 'insert_text', tab: 'tab-abc-1', ref: 'a-b:1' } as const;
  const command = browserAct.parse({ ...target, text: 'aé😀\n' });
  assert.equal(browserDirectSupports(command), false);
  const peers = readBrowserDirectOperations(['native_pointer', 'insert_text']);
  assert.equal(browserDirectSupports(command, peers), true);
  for (const input of [
    { text: '' }, { text: 'a\tb' }, { text: 'a\0b' }, { text: 'a'.repeat(4001) },
    { text: 'x', key: 'Enter' }, { text: 'x', modifiers: ['shift'] },
  ]) assert.equal(browserAct.safeParse({ ...target, ...input }).success, false);
  // There is no exact-node key route. The old action, including Enter, fails
  // the typed schema before any desktop dispatch.
  assert.equal(browserAct.safeParse({ action: 'native_keyboard', tab: 'tab-abc-1', ref: 'a-b:1', key: 'Enter' }).success, false);
});

test('file offer takes one fresh file-input ref and needs a peer capability', async () => {
  const target = { action: 'file_offer', tab: 'tab-abc-1', ref: 'a-b:1' } as const;
  const command = browserAct.parse(target);
  assert.equal(browserDirectSupports(command), false);
  assert.equal(browserDirectSupports(command, readBrowserDirectOperations(['native_pointer'])), false);
  assert.equal(browserDirectSupports(command, readBrowserDirectOperations(['file_offer'])), true);
  for (const bad of [
    { ...target, ref: undefined }, { ...target, tab: undefined },
    { ...target, ref: 'not-a-ref' }, { ...target, ref: 'a'.repeat(81) },
    { ...target, script: '1 + 1' }, { ...target, path: '/private/photo.jpg' },
  ]) assert.equal(browserAct.safeParse(bad).success, false);
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  let id = '';
  const outcome = broker.run(desktop, 'thread-a', command, undefined, (request) => {
    id = request.id;
    assert.equal(request.action, 'file_offer');
    if (request.action === 'file_offer') {
      assert.equal(request.tab, target.tab);
      assert.equal(request.ref, target.ref);
    }
  }, undefined, readBrowserDirectOperations(['file_offer']));
  assert.equal(broker.complete(desktop, id, { status: 'done' }), false);
  assert.equal(broker.complete(desktop, id, { status: 'done', offered: true, offer: 'chooser-1' }), true);
  assert.deepEqual(await outcome, { status: 'done', offered: true, offer: 'chooser-1' });
});

test('highlight is ref-bound, capability-gated and returns only safe fields', async () => {
  const target = { action: 'highlight', tab: 'tab-abc-1', ref: 'a-b:1' } as const;
  const command = browserAct.parse(target);
  assert.equal(browserRead.safeParse(target).success, false);
  assert.equal(browserDirectSupports(command), false);
  const peers = readBrowserDirectOperations(['highlight']);
  assert.equal(browserDirectSupports(command, peers), true);
  for (const bad of [
    { ...target, label: 'Count one click' },
    { ...target, rect: { x: 0, y: 0, width: 10, height: 10 } },
    { ...target, color: 'red' },
    { ...target, durationMs: 1000 },
    { ...target, script: 'document.body.remove()' },
    { ...target, tab: undefined },
    { action: 'highlight', tab: target.tab },
    { ...target, ref: 'not-a-ref' },
  ]) assert.equal(browserAct.safeParse(bad).success, false, JSON.stringify(bad));

  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  let id = '';
  const outcome = broker.run(desktop, 'thread-a', command, undefined, (request) => {
    id = request.id;
    assert.equal(request.action, 'highlight');
    if (request.action === 'highlight') {
      assert.equal(request.tab, target.tab);
      assert.equal(request.ref, target.ref);
      assert.equal('label' in request, false);
    }
  }, undefined, peers);
  assert.equal(broker.complete(desktop, id, {
    status: 'done', ref: target.ref, label: 'Count one click', expiresAt: 1_700_000_000_000, id: 'internal',
  }), false);
  assert.equal(broker.complete(desktop, id, {
    status: 'done', ref: target.ref, label: 'Count one click', expiresAt: 1_700_000_000_000,
    rect: { x: 0, y: 0, width: 10, height: 10 },
  }), false);
  assert.equal(broker.complete(desktop, id, {
    status: 'done', ref: target.ref, label: 'Count one click', expiresAt: 1_700_000_000_000,
  }), true);
  assert.deepEqual(await outcome, {
    status: 'done', ref: target.ref, label: 'Count one click', expiresAt: 1_700_000_000_000,
  });

  const clear = browserAct.parse({ action: 'clear_highlights', tab: target.tab });
  assert.equal(browserDirectSupports(clear), false);
  assert.equal(browserDirectSupports(clear, peers), true);
  assert.equal(browserAct.safeParse({ ...clear, ref: target.ref }).success, false);
  let clearId = '';
  const cleared = broker.run(desktop, 'thread-a', clear, undefined, (request) => {
    clearId = request.id;
    assert.equal(request.action, 'clear_highlights');
    if (request.action === 'clear_highlights') assert.equal(request.tab, target.tab);
  }, undefined, peers);
  assert.equal(broker.complete(desktop, clearId, { status: 'done', cleared: 7 }), false);
  assert.equal(broker.complete(desktop, clearId, { status: 'done', cleared: 1, id: 'internal' }), false);
  assert.equal(broker.complete(desktop, clearId, { status: 'done', cleared: 1, phase: 'cleared' }), false);
  assert.equal(broker.complete(desktop, clearId, { status: 'done', cleared: 1 }), true);
  assert.deepEqual(await cleared, { status: 'done', cleared: 1 });
});

test('snapshot and observe expose a file chooser reference without file values or generic actions', async () => {
  for (const action of ['snapshot', 'observe'] as const) {
    const broker = new DesktopBrowserBroker<object>();
    const desktop = {};
    const file = { ref: 'abcd:1', label: 'Attachment', click: false, fill: false, type: 'file', multiple: true };
    const result = await broker.run(desktop, 'thread-a', { action, tab: 'tab-a' }, undefined, (request) => {
      const reply = (element: object) => ({ status: 'done', text: '', truncated: false, elements: [element] });
      assert.equal(broker.complete(desktop, request.id, reply({ ...file, value: 'private.txt' })), false);
      assert.equal(broker.complete(desktop, request.id, reply({ ...file, path: '/private/photo.jpg' })), false);
      assert.equal(broker.complete(desktop, request.id, reply({ ...file, type: 'text' })), false);
      assert.equal(broker.complete(desktop, request.id, reply({ ...file, click: true })), false);
      assert.equal(broker.complete(desktop, request.id, reply(file)), true);
    }, undefined, readBrowserDirectOperations(['observe']));
    assert.deepEqual(result, { status: 'done', text: '', truncated: false, elements: [file] });
  }
});

test('page zoom is a bounded typed environment setting', () => {
  const base = { action: 'environment', tab: 'tab-abc-1' } as const;
  for (const factor of [0.1, 1, 1.25, 10]) {
    assert.equal(browserAct.safeParse({ ...base, setting: { setting: 'zoom', factor } }).success, true);
  }
  for (const factor of [0, 0.09, 10.1, Number.NaN, Number.POSITIVE_INFINITY, '1']) {
    assert.equal(browserAct.safeParse({ ...base, setting: { setting: 'zoom', factor } }).success, false);
  }
  assert.equal(browserAct.safeParse({ ...base, setting: { setting: 'reset_zoom' } }).success, true);
  assert.equal(browserAct.safeParse({ ...base, setting: { setting: 'zoom' } }).success, false);
});

test('only peers with named profile support can use one for an open', () => {
  const target = { action: 'open', url: 'https://example.com', profileId: 'profile-abc' } as const;
  const command = browserAct.parse(target);
  assert.equal(browserDirectSupports(command, readBrowserDirectOperations(['isolated_profile'])), false);
  const peers = readBrowserDirectOperations(['named_profiles']);
  assert.equal(browserDirectSupports(command, peers), true);
  assert.equal(browserDirectSupports(browserRead.parse({ action: 'profiles' }), peers), true);
  assert.equal(browserAct.safeParse({ ...target, isolated: true }).success, false);
  assert.equal(browserAct.safeParse({ ...target, profileId: '../path' }).success, false);
  assert.equal(browserAct.safeParse({ action: 'create_profile', label: '復元の確認' }).success, true);
  assert.equal(browserAct.safeParse({ action: 'create_profile', label: '文'.repeat(17) }).success, false);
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

test('persistent capture is a write action, never a read form', () => {
  const base = { action: 'capture', tab: 'tab-abc-1', format: 'png' } as const;
  assert.equal(browserRead.safeParse(base).success, true, 'the read capture still works');
  assert.equal(browserRead.safeParse({ ...base, save: true }).success, false, 'old read save forms are refused');
  assert.equal(browserRead.safeParse({ ...base, save: false }).success, false);
  assert.equal(browserRead.safeParse({ ...base, save: 'yes' }).success, false);
  assert.equal(browserRead.safeParse({ action: 'capture_full_page', tab: 'tab-abc-1', save: true }).success, false);
  assert.equal(browserRead.safeParse({ action: 'capture_pdf', tab: 'tab-abc-1', save: true }).success, false);
  assert.equal(browserRead.safeParse({ action: 'screenshot', tab: 'tab-abc-1', save: true }).success, false);
  assert.equal(browserAct.safeParse(base).success, false, 'the write form needs an explicit save');
  assert.equal(browserAct.safeParse({ ...base, save: true }).success, true);
  assert.equal(browserAct.safeParse({ ...base, save: false }).success, false);
  assert.equal(browserAct.safeParse({ ...base, save: 'yes' }).success, false);
  assert.equal(browserAct.safeParse({ action: 'capture_full_page', tab: 'tab-abc-1', save: true }).success, true);
  assert.equal(browserAct.safeParse({ action: 'capture_pdf', tab: 'tab-abc-1', save: true }).success, true);
  assert.equal(browserAct.safeParse({ action: 'capture_pdf', tab: 'tab-abc-1' }).success, false);
  const peer = readBrowserDirectOperations(['capture', 'capture_full_page']);
  assert.equal(browserDirectSupports(browserAct.parse({ ...base, save: true }), peer), true);
  assert.equal(browserDirectSupports(browserAct.parse({ action: 'capture_full_page', tab: 'tab-abc-1', save: true }), peer), true);
  assert.equal(browserRead.safeParse({ action: 'artifact', id: 'browser-0123456789' }).success, true);
  assert.equal(browserRead.safeParse({ action: 'artifact', id: 'browser-pdf-0123456789' }).success, true);
  assert.equal(browserRead.safeParse({ action: 'artifact', id: '../media/browser-0123456789' }).success, false);
  assert.equal(browserRead.safeParse({ action: 'artifact', id: 'browser-0123456789', save: true }).success, false);
  assert.equal(browserDirectSupports(browserRead.parse({ action: 'artifact', id: 'browser-0123456789' })), false, 'an artifact read never goes to the desktop');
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

test('current and legacy desktop bundle names match exactly, while impostors do not', async () => {
  const home = '/tmp/threadbear-home';
  const current = `${home}/Applications/Threadbear.app`;
  const legacy = `${home}/Applications/Threadbear GPUI.app`;
  const candidates = desktopBundleCandidates(undefined, home);
  assert.deepEqual(candidates, [current, legacy]);
  const explicit = `${home}/Applications/Reviewed.app`;
  assert.deepEqual(desktopBundleCandidates(explicit, home), [explicit]);
  const executable = (bundle: string) => `${bundle}/Contents/MacOS/threadbear-gpui`;
  for (const bundle of [current, legacy]) assert.equal(desktopBundleForExecutable(executable(bundle), candidates), bundle);
  assert.equal(desktopBundleForExecutable(executable(explicit), [explicit]), explicit);
  assert.equal(desktopBundleForExecutable(executable(current), [explicit]), undefined);
  assert.equal(desktopBundleForExecutable('/tmp/Threadbear.app/Contents/MacOS/threadbear-gpui', candidates), undefined);
  assert.equal(desktopBundleForExecutable(`${current}/Contents/MacOS/not-threadbear`, candidates), undefined);

  const holder = { pid: 14, started: 'generation-1' };
  const hash = '3'.repeat(40);
  const attests = (runningExecutable: string, bundles: readonly string[]) => identifyDesktopPeer({
    holder: async () => holder,
    process: async () => ({ executable: runningExecutable, hash }),
    bundle: async (running) => {
      const bundle = desktopBundleForExecutable(running.executable, bundles);
      return bundle ? { executable: executable(bundle), hash } : undefined;
    },
  });
  assert.equal(await attests(executable(current), candidates), true);
  assert.equal(await attests(executable(legacy), candidates), true);
  assert.equal(await attests(executable(current), [explicit]), false);
  assert.equal(await attests('/tmp/Threadbear.app/Contents/MacOS/threadbear-gpui', candidates), false);
});

test('provider tools ask for persistent captures and preserve a screenshot as image content', async () => {
  const h = makeHarness();
  const { thread } = h.runner.create({ text: 'Browser', accountId: 'claude-3' });
  const commands: BrowserCommand[] = [];
  const png = 'iVBORw0KGgo=';
  const tools = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, {
    provider: 'codex', browser: async command => {
      commands.push(command);
      if (command.action === 'screenshot') return { status: 'done', png };
      if (command.action === 'capture_full_page' && 'save' in command && command.save === true) {
        return {
          status: 'done',
          image: { data: png, mimeType: 'image/png', width: 2, height: 3 },
          saved: { status: 'saved', artifact: {
            id: 'browser-abcd', mediaType: 'image/png', width: 2, height: 3, bytes: 8,
          } },
        };
      }
      if (command.action === 'highlight') {
        return { status: 'done', ref: command.ref, label: 'Count one click', expiresAt: Date.now() + 800 };
      }
      if (command.action === 'clear_highlights') return { status: 'done', cleared: 1 };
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
  const oldReadSave = await invoke('browser_read', { action: 'capture_full_page', tab: 'tab-abc-1', save: true });
  assert.equal(oldReadSave.success, false, 'a stale read save form never reaches the browser');
  const refusal = oldReadSave.contentItems.find(item => item.type === 'inputText');
  assert.match(String(refusal && 'text' in refusal ? refusal.text : ''), /browser_read has no argument called "save"/);
  assert.deepEqual(commands, [screenshot]);
  assert.equal(asks, 0);
  const navigate = { action: 'navigate', url: 'https://example.com/', tab: 'tab-abc-1' } as const;
  assert.equal((await invoke('browser_act', navigate)).success, false);
  assert.equal(asks, 1);
  assert.deepEqual(commands, [screenshot]);
  const save = { action: 'capture_full_page', tab: 'tab-abc-1', save: true } as const;
  assert.equal((await invoke('browser_act', save)).success, false, 'a persistent capture asks before it writes');
  assert.equal(asks, 2);
  assert.deepEqual(commands, [screenshot]);
  mode = 'full';
  assert.equal((await invoke('browser_act', navigate)).success, true);
  assert.equal(asks, 2);
  const captured = await invoke('browser_act', save);
  assert.equal(captured.success, true);
  const receipt = captured.contentItems.find(item => item.type === 'inputText');
  assert.ok(receipt);
  assert.equal(JSON.parse(receipt.text).saved.artifact.id, 'browser-abcd');
  assert.deepEqual(captured.contentItems.at(-1), { type: 'inputImage', imageUrl: `data:image/png;base64,${png}` });
  const tab = screenshot.tab;
  const highlight = { action: 'highlight', tab, ref: 'a-b:1' } as const;
  const highlighted = await invoke('browser_act', highlight);
  assert.equal(highlighted.success, true);
  const clearHighlights = { action: 'clear_highlights', tab } as const;
  const clearedHighlights = await invoke('browser_act', clearHighlights);
  assert.equal(clearedHighlights.success, true);
  assert.deepEqual(commands, [screenshot, navigate, save, highlight, clearHighlights]);

  const rawScript = { action: 'evaluate', tab, script: '1 + 1' };
  const rawProtocol = { action: 'cdp', tab, method: 'Runtime.evaluate', params: { expression: '1 + 1' } };
  assert.equal((await invoke('browser_read', rawScript)).success, false);
  assert.equal((await invoke('browser_act', rawScript)).success, false);
  assert.equal((await invoke('browser_act', rawProtocol)).success, false);
  assert.equal((await invoke('browser_cdp', rawProtocol)).success, false);
  assert.equal(browserRead.safeParse({ ...screenshot, script: rawScript.script }).success, false);
  assert.deepEqual(commands, [screenshot, navigate, save, highlight, clearHighlights], 'untyped requests never reach the desktop');
});

test('save keeps its decision Runner-side and attaches only the original reply path-free', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const png = makePng(2, 2);
  const command = browserAct.parse({ action: 'capture', tab: 'tab-abc-1', format: 'png', save: true });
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
    browserAct.parse({ action: 'capture_full_page', tab: 'tab-abc-1', save: true }),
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
    browserAct.parse({ action: 'capture', tab: 'tab-abc-1', format: 'png', save: true }),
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
    browserAct.parse({ action: 'capture_full_page', tab: 'tab-abc-1', save: true }),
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
    browserAct.parse({ action: 'capture', tab: 'tab-abc-1', format: 'png', save: true }),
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
    browserAct.parse({ action: 'capture', tab: 'tab-abc-1', format: 'png', save: true }),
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

function browserPdfFixture() {
  const bytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
    + '2 0 obj\n<< /Type /Pages /Kids [] /Count 1 >>\nendobj\n'
    + '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n'
    + '%%EOF\n');
  return { data: bytes.toString('base64'), mimeType: 'application/pdf' as const, bytes: bytes.length, pages: 1 };
}

test('capture_pdf requires save and its PDF bytes never reach the caller', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const target = { action: 'capture_pdf', tab: 'tab-abc-1' } as const;
  assert.equal(browserAct.safeParse(target).success, false, 'save is required');
  assert.equal(browserAct.safeParse({ ...target, save: false }).success, false);
  const command = browserAct.parse({ ...target, save: true });
  assert.equal(browserDirectSupports(command, readBrowserDirectOperations(['capture_full_page'])), false);
  assert.equal(browserDirectSupports(command, readBrowserDirectOperations(['capture_pdf'])), true);
  const pdf = browserPdfFixture();
  let retained = 0;
  const outcome = broker.run(desktop, 'thread-a', command, undefined, request => {
    assert.equal('save' in request, false);
    assert.equal(request.action, 'capture_pdf');
    assert.ok(request.deadline >= Date.now() + 59_000);
    assert.equal(broker.complete(desktop, request.id, {
      status: 'done',
      pdf: { ...pdf, data: 'AAAA' },
    }), false, 'a PDF without its header is refused');
    assert.equal(broker.complete(desktop, request.id, {
      status: 'done',
      pdf,
      saved: { status: 'saved', artifact: { id: 'desktop-claim' } },
    }), true);
  }, undefined, undefined, undefined, (captured, context) => {
    retained++;
    assert.deepEqual(captured, pdf);
    assert.equal(context.tab, 'tab-abc-1');
    return {
      status: 'saved',
      artifact: { id: 'browser-pdf-abcd', mediaType: 'application/pdf', bytes: pdf.bytes, pages: pdf.pages },
    };
  });
  const result = await outcome;
  assert.equal(result.status, 'done');
  assert.equal('pdf' in result, false, 'the base64 PDF is never returned');
  assert.deepEqual(result.saved, {
    status: 'saved',
    artifact: { id: 'browser-pdf-abcd', mediaType: 'application/pdf', bytes: pdf.bytes, pages: 1 },
  });
  assert.equal(retained, 1);
});

test('a refused PDF save returns not_saved and still removes the bytes', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const pdf = browserPdfFixture();
  const command = browserAct.parse({ action: 'capture_pdf', tab: 'tab-abc-1', save: true });
  const outcome = broker.run(desktop, 'thread-a', command, undefined, request => {
    assert.equal(broker.complete(desktop, request.id, { status: 'done', pdf }), true);
  }, undefined, undefined, undefined, () => ({ status: 'not_saved', reason: 'No room' }));
  const result = await outcome;
  assert.equal('pdf' in result, false);
  assert.deepEqual(result.saved, { status: 'not_saved', reason: 'No room' });
});

test('a refused PDF capture returns the desktop refusal before any save attempt', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  const command = browserAct.parse({ action: 'capture_pdf', tab: 'tab-abc-1', save: true });
  const refusal = { status: 'not_executed', reason: 'This page cannot be captured.' };
  const result = await broker.run(desktop, 'thread-a', command, undefined, request => {
    assert.equal(broker.complete(desktop, request.id, refusal), true);
  }, undefined, undefined, undefined, () => assert.fail('nothing may be saved after refusal'));
  assert.deepEqual(result, refusal);
});

test('capture_pdf is available through the write tool without PDF data', async () => {
  const h = makeHarness();
  const { thread } = h.runner.create({ text: 'PDF', accountId: 'claude-3' });
  const pdf = browserPdfFixture();
  const commands: BrowserCommand[] = [];
  const tools = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, {
    provider: 'codex',
    browser: async command => {
      commands.push(command);
      if (command.action === 'capture_pdf') {
        return {
          status: 'done',
          pdf,
          saved: { status: 'saved', artifact: {
            id: 'browser-pdf-abcd', mediaType: 'application/pdf', bytes: pdf.bytes, pages: 1,
          } },
        };
      }
      return { status: 'done' };
    },
  });
  const codex = new CodexTools(tools as ToolDefinition[], {
    requestApproval: async () => ({ decision: 'allow' }),
    cwd: () => h.home, mode: () => 'full', rules: () => [], addRules: () => {},
  });
  const result = await codex.call({
    threadId: 'unused', turnId: 'unused', callId: 'pdf-fixture', namespace: 'threadbear',
    tool: 'browser_act', arguments: { action: 'capture_pdf', tab: 'tab-abc-1', save: true },
  }, { fromChild: false, signal: new AbortController().signal });
  assert.equal(result.success, true);
  assert.equal(result.contentItems.some(item => item.type === 'inputImage'), false);
  const receipt = result.contentItems.find(item => item.type === 'inputText');
  assert.ok(receipt);
  assert.equal(JSON.parse(receipt.text).saved.artifact.pages, 1);
  assert.equal(receipt.text.includes(pdf.data), false, 'no base64 PDF in the tool result');
  assert.deepEqual(commands, [{ action: 'capture_pdf', tab: 'tab-abc-1', save: true }]);
});

test('Claude MCP browser_act exposes capture_pdf without returning its bytes', async () => {
  const h = makeHarness();
  const { thread } = h.runner.create({ text: 'PDF MCP', accountId: 'claude-3' });
  const pdf = browserPdfFixture();
  const tools = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, {
    browser: async () => ({
      status: 'done',
      pdf,
      saved: { status: 'saved', artifact: {
        id: 'browser-pdf-mcp', mediaType: 'application/pdf', bytes: pdf.bytes, pages: 1,
      } },
    }),
  });
  const act = tools.find(t => t.name === 'browser_act');
  assert.ok(act);
  const parsed = browserAct.safeParse({ action: 'capture_pdf', tab: 'tab-abc-1' });
  assert.equal(parsed.success, false, 'save is required before the tool handler runs');
  const handler = act.handler as unknown as (args: unknown, extra: unknown) => Promise<{
    content?: { type: string; text?: string }[]; isError?: boolean;
  }>;
  const result = await handler({ action: 'capture_pdf', tab: 'tab-abc-1', save: true }, {});
  assert.equal(result.isError, false);
  const text = result.content?.find(item => item.type === 'text')?.text;
  assert.ok(text);
  assert.equal(JSON.parse(text).saved.artifact.id, 'browser-pdf-mcp');
  assert.equal(text.includes(pdf.data), false);
  assert.equal(result.content?.some(item => item.type === 'image'), false);
});

test('download separates pure status from explicit save and keeps ids opaque', async () => {
  const tab = 'tab-abc-1';
  const start = browserAct.parse({ action: 'download', tab, ref: 'a-b:1' });
  const status = browserRead.parse({ action: 'download_status', tab, download: 'a' });
  const artifact = 'browser-dl-0123456789abcdef';
  const save = browserAct.parse({
    action: 'download_save', tab, download: 'a', artifact, save: true,
  });
  assert.equal(browserRead.safeParse({ ...status, save: true }).success, false,
    'status is pure and never carries write authorization');
  for (const bad of [
    { action: 'download', tab, ref: 'a-b:1', bytes: 4 },
    { action: 'download', tab, ref: 'a-b:1', url: 'https://example.test/a' },
    { action: 'download', tab, ref: 'a-b:1', path: '/private/a' },
    { action: 'download_save', tab, download: 'a', artifact, save: false },
    { action: 'download_save', tab, download: 'a', artifact: '../private/a', save: true },
  ]) {
    assert.equal(browserAct.safeParse(bad).success, false, JSON.stringify(bad));
  }
  assert.equal(browserDirectSupports(start), false);
  const peers = readBrowserDirectOperations(['download']);
  assert.equal(browserDirectSupports(start, peers), true);
  assert.equal(browserDirectSupports(status, peers), true);
  assert.equal(browserDirectSupports(save, peers), true);

  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  let id = '';
  let savedBytes = 0;
  const outcome = broker.run(desktop, 'thread-a', save, undefined, (request) => {
    id = request.id;
    assert.equal(request.action, 'download_save');
    assert.equal('save' in request, false, 'save is stripped before the desktop');
    if (request.action === 'download_save') {
      assert.equal(request.download, 'a');
      assert.equal(request.artifact, artifact);
    }
  }, undefined, peers, undefined, undefined, (download, context) => {
    savedBytes = download.bytes;
    assert.equal(context.thread, 'thread-a');
    assert.equal(context.tab, tab);
    return {
      status: 'saved',
      artifact: {
        id: 'browser-download-0123456789', mediaType: download.mediaType,
        bytes: download.bytes, name: 'browser-download.bin',
      },
    };
  });
  const receipt = {
    status: 'done',
    download: {
      id: 'a', state: 'completed', artifact, bytes: 4,
      mediaType: 'application/octet-stream', data: 'YWJjZA==',
    },
  };
  assert.equal(broker.complete(desktop, id, receipt), true);
  assert.deepEqual(await outcome, {
    status: 'done',
    download: {
      id: 'a', state: 'saved', artifact: 'browser-download-0123456789',
      mediaType: 'application/octet-stream', bytes: 4, name: 'browser-download.bin',
    },
  });
  assert.equal(savedBytes, 4);

  const refused = new DesktopBrowserBroker<object>();
  let refusedId = '';
  const refusedOutcome = refused.run(desktop, 'thread-a', save, undefined, (request) => {
    refusedId = request.id;
  }, undefined, peers, undefined, undefined, () => ({
    status: 'not_saved', reason: 'The Browser download could not be saved.',
  }));
  assert.equal(refused.complete(desktop, refusedId, receipt), true);
  assert.deepEqual(await refusedOutcome, {
    status: 'not_executed', reason: 'The Browser download could not be saved.',
  });

  const mismatch = new DesktopBrowserBroker<object>();
  let mismatchId = '';
  const mismatchOutcome = mismatch.run(desktop, 'thread-a', save, undefined, (request) => {
    mismatchId = request.id;
  }, undefined, peers, undefined, undefined, () => {
    assert.fail('a different receipt must never invoke retention');
  });
  assert.equal(mismatch.complete(desktop, mismatchId, {
    ...receipt, download: { ...receipt.download, id: 'b' },
  }), true);
  assert.deepEqual(await mismatchOutcome, {
    status: 'not_executed', reason: 'The Browser download receipt did not match this request.',
  });
});

test('download status is staged-only and the final saved receipt is a separate state', async () => {
  const tab = 'tab-abc-1';
  const stagedArtifact = 'browser-dl-0123456789abcdef';
  const peers = readBrowserDirectOperations(['download']);
  const receipt = {
    status: 'done',
    download: {
      id: 'a', state: 'completed', artifact: stagedArtifact, bytes: 4,
      mediaType: 'application/octet-stream', data: 'YWJjZA==',
    },
  };

  // A final `saved` payload is not a valid status reply. Status stays staged
  // and pure; it must never settle with a saved state.
  const statusBroker = new DesktopBrowserBroker<object>();
  const statusDesktop = {};
  let statusId = '';
  const statusOutcome = statusBroker.run(statusDesktop, 'thread-a',
    browserRead.parse({ action: 'download_status', tab, download: 'a' }), undefined,
    (request) => { statusId = request.id; }, undefined, peers);
  assert.equal(statusBroker.complete(statusDesktop, statusId, {
    status: 'done',
    download: {
      id: 'a', state: 'saved', artifact: 'browser-download-0123456789',
      mediaType: 'application/octet-stream', bytes: 4, name: 'browser-download.bin',
    },
  }), false);
  statusBroker.disconnected(statusDesktop);
  assert.deepEqual(await statusOutcome, {
    status: 'not_executed', reason: 'The desktop disconnected.',
  });

  // An older desktop `saved` receipt is not evidence that the Runner store
  // has the bytes, so it is refused without calling retention.
  const oldBroker = new DesktopBrowserBroker<object>();
  const oldDesktop = {};
  let oldId = '';
  const oldOutcome = oldBroker.run(oldDesktop, 'thread-a',
    browserAct.parse({ action: 'download_save', tab, download: 'a', artifact: stagedArtifact, save: true }),
    undefined, (request) => { oldId = request.id; }, undefined, peers, undefined, undefined,
    () => { assert.fail('an old saved receipt must never reach retention'); });
  assert.equal(oldBroker.complete(oldDesktop, oldId, {
    status: 'done',
    download: { id: 'a', state: 'saved', artifact: stagedArtifact, bytes: 4 },
  }), true);
  assert.deepEqual(await oldOutcome, {
    status: 'not_executed',
    reason: 'The desktop did not hand back verified bytes for this download; update the desktop app.',
  });

  // The final receipt has its own `browser-download-...` id space. A store
  // answer from the staged id space is not a valid final receipt.
  const badBroker = new DesktopBrowserBroker<object>();
  const badDesktop = {};
  let badId = '';
  const badOutcome = badBroker.run(badDesktop, 'thread-a',
    browserAct.parse({ action: 'download_save', tab, download: 'a', artifact: stagedArtifact, save: true }),
    undefined, (request) => { badId = request.id; }, undefined, peers, undefined, undefined,
    (download) => ({
      status: 'saved',
      artifact: {
        id: stagedArtifact, mediaType: download.mediaType,
        bytes: download.bytes, name: 'browser-download.bin',
      },
    }));
  assert.equal(badBroker.complete(badDesktop, badId, receipt), true);
  assert.deepEqual(await badOutcome, {
    status: 'not_executed', reason: 'The Browser download produced an invalid final receipt.',
  });
});

test('Codex and Claude browser schemas expose the same download write boundary', () => {
  const h = makeHarness();
  const { thread } = h.runner.create({ text: 'Browser', accountId: 'claude-3' });
  for (const provider of ['codex', 'claude'] as const) {
    const tools = buildThreadbearTools(h.runner, thread.id, Date.now, undefined, undefined, undefined, {
      provider, browser: async () => ({ status: 'done' }),
    });
    const read = tools.find(tool => tool.name === 'browser_read');
    const act = tools.find(tool => tool.name === 'browser_act');
    assert.ok(read && act);
    const readShape = read.inputSchema as { action: { options: string[] } };
    const actShape = act.inputSchema as { action: { options: string[] }; download?: unknown; artifact?: unknown; save?: unknown };
    assert.ok(readShape.action.options.includes('download_status'), `${provider} browser_read has pure status`);
    assert.ok(actShape.action.options.includes('download'), `${provider} browser_act starts`);
    assert.ok(actShape.action.options.includes('download_save'), `${provider} browser_act saves`);
    assert.ok(actShape.action.options.includes('download_cancel'), `${provider} browser_act cancels`);
    assert.ok(actShape.action.options.includes('insert_text'), `${provider} browser_act inserts text`);
    assert.ok(!readShape.action.options.includes('insert_text'), `${provider} browser_read never inserts text`);
    assert.ok(!actShape.action.options.includes('native_keyboard'), `${provider} browser_act has no native key`);
    assert.ok(actShape.download && actShape.artifact, `${provider} browser_act carries receipt and artifact`);
    assert.ok(actShape.save, `${provider} browser_act carries save authorization`);
  }
});

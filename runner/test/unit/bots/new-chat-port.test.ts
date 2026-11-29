// Adapted from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a, ds-bot/test/new-chat.test.js.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0. Threadbear changed the test loader and added port coverage.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import type { TestContext } from 'node:test';

type Element = {
  type: unknown;
  props: {
    children: unknown[];
    [key: string]: unknown;
  };
};
type State<T> = { value: T };
type Effect = { deps?: unknown[]; stop?: (() => void) | void };
type Instance = { slots: unknown[]; index: number; effects: (() => void)[] };
let current: Instance | undefined;
const slot = <T,>(make: () => T): T => {
  const instance = current!;
  const index = instance.index++;
  return (instance.slots[index] ??= make()) as T;
};
const effect = (make: () => (() => void) | void, deps?: unknown[]) => {
  const cell = slot<Effect>(() => ({}));
  if (!cell.deps || deps === undefined || deps.some((value, index) => value !== cell.deps![index])) {
    current!.effects.push(() => { cell.stop?.(); cell.stop = make(); cell.deps = deps; });
  }
};
const react = {
  Fragment: 'fragment',
  createElement: (type: unknown, props: Record<string, unknown>, ...children: unknown[]): Element => ({ type, props: { ...props, children } }),
  useState: <T,>(initial: T | (() => T)) => {
    const cell = slot<State<T>>(() => ({ value: typeof initial === 'function' ? (initial as () => T)() : initial }));
    return [cell.value, (next: T | ((value: T) => T)) => { cell.value = typeof next === 'function' ? (next as (value: T) => T)(cell.value) : next; }];
  },
  useRef: (initial: unknown) => slot(() => ({ current: initial })),
  useEffect: effect, useLayoutEffect: effect,
  useMemo: (make: () => unknown) => make(),
  useCallback: (fn: unknown) => fn,
};

// As upstream, traverse the React element tree and call its DOM handlers. Node loads
// the real port and pinned JS directly; only React and the browser window are fixtures.
const browser = new EventTarget();
const reactor = '__threadbearNewChatTestReact';
const browserGlobals = {
  window: Object.assign(browser, { innerWidth: 1200, innerHeight: 800, matchMedia: () => ({ matches: false }) }),
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
};
for (const [name, value] of Object.entries(browserGlobals)) Object.defineProperty(globalThis, name, { configurable: true, value });
Object.defineProperty(globalThis, reactor, { configurable: true, value: react });
after(() => { for (const name of Object.keys(browserGlobals)) Reflect.deleteProperty(globalThis, name); });
const mockReact = 'data:text/javascript,' + encodeURIComponent(
  `export const { ${Object.keys(react).join(', ')} } = globalThis[${JSON.stringify(reactor)}];`,
);
const loader = registerHooks({ resolve: (specifier, context, next) => next(specifier === 'react' ? mockReact : specifier, context) });

const entry = new URL('../../../src/bots/profile-panel/new-chat-port/new-chat.mjs', import.meta.url);
const overlayHooks = new URL('../../../../third_party/dsbot/baseline/ds-bot/src/client/overlay-hooks.js', import.meta.url);
type Bot = { id: string; name: string; role?: string; hidden?: boolean; sectionId?: string };
type RoomOptions = { admin?: string; sectionId?: string; greet?: boolean };
type Actions = {
  closeOverlay: () => void;
  openSession: (id: string) => void;
  showDetails: (id: string, tab: string) => void;
  setFlags: (id: string, patch: { hidden?: boolean; sectionId?: string }) => Promise<void>;
  send: (id: string, text: string) => Promise<void>;
  createRoom: (ids: string[], options: RoomOptions) => Promise<{ id: string }>;
  addAgent?: () => Promise<void>;
};
type Props = {
  mode: 'new' | 'group' | 'search' | 'create';
  sectionId?: string;
  paneLeft?: number;
  roster: { ready: boolean; prefs: { enterToSend?: boolean }; bots: Bot[]; byId: Record<string, Bot>; agents: unknown[] };
  actions: Actions;
  CreateBot: () => null;
  FishLogo: () => null;
};
const [{ NewChat }, { useEscape }]: [{ NewChat: (props: Props) => Element }, {
  useEscape: (close: () => void, active?: boolean, options?: { priority: number }) => void;
}] = await (async () => {
  try { return await Promise.all([import(entry.href), import(overlayHooks.href)]); }
  finally { loader.deregister(); Reflect.deleteProperty(globalThis, reactor); }
})();

const mount = <T, R>(component: (props: T) => R, props: T) => {
  const instance: Instance = { slots: [], effects: [], index: 0 };
  return {
    render(next = props) {
      props = next;
      instance.index = 0;
      current = instance;
      let out;
      try { out = component(next); } finally { current = undefined; }
      for (const run of instance.effects.splice(0)) run();
      return out;
    },
    unmount() {
      for (const cell of instance.slots as Effect[]) cell.stop?.();
    },
  };
};
const all = (node: unknown, check: (element: Element) => boolean): Element[] => {
  if (Array.isArray(node)) return node.flatMap(child => all(child, check));
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  return [...(check(element) ? [element] : []), ...all(element.props.children, check)];
};
const text = (node: unknown): string => {
  if (Array.isArray(node)) return node.map(text).join('');
  if (!node || typeof node !== 'object') return String(node ?? '');
  return text((node as Element).props?.children);
};
const textarea = (node: unknown) => all(node, child => child.type === 'textarea')[0];
const options = (node: unknown) => all(node, child => child.props.role === 'option');
const recipient = (node: unknown) => all(node, child => child.props['aria-label'] === 'Recipient')[0];
const label = (node: unknown, value: string) => all(node, child => child.props['aria-label'] === value)[0];
const ofClass = (node: unknown, value: string) => all(node, child => child.props.className === value)[0];
const optionLabels = (node: unknown) => options(node).map(row => text(ofClass(row, 'bt-option-label')));
const trigger = (node: Element, name: string, ...args: unknown[]) => {
  assert.ok(node, `missing element for ${name}`);
  const handler = node.props[name];
  assert.equal(typeof handler, 'function');
  (handler as (...values: unknown[]) => unknown)(...args);
};
const change = (node: Element, value: string) => trigger(node, 'onChange', { target: { value } });
const enter = (extra: { key?: string; shiftKey?: boolean; keyCode?: number; nativeEvent?: { isComposing: boolean; keyCode?: number } } = {}) => ({
  key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, prevented: false,
  preventDefault() { this.prevented = true; }, ...extra,
});
const tick = () => new Promise(resolve => setImmediate(resolve));
const CreateBot = () => null;
const FishLogo = () => null;
const fixture = ({ mode = 'group', sectionId, ready = true, prefs = {}, bots = [
  { id: 'chief', name: 'Chief', role: 'main' },
  { id: 'worker', name: 'Worker', role: 'helper' },
], agents = [] }: { mode?: Props['mode']; sectionId?: string; ready?: boolean; prefs?: Props['roster']['prefs']; bots?: Bot[]; agents?: unknown[] } = {}) => {
  const calls = { send: [] as [string, string][], rooms: [] as string[][], sessions: [] as string[], trace: [] as unknown[][] };
  const actions: Actions = {
    closeOverlay() { calls.trace.push(['close']); },
    createRoom: async (ids, roomOptions) => { calls.rooms.push(ids); calls.trace.push(['createRoom', ids, roomOptions]); return { id: 'room1' }; },
    send: async (id, value) => { calls.send.push([id, value]); calls.trace.push(['send', id, value]); },
    openSession: id => { calls.sessions.push(id); calls.trace.push(['openSession', id]); },
    showDetails: (id, tab) => { calls.trace.push(['showDetails', id, tab]); },
    setFlags: async (id, patch) => { calls.trace.push(['setFlags', id, patch]); },
  };
  const roster = { ready, prefs, bots, byId: Object.fromEntries(bots.map(bot => [bot.id, bot])), agents };
  const view = mount(NewChat, { mode, sectionId, paneLeft: 112, roster, actions, CreateBot, FishLogo });
  const tree = () => view.render();
  const pick = async (name: string) => {
    const row = options(tree()).find(child => text(child).includes(name));
    assert.ok(row, `no option for ${name}`);
    trigger(row, 'onClick');
    await tick();
  };
  return { view, actions, calls, tree, pick };
};

// The four upstream cases keep their inputs and assertions. Each pick settles via
// the original async guard before the next render reads the new state.
const pane = async (t: TestContext, config: Parameters<typeof fixture>[0] = {}) => {
  const state = fixture(config);
  t.after(state.view.unmount);
  await state.pick('Chief');
  await state.pick('Worker');
  change(textarea(state.tree()), 'hello team');
  return state;
};

test('with Enter sending on, a plain Enter sends the message to the group', async t => {
  const { calls, tree } = await pane(t, { prefs: { enterToSend: true } });
  const event = enter();
  trigger(textarea(tree()), 'onKeyDown', event);
  await tick();
  assert.equal(event.prevented, true);
  assert.deepEqual(calls.rooms, [['chief', 'worker']]);
  assert.deepEqual(calls.send, [['room1', 'hello team']]);
});

test('with Enter sending saved off, a plain Enter is the field\'s own newline', async t => {
  const { calls, tree } = await pane(t, { prefs: { enterToSend: false } });
  const event = enter();
  trigger(textarea(tree()), 'onKeyDown', event);
  await tick();
  assert.equal(event.prevented, false);
  assert.deepEqual(calls.send, []);
  assert.deepEqual(calls.rooms, []);
  trigger(label(tree(), 'Send message'), 'onClick');
  await tick();
  assert.deepEqual(calls.send, [['room1', 'hello team']]);
});

test('a roster still loading keeps a saved off and a first-time default', async t => {
  const saved = await pane(t, { ready: false, prefs: { enterToSend: false } });
  const off = enter();
  trigger(textarea(saved.tree()), 'onKeyDown', off);
  await tick();
  assert.equal(off.prevented, false);
  assert.deepEqual(saved.calls.send, []);
  const fresh = await pane(t, { ready: false, prefs: {} });
  const on = enter();
  trigger(textarea(fresh.tree()), 'onKeyDown', on);
  await tick();
  assert.equal(on.prevented, true);
  assert.deepEqual(fresh.calls.send, [['room1', 'hello team']]);
});

test('Shift+Enter and IME confirmation keep their default behavior', async t => {
  for (const extra of [{ shiftKey: true }, { nativeEvent: { isComposing: true } }, { keyCode: 229 }, { nativeEvent: { isComposing: false, keyCode: 229 } }]) {
    const { calls, tree } = await pane(t, { prefs: { enterToSend: true } });
    const event = enter(extra);
    trigger(textarea(tree()), 'onKeyDown', event);
    await tick();
    assert.equal(event.prevented, false);
    assert.deepEqual(calls.send, []);
    assert.deepEqual(calls.rooms, []);
  }
});

// Each added case drives the original controls, not a parallel model of NewChat.
test('search only lists matching Bots, including hidden names and roles; Enter opens the selected ID', async t => {
  const { tree, view, calls } = fixture({ mode: 'search', bots: [
    { id: 'visible', name: '編集Bot', role: 'REVIEW: 校正' },
    { id: 'hidden', name: '校正Bot', role: 'review', hidden: true },
    { id: 'other', name: '設計Bot', role: 'Design' },
  ] });
  t.after(view.unmount);
  assert.deepEqual(optionLabels(tree()), ['編集Bot', '校正Bot', '設計Bot']);
  change(recipient(tree()), '未登録');
  assert.deepEqual(optionLabels(tree()), []);
  assert.equal(text(ofClass(tree(), 'bt-hint')), 'No Bots match');
  change(recipient(tree()), '  校正  ');
  assert.deepEqual(optionLabels(tree()), ['編集Bot', '校正Bot']);
  change(recipient(tree()), '  reVIEW  ');
  const input = recipient(tree());
  trigger(input, 'onKeyDown', enter({ key: 'ArrowDown' }));
  assert.deepEqual(options(tree()).map(row => row.props['aria-selected']), [false, true]);
  trigger(recipient(tree()), 'onKeyDown', enter({ key: 'ArrowUp' }));
  assert.deepEqual(options(tree()).map(row => row.props['aria-selected']), [true, false]);
  trigger(recipient(tree()), 'onKeyDown', enter({ key: 'ArrowDown' }));
  for (const event of [enter({ keyCode: 229 }), enter({ nativeEvent: { isComposing: true } })]) {
    trigger(recipient(tree()), 'onKeyDown', event);
    assert.equal(event.prevented, false);
  }
  assert.deepEqual(calls.trace, []);
  const event = enter();
  trigger(recipient(tree()), 'onKeyDown', event);
  await tick();
  assert.equal(event.prevented, true);
  assert.deepEqual(calls.trace, [['setFlags', 'hidden', { hidden: false }], ['openSession', 'hidden'], ['close']]);
});

test('Group picks admin first, excludes selected IDs, removes tokens, and requests greeting only for no text', async t => {
  const { tree, view, pick, calls } = fixture({ mode: 'new', sectionId: 'section-2' });
  t.after(view.unmount);
  assert.deepEqual(optionLabels(tree()), ['Create new Bot', 'Create group chat', 'Chief', 'Worker']);
  await pick('Create group chat');
  assert.equal(recipient(tree()).props.placeholder, 'Choose the group admin');
  await pick('Chief');
  assert.equal(ofClass(tree(), 'bt-send bt-to-create').props.disabled, true);
  assert.deepEqual(optionLabels(tree()), ['Worker']);
  await pick('Worker');
  assert.equal(textarea(tree()).props.placeholder, 'Message Chief and Worker');
  assert.deepEqual(optionLabels(tree()), []);
  trigger(label(tree(), 'Remove Worker'), 'onClick');
  assert.deepEqual(optionLabels(tree()), ['Worker']);
  trigger(recipient(tree()), 'onKeyDown', enter({ key: 'Backspace' }));
  assert.equal(recipient(tree()).props.placeholder, 'Choose the group admin');
  await pick('Worker');
  await pick('Chief');
  change(textarea(tree()), '  ');
  trigger(ofClass(tree(), 'bt-send bt-to-create'), 'onClick');
  await tick();
  assert.deepEqual(calls.trace, [['createRoom', ['worker', 'chief'], { admin: 'worker', sectionId: 'section-2', greet: true }], ['openSession', 'room1'], ['close']]);
});

test('removing a Group admin retains the remaining recipients for an admin-less send', async t => {
  const { tree, view, pick, calls } = fixture({ mode: 'group', bots: [
    { id: 'chief', name: 'Chief' }, { id: 'writer', name: 'Writer' }, { id: 'reviewer', name: 'Reviewer' },
  ] });
  t.after(view.unmount);
  await pick('Chief');
  await pick('Writer');
  await pick('Reviewer');
  trigger(label(tree(), 'Remove Chief'), 'onClick');
  assert.equal(recipient(tree()).props.placeholder, 'Choose the group admin');
  assert.equal(textarea(tree()).props.placeholder, 'Message Writer and Reviewer');
  assert.deepEqual(optionLabels(tree()), ['Chief']);
  change(textarea(tree()), '  記事を見直す  ');
  trigger(label(tree(), 'Send message'), 'onClick');
  await tick();
  assert.deepEqual(calls.trace, [['createRoom', ['writer', 'reviewer'], {}], ['send', 'room1', '記事を見直す'],
    ['openSession', 'room1'], ['close']]);
});

const long = '漢'.repeat(1498) + '🧵終'; // 1501 UTF-16 code units
const paste = (node: Element, value: string, files: unknown[] = []) => {
  const event = { clipboardData: { files, getData: (kind: string) => { assert.equal(kind, 'text/plain'); return value; } },
    prevented: false, preventDefault() { this.prevented = true; } };
  trigger(node, 'onPaste', event);
  return event.prevented;
};
const pasteCard = (node: unknown) => {
  const dock = ofClass(node, 'bt-paste-dock');
  return (dock?.props.children[0] ?? undefined) as Element | undefined;
};

test('long paste threshold, file bypass, put back and remove preserve the original NewChat text semantics', t => {
  const { tree, view } = fixture({ mode: 'new' });
  t.after(view.unmount);
  change(textarea(tree()), 'prefix');
  assert.equal(paste(textarea(tree()), 'x'.repeat(1500)), false);
  assert.equal(paste(textarea(tree()), long, [{}]), false);
  assert.equal(pasteCard(tree()), undefined);
  assert.equal(paste(textarea(tree()), long), true);
  const card = pasteCard(tree())!;
  assert.equal(card.props.text, long);
  const draw = card.type as (props: Element['props']) => Element;
  const controls = draw(card.props);
  assert.equal(text(ofClass(controls, 'bt-paste-label')), `Pasted text · ${long.length.toLocaleString()} characters`);
  trigger(ofClass(controls, 'bt-paste-put'), 'onClick');
  assert.equal(textarea(tree()).props.value, 'prefix' + long);
  assert.equal(pasteCard(tree()), undefined);
  assert.equal(paste(textarea(tree()), long), true);
  trigger(label(draw(pasteCard(tree())!.props), 'Remove pasted text'), 'onClick');
  assert.equal(textarea(tree()).props.value, 'prefix' + long);
  assert.equal(pasteCard(tree()), undefined);
});

test('creating from the list passes the trimmed name, section and full brief; Back keeps the same draft', async t => {
  const { tree, view, pick, calls } = fixture({ mode: 'new', sectionId: 'section-4' });
  t.after(view.unmount);
  change(recipient(tree()), '  chIEF ');
  assert.deepEqual(optionLabels(tree()), ['Chief']);
  change(recipient(tree()), '  記録係 ');
  change(textarea(tree()), '  依頼: ');
  paste(textarea(tree()), long);
  await pick('Create new Bot “記録係”');
  assert.equal(tree().props.style && (tree().props.style as { left: number }).left, 112);
  const form = () => all(tree(), node => node.type === CreateBot)[0];
  assert.deepEqual(form().props.start, { name: '記録係', fromList: true, sectionId: 'section-4' });
  assert.equal(form().props.canGoBack, true);
  assert.equal(form().props.brief, '依頼: ' + long);
  const previousForm = form();
  trigger(previousForm, 'onBack');
  trigger(previousForm, 'onCreated', { id: 'late-old-creation' });
  assert.equal(recipient(tree()).props.value, '  記録係 ');
  assert.equal(textarea(tree()).props.value, '  依頼: ');
  assert.equal(pasteCard(tree())?.props.text, long);
  assert.deepEqual(calls.trace, []);
  await pick('Create new Bot “記録係”');
  trigger(form(), 'onCreated', { id: 'new-record-id' });
  assert.deepEqual(calls.trace, [['close'], ['openSession', 'new-record-id'], ['showDetails', 'new-record-id', 'settings']]);
});

test('direct Create mounts the same form without a Back-to-list draft', t => {
  const { tree, view, calls } = fixture({ mode: 'create', sectionId: 'section-9' });
  t.after(view.unmount);
  const form = all(tree(), node => node.type === CreateBot)[0];
  assert.deepEqual(form.props.start, { name: '', fromList: false, sectionId: 'section-9' });
  assert.equal(form.props.brief, '');
  assert.equal(form.props.canGoBack, false);
  trigger(form, 'onBack');
  assert.deepEqual(calls.trace, [['close']]);
});

test('a failed direct send leaves the query, message and card intact; retry uses the same target and text', async t => {
  const { tree, view, actions, calls, pick } = fixture({ mode: 'new', sectionId: 'section-3' });
  t.after(view.unmount);
  const send = actions.send;
  let reject!: (failure: Error) => void;
  actions.send = (id, body) => {
    assert.equal(id, 'chief');
    assert.equal(body, '確認: ' + long);
    return new Promise((_, refuse) => { reject = refuse; });
  };
  change(recipient(tree()), ' Chief ');
  change(textarea(tree()), '  確認: ');
  paste(textarea(tree()), long);
  const row = options(tree())[0];
  trigger(row, 'onClick');
  trigger(row, 'onClick'); // before React could commit a busy render
  await tick();
  assert.deepEqual(calls.trace, [['setFlags', 'chief', { sectionId: 'section-3' }]]);
  reject(new Error('Send not accepted'));
  await tick();
  assert.equal(text(ofClass(tree(), 'bt-error')), 'Send not accepted');
  assert.equal(recipient(tree()).props.value, ' Chief ');
  assert.equal(textarea(tree()).props.value, '  確認: ');
  assert.equal(pasteCard(tree())?.props.text, long);
  assert.deepEqual(calls.sessions, []);
  actions.send = send;
  await pick('Chief');
  assert.equal(ofClass(tree(), 'bt-error'), undefined);
  assert.deepEqual(calls.trace, [['setFlags', 'chief', { sectionId: 'section-3' }], ['setFlags', 'chief', { sectionId: 'section-3' }],
    ['send', 'chief', '確認: ' + long], ['openSession', 'chief'], ['close']]);
});

test('Group post refusal retains the selected IDs, typed text and paste; completed post opens the returned room', async t => {
  const { tree, actions, calls, view } = await pane(t, { sectionId: 'group-section' });
  paste(textarea(tree()), long);
  const send = actions.send;
  actions.send = async (id, message) => { assert.equal(id, 'room1'); assert.equal(message, 'hello team' + long); throw 'Offline'; };
  trigger(label(tree(), 'Send message'), 'onClick');
  await tick();
  assert.deepEqual(calls.trace, [['createRoom', ['chief', 'worker'], { admin: 'chief', sectionId: 'group-section' }]]);
  assert.equal(text(ofClass(tree(), 'bt-error')), 'Offline');
  assert.equal(textarea(tree()).props.placeholder, 'Message Chief and Worker');
  assert.equal(textarea(tree()).props.value, 'hello team');
  assert.equal(pasteCard(tree())?.props.text, long);
  assert.equal(label(tree(), 'Send message').props.disabled, false);
  actions.send = send;
  trigger(ofClass(tree(), 'bt-send bt-to-create'), 'onClick');
  await tick();
  assert.deepEqual(calls.trace.slice(1), [['createRoom', ['chief', 'worker'], { admin: 'chief', sectionId: 'group-section' }],
    ['send', 'room1', 'hello team' + long], ['openSession', 'room1'], ['close']]);
  assert.equal(ofClass(tree(), 'bt-error'), undefined);
  view.unmount();
});

const escape = (extra: { isComposing?: boolean; keyCode?: number; prevented?: boolean } = {}) => {
  const event = new Event('keydown', { cancelable: true });
  Object.assign(event, { key: 'Escape', keyCode: extra.keyCode ?? 27, isComposing: extra.isComposing ?? false });
  if (extra.prevented) event.preventDefault();
  browser.dispatchEvent(event);
};

test('Escape respects the original layer stack, IME and a handled event; unmount removes the listener', t => {
  const { tree, view, calls } = fixture({ mode: 'search' });
  t.after(view.unmount);
  tree();
  let topClosed = 0;
  const layer = mount(() => useEscape(() => { topClosed++; }, true, { priority: 1 }), undefined);
  layer.render();
  t.after(layer.unmount);
  escape({ isComposing: true });
  escape({ keyCode: 229 });
  escape({ prevented: true });
  assert.equal(topClosed, 0);
  assert.deepEqual(calls.trace, []);
  escape();
  assert.equal(topClosed, 1);
  assert.deepEqual(calls.trace, []);
  layer.unmount();
  escape();
  assert.deepEqual(calls.trace, [['close']]);
  view.unmount();
  escape();
  assert.deepEqual(calls.trace, [['close']]);
});

test('a pending Group create does not post or navigate after the user closes the pane', async t => {
  const { tree, actions, calls } = await pane(t);
  let resolveRoom!: (room: { id: string }) => void;
  actions.createRoom = (ids, options) => {
    calls.trace.push(['createRoom', ids, options]);
    return new Promise(resolve => { resolveRoom = resolve; });
  };
  trigger(label(tree(), 'Send message'), 'onClick');
  assert.equal(label(tree(), 'Send message').props.disabled, true);
  escape();
  resolveRoom({ id: 'late-room' });
  await tick();
  assert.deepEqual(calls.trace, [['createRoom', ['chief', 'worker'], { admin: 'chief' }], ['close']]);
});

test('an accepted send from an unmounted pane never opens the old Bot in a replacement pane', async t => {
  const old = fixture({ mode: 'new' });
  const next = fixture({ mode: 'search' });
  t.after(old.view.unmount);
  t.after(next.view.unmount);
  let accept!: () => void;
  old.actions.send = (id, message) => {
    old.calls.trace.push(['send', id, message]);
    return new Promise(resolve => { accept = resolve; });
  };
  change(recipient(old.tree()), 'Chief');
  change(textarea(old.tree()), 'before switching');
  trigger(options(old.tree())[0], 'onClick');
  assert.equal(ofClass(old.tree(), 'bt-newchat').props['aria-busy'], true);
  old.view.unmount();
  change(recipient(next.tree()), 'Worker');
  accept();
  await tick();
  assert.deepEqual(old.calls.trace, [['send', 'chief', 'before switching']]);
  assert.deepEqual(next.calls.trace, []);
  assert.equal(recipient(next.tree()).props.value, 'Worker');
  assert.deepEqual(optionLabels(next.tree()), ['Worker']);
});

test('Add DSH Agent is optional and only appears before one exists', async t => {
  const before = fixture({ mode: 'new' });
  const afterAdd = fixture({ mode: 'new', agents: [{ id: 'agent-1' }] });
  t.after(before.view.unmount);
  t.after(afterAdd.view.unmount);
  before.actions.addAgent = afterAdd.actions.addAgent = async () => { before.calls.trace.push(['addAgent']); };
  assert.deepEqual(optionLabels(before.tree()), ['Create new Bot', 'Create group chat', 'Add DSH Agent', 'Chief', 'Worker']);
  assert.equal(all(before.tree(), node => node.type === FishLogo)[0].props.size, 16);
  assert.deepEqual(optionLabels(afterAdd.tree()), ['Create new Bot', 'Create group chat', 'Chief', 'Worker']);
  await before.pick('Add DSH Agent');
  assert.deepEqual(before.calls.trace, [['addAgent'], ['close']]);
});

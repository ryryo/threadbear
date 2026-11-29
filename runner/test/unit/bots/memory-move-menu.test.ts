// Adapts DS-Bot d104d9ca test/memory.test.js:2002–2066 and test/model-menu.test.js:151–177.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { act, createElement as h, type ReactNode } from 'react';

// The browser module is plain JavaScript; type only the fixture-owned ports.
const { MemoryDialog }: { MemoryDialog: (props: DialogProps) => ReactNode } = await import(
  new URL('../../../src/bots/profile-panel/memory-dialog.mjs', import.meta.url).href
);
const labels = Reflect.get(globalThis, 'location')?.search === '?lang=ja' ? {
  move: '移動先…', team: 'チームメモリ', bots: 'Bot', groups: 'グループチャット',
  options: 'メモリのオプション', entries: 'すべての項目', saving: '保存中…', retry: '再試行',
} : {
  move: 'Move to…', team: 'Team memory', bots: 'Bots', groups: 'Group chats',
  options: 'Memory options', entries: 'All entries', saving: 'Saving…', retry: 'Try again',
};

// Use ReactDOM's delegated listeners, as in task-island-port.test.ts. This fixture
// supplies rectangles and focus, not browser layout or native keyboard defaults.
class Element {
  nodeType = 1;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: Element | null = null;
  children: Element[] = [];
  attrs = new Map<string, string>();
  style: Record<string, unknown> = { setProperty(name: string, value: string | number) { Reflect.set(this, name, value); } };
  disabled = false;
  listeners = new Map<string, Set<(event: UIEvent) => void>>();
  box = { top: 90, bottom: 118, right: 510 };
  readonly nodeName: string;
  readonly ownerDocument: Dom | null;
  readonly nodeValue: string | null;
  constructor(nodeName: string, ownerDocument: Dom | null, nodeValue: string | null = null) {
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this.nodeValue = nodeValue;
  }
  get tagName() { return this.nodeName; }
  get isConnected(): boolean { return this.nodeType === 9 || this.parentNode?.isConnected === true; }
  get firstChild() { return this.children[0] ?? null; }
  get textContent(): string { return this.nodeValue ?? this.children.map(node => node.textContent).join(''); }
  set textContent(value: string) {
    for (const child of this.children.slice()) this.removeChild(child);
    if (value) this.appendChild(this.ownerDocument!.createTextNode(value));
  }
  setAttribute(name: string, value: string) { this.attrs.set(name, String(value)); if (name === 'disabled') this.disabled = true; }
  setAttributeNS(_ns: string, name: string, value: string) { this.setAttribute(name, value); }
  removeAttribute(name: string) { this.attrs.delete(name); if (name === 'disabled') this.disabled = false; }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  insertBefore(child: Element, before: Element | null) {
    child.parentNode?.removeChild(child);
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
    child.parentNode = this;
  }
  appendChild(child: Element) { this.insertBefore(child, null); }
  removeChild(child: Element) {
    if (child.contains(this.ownerDocument?.activeElement)) this.ownerDocument!.activeElement = this.ownerDocument!.body;
    this.children.splice(this.children.indexOf(child), 1);
    child.parentNode = null;
  }
  addEventListener(type: string, fn: (event: UIEvent) => void, capture = false) {
    const key = `${type}:${capture}`;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key)!.add(fn);
  }
  removeEventListener(type: string, fn: (event: UIEvent) => void, capture = false) { this.listeners.get(`${type}:${capture}`)?.delete(fn); }
  contains(node?: Element | null): boolean { return !!node && (this === node || this.children.some(child => child.contains(node))); }
  focus() { if (this.isConnected && !this.disabled) this.ownerDocument!.activeElement = this; }
  getBoundingClientRect() { return this.box; }
  querySelectorAll(selector: string) {
    assert.equal(selector, 'button[role^="menuitem"]:not(:disabled)');
    return all(this, node => node.tagName === 'BUTTON' && node.getAttribute('role')?.startsWith('menuitem') === true && !node.disabled);
  }
}
class Dom extends Element {
  override nodeType = 9;
  body = this.createElement('body');
  documentElement = this.createElement('html');
  activeElement = this.body;
  constructor() { super('#document', null); this.appendChild(this.documentElement); this.documentElement.appendChild(this.body); }
  createElement(tag: string) { return new Element(tag.toUpperCase(), this); }
  createElementNS(ns: string, tag: string) { return Object.assign(this.createElement(tag), { namespaceURI: ns }); }
  createTextNode(text: string) { return Object.assign(new Element('#text', this, text), { nodeType: 3 }); }
}
class UIEvent {
  button = 0;
  key = '';
  keyCode = 0;
  isComposing = false;
  defaultPrevented = false;
  stopped = false;
  immediate = false;
  readonly type: string;
  readonly target: Element;
  constructor(type: string, target: Element, opts: object) { this.type = type; this.target = target; Object.assign(this, opts); }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
  stopImmediatePropagation() { this.stopped = this.immediate = true; }
}
const document = new Dom();
const window = Object.assign(new Element('WINDOW', document), {
  document, HTMLElement: Element, HTMLIFrameElement: class {}, innerWidth: 640, innerHeight: 480,
  matchMedia: () => ({ matches: false }),
});
Object.assign(globalThis, { window, document, HTMLElement: Element, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const all = (node: Element, match: (node: Element) => boolean): Element[] => [
  ...(match(node) ? [node] : []), ...node.children.flatMap(child => all(child, match)),
];
function one(items: Element[]) { assert.equal(items.length, 1); return items[0]!; }
function dispatch(target: Element, type: string, opts: object = {}) {
  const event = new UIEvent(type, target, opts);
  if (type === 'click' && target.disabled) return event;
  const path = [target];
  while (path.at(-1)?.parentNode) path.push(path.at(-1)!.parentNode!);
  path.push(window);
  for (const capture of [true, false]) for (const node of capture ? path.toReversed() : path) {
    for (const listener of node.listeners.get(`${type}:${capture}`) ?? []) {
      listener(event);
      if (event.immediate) break;
    }
    if (event.stopped) return event;
  }
  return event;
}

const owner = { id: 'b2', name: 'Coder' };
const row = { scope: 'own', id: 'same-id', revision: 'rev-b2', text: 'Coder drafts in plain words', pinned: true,
  until: '2099-01-01', added: '2026-11-28', target: { entryId: 'same-id', file: 'MEMORY.md', fingerprint: 'a'.repeat(64) } };
const second = { ...row, topic: 'drafts', target: { ...row.target, file: 'drafts.md', fingerprint: 'b'.repeat(64) } };
const teamRow = { ...row, scope: 'team', text: 'The team reads this', revision: 'rev-team', target: { ...row.target, fingerprint: 'c'.repeat(64) } };
const noTarget = { ...row, id: 'old-id', text: 'No exact target', target: undefined };
const bot = { key: 'place_1', kind: 'bot', name: 'Writer' };
const team = { key: 'place_2', kind: 'team', name: 'Team memory' };
const group = { key: 'place_3', kind: 'group', name: 'Launch' };
const seed = { entries: [row, second, teamRow, noTarget], activeCount: 4, canAsk: true, sizes: { own: 270, team: 110, group: 0 },
  limits: { own: 2200, team: 2200, group: 2200 }, summary: null, summarizing: false, movePlaces: { own: [group, bot, team], team: [] } };

type DialogProps = {
  owner: { id: string; name: string; group?: boolean };
  actions: {
    memoryView: () => Promise<unknown>;
    closeMemory: () => void;
    memoryMove?: (owner: string, entry: typeof row, place: string) => Promise<void>;
  };
};

async function mount(t: TestContext, props: DialogProps) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container as unknown as Parameters<typeof createRoot>[0]);
  t.after(() => act(async () => { root.unmount(); document.body.removeChild(container); }));
  const attr = (name: string, value: string, from = container) => all(from, node => node.getAttribute(name) === value);
  const button = (name: string) => one(all(container, node => node.tagName === 'BUTTON' && (node.getAttribute('aria-label') ?? node.textContent) === name));
  const click = (node: Element) => act(async () => { node.focus(); dispatch(node, 'mousedown'); dispatch(node, 'click'); });
  const key = (key: string, opts: object = {}) => act(async () => { dispatch(document.activeElement, 'keydown', { key, ...opts }); });
  const triggers = () => attr('aria-label', labels.move).filter(node => node.tagName === 'BUTTON');
  const menus = () => attr('role', 'menu').filter(node => node.getAttribute('aria-hidden') !== 'true');
  await act(async () => root.render(h(MemoryDialog, props)));
  await click(button(labels.options));
  await click(button(labels.entries));
  return { container, attr, button, click, key, triggers, menus };
}

test('only exact rows with projected destinations can open Move; groups, placement and Escape match DS-Bot', async t => {
  let closed = 0;
  const ui = await mount(t, { owner, actions: { memoryView: async () => seed, closeMemory: () => closed++, memoryMove: async () => assert.fail('unexpected move') } });
  assert.equal(ui.triggers().length, 2);
  const [upper, lower] = ui.triggers();
  lower!.box = { top: 365, bottom: 393, right: 510 };
  assert.deepEqual(all(lower!, node => node.getAttribute('d') !== null).map(node => node.getAttribute('d')), ['M3.5 10h9.5', 'M9.5 6l4 4-4 4', 'M16.5 4.5v11']);
  await ui.click(upper!);
  let menu = one(ui.menus());
  assert.equal(menu.getAttribute('aria-label'), labels.move);
  assert.equal(upper!.getAttribute('aria-controls'), menu.getAttribute('id'));
  assert.equal(one(ui.attr('role', 'dialog')).getAttribute('aria-owns'), menu.getAttribute('id'));
  assert.equal(lower!.getAttribute('aria-expanded'), 'false');
  assert.equal(menu.style.top, '122px');
  assert.equal(menu.style.right, '130px');
  assert.equal(menu.style.maxHeight, '350px');
  assert.deepEqual(ui.attr('role', 'menuitem', menu).map(node => node.textContent), [labels.team, 'Writer', 'Launch']);
  assert.equal(menu.textContent, `${labels.team}${labels.bots}Writer${labels.groups}Launch`);
  await ui.click(lower!);
  menu = one(ui.menus());
  assert.equal(menu.style.bottom, '119px');
  assert.equal(menu.style.maxHeight, '353px');
  assert.equal(menu.style['--bt-origin'], 'bottom right');
  await ui.key('ArrowDown');
  assert.equal(document.activeElement, ui.button(labels.team));
  await ui.key('End');
  assert.equal(document.activeElement, ui.button('Launch'));
  await ui.key('Escape', { isComposing: true, keyCode: 229 });
  assert.equal(ui.menus().length, 1);
  await ui.key('Escape');
  assert.equal(ui.menus().length, 0);
  assert.equal(document.activeElement, lower);
  assert.equal(closed, 0);
  await ui.click(upper!);
  await act(async () => { dispatch(ui.button('Writer'), 'scroll'); });
  assert.equal(ui.menus().length, 1, 'scrolling within the menu does not dismiss it');
  const body = one(all(ui.container, node => node.getAttribute('class') === 'bt-mem-body'));
  await act(async () => { dispatch(body, 'scroll'); });
  assert.equal(ui.menus().length, 0);
  await ui.click(upper!);
  await act(async () => { dispatch(body, 'mousedown'); });
  assert.equal(ui.menus().length, 0);
  await ui.key('Escape');
  assert.equal(closed, 1);
  window.innerWidth = 240;
  try {
    upper!.box = { top: 90, bottom: 118, right: 165 };
    await ui.click(upper!);
    const narrow = one(ui.menus());
    assert.equal(narrow.style.right, '28px');
    assert.equal(narrow.style.maxWidth, '200px');
  } finally { window.innerWidth = 640; }
});

test('failure identifies the exact note and selected destination, retry uses the same selection, and success reloads', async t => {
  let snapshot = seed;
  let reads = 0;
  const attempted: unknown[][] = [];
  const first = Promise.withResolvers<void>();
  const retry = Promise.withResolvers<void>();
  const ui = await mount(t, { owner, actions: {
    closeMemory: () => assert.fail('unexpected close'),
    memoryView: async () => { reads++; return snapshot; },
    memoryMove: (...args: unknown[]) => { attempted.push(args); return attempted.length === 1 ? first.promise : retry.promise; },
  } });
  const [other, selected] = ui.triggers();
  await ui.click(selected!);
  const choice = ui.button('Launch');
  await act(async () => { dispatch(choice, 'click'); dispatch(choice, 'click'); });
  assert.deepEqual(attempted, [[owner.id, second, group.key]]);
  assert.equal(ui.menus().length, 0);
  assert.equal(other!.getAttribute('aria-disabled'), 'true');
  assert.ok(one(ui.attr('role', 'status')).textContent.includes(labels.saving));
  await act(async () => { first.reject(new Error('The destination already has different details.')); });
  const alert = one(ui.attr('role', 'alert'));
  assert.match(alert.textContent, /Coder drafts in plain words/);
  assert.match(alert.textContent, /Launch/);
  assert.match(alert.textContent, /The destination already has different details\./);
  assert.equal(ui.triggers().length, 2);
  assert.equal(reads, 1, 'failure does not discard the captured row by forcing a refresh');
  await ui.click(ui.button(labels.retry));
  await ui.click(ui.button(labels.retry));
  assert.deepEqual(attempted, [[owner.id, second, group.key], [owner.id, second, group.key]]);
  assert.equal(attempted[0]![1], attempted[1]![1], 'retry retains the original row and revision');
  snapshot = { ...seed, entries: [row, teamRow, noTarget] };
  await act(async () => { retry.resolve(); });
  assert.equal(reads, 2);
  assert.deepEqual(ui.triggers(), [other]);
  assert.equal(ui.attr('role', 'alert').length, 0);
  assert.equal(document.activeElement, ui.button(labels.options));
});

test('the normal poll dismisses a stale selection without sending a move', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let snapshot = seed;
  const ui = await mount(t, { owner, actions: {
    memoryView: async () => snapshot, closeMemory: () => assert.fail('unexpected close'),
    memoryMove: async () => assert.fail('stale menu sent a move'),
  } });
  const selected = ui.triggers()[1]!;
  await ui.click(selected);
  await ui.key('Home');
  const oldChoice = ui.button(labels.team);
  assert.equal(document.activeElement, oldChoice);
  snapshot = { ...seed, entries: [row, { ...second, revision: 'newer-revision' }, teamRow, noTarget] };
  await act(async () => { t.mock.timers.tick(5_000); });
  assert.equal(ui.menus().length, 0);
  assert.equal(document.activeElement, selected);
  await ui.click(oldChoice);
  await ui.click(selected);
  assert.equal(ui.menus().length, 1, 'the refreshed row may be selected afresh');
});

test('Group and Team rows use only their scope projection; a missing action does not expose Move', async t => {
  const groupOwner = { id: 'r1', name: 'Launch', group: true };
  const groupRow = { ...row, scope: 'group' };
  const groupSeed = { ...seed, entries: [groupRow], movePlaces: { own: [group], group: [team] } };
  const base = { memoryView: async () => groupSeed, closeMemory: () => {} };
  const absent = await mount(t, { owner: groupOwner, actions: base });
  assert.equal(absent.triggers().length, 0);
  const sent: unknown[][] = [];
  const memoryMove = async (...args: unknown[]) => { sent.push(args); };
  const ui = await mount(t, { owner: groupOwner, actions: { ...base, memoryMove } });
  await ui.click(one(ui.triggers()));
  assert.deepEqual(ui.attr('role', 'menuitem', one(ui.menus())).map(node => node.textContent), [labels.team]);
  await ui.click(ui.button(labels.team));
  const teamUi = await mount(t, { owner, actions: { ...base, memoryMove,
    memoryView: async () => ({ ...seed, movePlaces: { team: [group] } }),
  } });
  await teamUi.click(one(teamUi.triggers()));
  assert.deepEqual(teamUi.attr('role', 'menuitem', one(teamUi.menus())).map(node => node.textContent), ['Launch']);
  await teamUi.click(teamUi.button('Launch'));
  assert.deepEqual(sent, [[groupOwner.id, groupRow, team.key], [owner.id, teamRow, group.key]]);
});

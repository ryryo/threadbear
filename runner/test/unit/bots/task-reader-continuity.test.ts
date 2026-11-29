import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement as h } from 'react';
import type { ReactNode } from 'react';
import type { createRoot } from 'react-dom/client';
import { TaskReaderView } from '../../../src/bots/profile-panel/task-island-port/bot-tasks.mjs';
import type { ActionPorts, Bot, ReaderPage, Task } from '../../../src/bots/profile-panel/task-island-port/bot-tasks.mjs';

// Only the DOM operations used by ReactDOM in these fixtures. Events go through
// ReactDOM's delegated listeners, not through extracted component callbacks.
class Element {
  nodeType = 1;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: Element | null = null;
  childNodes: Element[] = [];
  attrs = new Map<string, string>();
  style = {};
  dataset = {};
  disabled = false;
  defaultValue = '';
  value = '';
  listeners = new Map<string, Set<EventListener>>();
  tagName: string;
  nodeName: string;
  ownerDocument: Dom | null;
  nodeValue: string | null;
  constructor(nodeName: string, ownerDocument: Dom | null, nodeValue: string | null = null) {
    this.tagName = this.nodeName = nodeName;
    this.ownerDocument = ownerDocument;
    this.nodeValue = nodeValue;
  }
  get firstChild(): Element | null { return this.childNodes[0] ?? null; }
  get textContent(): string { return this.nodeValue ?? this.childNodes.map(node => node.textContent).join(''); }
  set textContent(text: string) { this.childNodes = []; if (text) this.appendChild(this.ownerDocument!.createTextNode(text)); }
  setAttribute(name: string, value: string) { this.attrs.set(name, String(value)); if (name === 'disabled') this.disabled = true; }
  setAttributeNS(_ns: string, name: string, value: string) { this.setAttribute(name, value); }
  removeAttribute(name: string) { this.attrs.delete(name); if (name === 'disabled') this.disabled = false; }
  getAttribute(name: string) { return this.attrs.get(name) ?? null; }
  insertBefore(child: Element, before: Element | null) {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this;
  }
  appendChild(child: Element) { this.insertBefore(child, null); }
  removeChild(child: Element) { this.childNodes.splice(this.childNodes.indexOf(child), 1); child.parentNode = null; }
  addEventListener(type: string, listener: EventListener, capture = false) {
    const key = `${type}:${capture}`;
    if (!this.listeners.has(key)) this.listeners.set(key, new Set());
    this.listeners.get(key)!.add(listener);
  }
  removeEventListener(type: string, listener: EventListener, capture = false) { this.listeners.get(`${type}:${capture}`)?.delete(listener); }
  get offsetHeight() { return 20; }
  get offsetWidth() { return 240; }
  getAnimations() { return []; }
}

type EventListener = (event: FixtureEvent) => void;
class FixtureEvent {
  button = 0;
  defaultPrevented = false;
  stopped = false;
  type: string;
  target: Element;
  constructor(type: string, target: Element, options: object) { this.type = type; this.target = target; Object.assign(this, options); }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this.stopped = true; }
}

class Dom extends Element {
  override nodeType = 9;
  body = this.createElement('body');
  documentElement = this.createElement('html');
  activeElement = this.body;
  oninput = null;
  constructor() { super('#document', null); this.appendChild(this.documentElement); this.documentElement.appendChild(this.body); }
  createElement(tag: string) { return new Element(tag.toUpperCase(), this); }
  createElementNS(ns: string, tag: string) { return Object.assign(this.createElement(tag), { namespaceURI: ns }); }
  createTextNode(text: string) { return Object.assign(new Element('#text', this, text), { nodeType: 3 }); }
}

// Set up globals before ReactDOM prepares its event plugins (notably input).
const document = new Dom();
const window = Object.assign(new Element('WINDOW', document), { document, HTMLElement: Element, HTMLIFrameElement: class {}, matchMedia: () => ({ matches: false }) });
Object.assign(globalThis, { window, document, HTMLElement: Element, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot: mountRoot } = await import('react-dom/client') as { createRoot: typeof createRoot };

function within(node: Element, predicate: (node: Element) => boolean): Element[] {
  return [...(predicate(node) ? [node] : []), ...node.childNodes.flatMap(child => within(child, predicate))];
}

async function mount(view: ReactNode) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = mountRoot(container as unknown as Parameters<typeof mountRoot>[0]);
  const render = (next: ReactNode) => act(async () => root.render(next));
  const unmount = () => act(async () => { root.unmount(); document.body.removeChild(container); });
  const byClass = (name: string) => within(container, node => (node.getAttribute('class') ?? '').split(' ').includes(name));
  const button = (name: string) => {
    const found = within(container, node => node.tagName === 'BUTTON' && (node.getAttribute('aria-label') ?? node.textContent) === name);
    assert.equal(found.length, 1, name);
    return found[0];
  };
  const dispatch = (target: Element, type: string, opts: object = {}) => {
    const event = new FixtureEvent(type, target, opts);
    const path = [target];
    while (path.at(-1)?.parentNode) path.push(path.at(-1)!.parentNode!);
    path.push(window);
    for (const capture of [true, false]) {
      for (const node of capture ? path.toReversed() : path) {
        for (const listener of node.listeners.get(`${type}:${capture}`) ?? []) listener(event);
        if (event.stopped) return event;
      }
    }
    return event;
  };
  const click = (name: string) => act(async () => { dispatch(button(name), 'click'); });
  await render(view);
  return { container, render, unmount, button, byClass, click };
}

const bot: Bot = { id: 'bot', sessionId: 'origin-a', name: 'Bot' };
const running: Task = { id: 'task', title: 'Task', status: 'running' };
const completed: Task = { ...running, status: 'completed' };
const view = (actions: ActionPorts, task = running, owner = bot) => h(TaskReaderView, { bot: owner, task, actions });
const rows = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `reply ${from + i}`);
const page = (throughSeq: number, cursor: string | null, from: number, to = throughSeq): ReaderPage & { throughSeq: number } => ({
  throughSeq, cursor, items: rows(from, to).map((text, i) => ({ kind: 'user', seq: from + i, text })),
});
const displayed = (ui: Awaited<ReturnType<typeof mount>>) => ui.byClass('bt-tread-user').map(node => node.textContent);

test('a completed native Reader removes an earlier visible page after the Runner changes visibility', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let visibilityEpoch = 'first-visibility';
  const actions: ActionPorts = { readTask: (_bot, _task, cursor) => ({
    ...(cursor ? page(128, null, 1, 64) : page(128, 'earlier-65', 65)), visibilityEpoch,
  }) };
  const ui = await mount(view(actions, completed));
  t.after(ui.unmount);
  await ui.click('Load earlier');
  assert.deepEqual(displayed(ui), rows(1, 128));
  visibilityEpoch = 'changed-visibility';
  await act(async () => { t.mock.timers.tick(2_500); });
  assert.deepEqual(displayed(ui), rows(65, 128));
});

// Real port bounds: each response covers 64 log positions, not necessarily 64
// projected rows. The old cursor remains valid on an append with no scope change.
test('tail refresh keeps both read windows in order after the tail advances a whole page', async t => {
  let head = page(128, 'old-65', 65);
  const actions: ActionPorts = { readTask: (_bot, _task, cursor) => {
    if (cursor === undefined) return head;
    assert.equal(cursor, 'old-65');
    return page(128, null, 1, 64);
  } };
  const ui = await mount(view(actions));
  t.after(ui.unmount);
  await ui.click('Load earlier');
  assert.deepEqual(displayed(ui), rows(1, 128));
  head = page(192, 'new-129', 129);
  await ui.render(view(actions, completed));
  assert.deepEqual(displayed(ui), rows(1, 192));
  assert.equal(ui.byClass('bt-tread-more').length, 0, 'the beginning was already read');
});

test('refresh after withhold purges read windows and ignores an old pagination response', async t => {
  const delayed = Promise.withResolvers<ReaderPage>();
  const freshEarlier = Promise.withResolvers<ReaderPage>();
  let withheld = false;
  const actions: ActionPorts = { readTask: (_bot, _task, cursor) => {
    if (cursor === undefined) return withheld ? page(256, 'new-193', 193) : page(192, 'old-129', 129);
    if (cursor === 'new-193') return freshEarlier.promise;
    if (withheld) throw new Error('The task reader is unavailable.');
    if (cursor === 'old-129') return page(192, 'old-65', 65, 128);
    assert.equal(cursor, 'old-65');
    return delayed.promise;
  } };
  const ui = await mount(view(actions));
  t.after(ui.unmount);
  await ui.click('Load earlier');
  assert.deepEqual(displayed(ui), rows(65, 192));
  await ui.click('Load earlier');
  withheld = true;
  await ui.render(view(actions, completed));
  assert.deepEqual(displayed(ui), rows(193, 256));
  assert.equal(ui.button('Load earlier').disabled, false);
  await ui.click('Load earlier');
  await act(async () => { delayed.resolve(page(192, null, 1, 64)); });
  assert.deepEqual(displayed(ui), rows(193, 256), 'a late response cannot restore old private rows');
  assert.equal(ui.button('Loading…').disabled, true, 'a late response cannot unlock fresh pagination');
  await act(async () => { freshEarlier.resolve(page(256, 'new-129', 130, 192)); });
  assert.deepEqual(displayed(ui), rows(130, 256), 'do not restore withheld seq 129');
});

test('a changed scope at the same throughSeq and a subsequent rewind remove unreturned rows', async t => {
  let head = page(128, 'before-withhold', 65);
  const actions: ActionPorts = { readTask: (_bot, _task, cursor) => {
    if (cursor === undefined) return head;
    assert.equal(cursor, 'before-withhold');
    return page(128, null, 1, 64);
  } };
  const ui = await mount(view(actions));
  t.after(ui.unmount);
  await ui.click('Load earlier');
  head = page(128, 'after-withhold', 66);
  await ui.render(view(actions, completed));
  assert.deepEqual(displayed(ui), rows(66, 128));
  await ui.render(view(actions));
  head = page(3, null, 3);
  await ui.render(view(actions, completed));
  assert.deepEqual(displayed(ui), ['reply 3']);
  assert.equal(ui.byClass('bt-tread-more').length, 0);
});

test('a cursorless first window is refreshed using the new snapshot, not cached text', async t => {
  let head = page(64, null, 1);
  const actions: ActionPorts = { readTask: (_bot, _task, cursor) => {
    if (cursor === undefined) return head;
    assert.equal(cursor, 'new-65');
    return page(128, null, 2, 64); // Seq 1 is no longer visible.
  } };
  const ui = await mount(view(actions));
  t.after(ui.unmount);
  head = page(128, 'new-65', 65);
  await ui.render(view(actions, completed));
  assert.deepEqual(displayed(ui), rows(2, 128));
});

test('a denied refresh removes all transcript text and never substitutes a stale task preview', async t => {
  const task = { ...running, summary: 'Private result preview' };
  let denied = false;
  const actions: ActionPorts = { readTask: (_bot, _task, cursor) => {
    if (denied) throw new Error('The task reader is unavailable.');
    return cursor === undefined ? page(128, 'earlier', 65) : page(128, null, 1, 64);
  } };
  const ui = await mount(view(actions, task));
  t.after(ui.unmount);
  await ui.click('Load earlier');
  denied = true;
  await ui.render(view(actions, { ...task, status: 'completed' }));
  assert.deepEqual(displayed(ui), []);
  assert.equal(ui.byClass('bt-tread-err')[0]?.textContent, 'The task reader is unavailable.');
  assert.doesNotMatch(ui.container.textContent, /Private result preview/);
  assert.equal(ui.byClass('bt-tread-more').length, 0);
});

test('focus change to another origin remounts even if bot and task IDs match', async t => {
  const old = Promise.withResolvers<ReaderPage>();
  const before: ActionPorts = { readTask: (_bot, _task, cursor) => cursor === undefined ? page(128, 'earlier', 65) : old.promise };
  const after: ActionPorts = { readTask: () => page(1, null, 1) };
  const ui = await mount(view(before));
  t.after(ui.unmount);
  await ui.click('Load earlier');
  await ui.render(view(after, running, { ...bot, sessionId: 'origin-b' }));
  assert.deepEqual(displayed(ui), ['reply 1']);
  await act(async () => { old.resolve(page(128, null, 1, 64)); });
  assert.deepEqual(displayed(ui), ['reply 1']);
});

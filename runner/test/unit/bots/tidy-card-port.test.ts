// Adapts DS Bot test/memory.test.js:2314–2357 at d104d9ca18d69a35460f14e15dff4d553181433a.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { act, createElement as h, useState } from 'react';
import type { createRoot } from 'react-dom/client';
import { EntriesTidyNote } from '../../../src/bots/profile-panel/tidy-card-port/tidy-card.mjs';
import type { EntriesTidyProps, Tidy } from '../../../src/bots/profile-panel/tidy-card-port/tidy-card.mjs';

// Like task-island-port.test.ts, use React DOM's delegated events on a small
// Node fixture. Model only the summary click default, not browser rendering.
class NodeFixture {
  nodeType = 1;
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  parentNode: NodeFixture | null = null;
  children: NodeFixture[] = [];
  attributes = new Map<string, string>();
  style = {};
  listeners = new Map<string, (event: Click) => void>();
  disabled = false;
  readonly tagName: string;
  readonly ownerDocument: DocumentFixture | null;
  nodeValue: string | null;
  constructor(tagName: string, ownerDocument: DocumentFixture | null, nodeValue: string | null = null) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.nodeValue = nodeValue;
  }
  get nodeName() { return this.tagName; }
  get firstChild() { return this.children[0] ?? null; }
  get textContent(): string { return this.nodeValue ?? this.children.map(node => node.textContent).join(''); }
  set textContent(value: string) {
    for (const child of this.children.slice()) this.removeChild(child);
    if (value) this.appendChild(this.ownerDocument!.createTextNode(value));
  }
  get open() { return this.attributes.has('open'); }
  setAttribute(name: string, value: string) { this.attributes.set(name, String(value)); if (name === 'disabled') this.disabled = true; }
  removeAttribute(name: string) { this.attributes.delete(name); if (name === 'disabled') this.disabled = false; }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  insertBefore(child: NodeFixture, before: NodeFixture | null) {
    child.parentNode?.removeChild(child);
    this.children.splice(before ? this.children.indexOf(before) : this.children.length, 0, child);
    child.parentNode = this;
  }
  appendChild(child: NodeFixture) { this.insertBefore(child, null); }
  removeChild(child: NodeFixture) { this.children.splice(this.children.indexOf(child), 1); child.parentNode = null; }
  addEventListener(type: string, listener: (event: Click) => void, capture = false) {
    this.listeners.set(`${type}:${capture}`, listener);
  }
}
class DocumentFixture extends NodeFixture {
  override nodeType = 9;
  constructor() { super('#document', null); }
  createElement(tag: string) { return new NodeFixture(tag.toUpperCase(), this); }
  createTextNode(text: string) { return Object.assign(new NodeFixture('#text', this, text), { nodeType: 3 }); }
}
class Click {
  type = 'click';
  button = 0;
  defaultPrevented = false;
  readonly target: NodeFixture;
  constructor(target: NodeFixture) { this.target = target; }
  preventDefault() { this.defaultPrevented = true; }
}
const document = new DocumentFixture();
const window = { document, HTMLElement: NodeFixture, HTMLIFrameElement: class {} };
Object.assign(globalThis, { window, document, HTMLElement: NodeFixture, IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot: mountRoot } = await import('react-dom/client') as { createRoot: typeof createRoot };
function all(node: NodeFixture, tag: string): NodeFixture[] {
  return [...(node.tagName === tag ? [node] : []), ...node.children.flatMap(child => all(child, tag))];
}
function clickEvent(target: NodeFixture) {
  const event = new Click(target);
  if (target.disabled) return event;
  const path = [target];
  while (path.at(-1)?.parentNode) path.push(path.at(-1)!.parentNode!);
  for (const node of path.toReversed()) node.listeners.get('click:true')?.(event);
  for (const node of path) node.listeners.get('click:false')?.(event);
  const disclosure = path.find(node => node.tagName === 'SUMMARY')?.parentNode;
  if (disclosure && !event.defaultPrevented) {
    if (disclosure.open) disclosure.removeAttribute('open');
    else disclosure.setAttribute('open', '');
  }
  return event;
}

const items = [
  { op: 'retired', text: 'Over now' },
  { op: 'merged', text: 'Facts one and two' },
  { op: 'moved', text: 'Fact number 3', topic: 'details' },
  { op: 'retired', text: 'Fact number 4' },
] as const;
const tidy: Tidy = { scope: 'own', batch: 'batch-212', merged: 2, moved: 1, retired: 2, items };
const before = [
  ...Array.from({ length: 20 }, (_, at) => `MEMORY.md: Fact number ${at + 1}`),
  'MEMORY.md: Keep this forever [pinned: user]', 'MEMORY.md: Over now',
  'shared.md: Other scope stays the same',
];
const after = [
  'MEMORY.md: Facts one and two', ...before.slice(4, 21), 'details.md: Fact number 3', before[22],
];
type View = { tidy: Tidy | null; entries: string[] };
type Props = EntriesTidyProps<View>;
function mount() {
  const container = document.createElement('div');
  const root = mountRoot(container as unknown as Parameters<typeof mountRoot>[0]);
  const render = (next: ReturnType<typeof h> | null) => act(async () => root.render(next));
  const unmount = () => act(async () => root.unmount());
  const one = (tag: string) => {
    const result = all(container, tag);
    assert.equal(result.length, 1, tag);
    return result[0];
  };
  const click = (tag: string) => act(async () => { clickEvent(one(tag)); });
  return { container, render, unmount, one, click };
}
const unexpected = () => { assert.fail('unexpected action or publish'); };
const props = (changes: Partial<Props> = {}): Props => ({
  ownerId: 'b2', view: { tidy, entries: after }, actions: { memoryTidyUndo: unexpected }, show: unexpected, ...changes,
});

// A synthetic panel follows the original Entries placement and applies the
// returned view, so success is checked through the resulting entries, not just a spy.
function Panel({ initial, ...rest }: Omit<Props, 'view' | 'show'> & { initial: View }) {
  const [view, show] = useState(initial);
  return h('div', { className: 'bt-mem-entries' },
    h(EntriesTidyNote<View>, { ...rest, view, show }),
    h('section', null, view.entries.map(text => h('p', { key: text }, text))));
}

test('latest tidy summary, original styles, Japanese text and exactly the first 20 items', async t => {
  const ui = mount();
  t.after(ui.unmount);
  const archived = Array.from({ length: 20 }, (_, at) => ({ op: 'retired' as const, text: `期限切れ ${at + 5}` }));
  const displayed = [...items, ...archived];
  await ui.render(h(EntriesTidyNote<View>, props({ language: 'ja', view: { tidy: { ...tidy, retired: 22, items: displayed }, entries: after } })));
  assert.equal(ui.one('DETAILS').getAttribute('class'), 'bt-mem-tidy');
  assert.equal(ui.one('SUMMARY').children[0].textContent, '整理完了: 2 件統合、1 件移動、22 件アーカイブ');
  assert.equal(ui.one('BUTTON').textContent, '元に戻す');
  assert.equal(ui.one('DETAILS').open, false);
  await ui.click('SUMMARY');
  assert.equal(ui.one('DETAILS').open, true);
  assert.deepEqual(all(ui.container, 'LI').map(row => row.textContent), displayed.slice(0, 20).map(item => item.text));
  await ui.render(h(EntriesTidyNote<View>, props({ language: 'ja', view: { tidy: { ...tidy, retired: 22, items: displayed.slice() }, entries: after.slice() } })));
  assert.equal(ui.one('DETAILS').open, true); // a refresh of the same batch does not reset disclosure
  await ui.click('SUMMARY');
  assert.equal(ui.one('DETAILS').open, false);
  await ui.render(h(EntriesTidyNote<View>, props({ view: { tidy: null, entries: before } })));
  assert.deepEqual(all(ui.container, 'DETAILS'), []);
  const css = readFileSync(new URL('../../../src/bots/profile-panel/tidy-card-port/tidy-card.css', import.meta.url), 'utf8');
  const original = readFileSync(new URL('../../../../third_party/dsbot/baseline/ds-bot/src/client/styles.js', import.meta.url), 'utf8');
  assert.deepEqual(css.match(/^\.bt-mem-tidy.*$/gm), original.match(/^\.bt-mem-tidy.*$/gm));
  assert.equal(css.match(/^\.bt-mem-tidy.*$/gm)?.length, 3);
});

test('one whole-batch Undo restores the returned entries, with no optimistic change and no auto-open', async t => {
  const ui = mount();
  t.after(ui.unmount);
  const result = Promise.withResolvers<View>();
  const calls: unknown[][] = [];
  await ui.render(h(Panel, { ownerId: 'b2', initial: { tidy, entries: after }, actions: {
    memoryTidyUndo: (...args) => { calls.push(args); return result.promise; },
  } }));
  assert.equal(ui.one('SUMMARY').children[0].textContent, 'Tidied: 2 merged, 1 moved, 2 archived');
  assert.deepEqual(all(ui.one('SECTION'), 'P').map(node => node.textContent), after);
  await act(async () => {
    const button = ui.one('BUTTON');
    assert.equal(clickEvent(button).defaultPrevented, true);
    assert.equal(clickEvent(button).defaultPrevented, true); // before React commits disabled
  });
  assert.equal(ui.one('BUTTON').disabled, true);
  assert.equal(ui.one('BUTTON').textContent, 'Saving…');
  assert.equal(ui.one('DETAILS').open, false);
  await ui.click('BUTTON');
  assert.deepEqual(calls, [['b2', 'own', 'batch-212']]);
  assert.deepEqual(all(ui.one('SECTION'), 'P').map(node => node.textContent), after);
  await act(async () => { result.resolve({ tidy: null, entries: before }); });
  assert.deepEqual(all(ui.container, 'DETAILS'), []);
  assert.deepEqual(all(ui.one('SECTION'), 'P').map(node => node.textContent), before);
});

test('a conflict or transport rejection keeps the card usable and retries the same scope and batch', async t => {
  const ui = mount();
  t.after(ui.unmount);
  const calls: unknown[][] = [];
  const retry = Promise.withResolvers<View>();
  const nextTidy: Tidy = { ...tidy, scope: 'own', merged: 0, moved: 1, retired: 0, items: [items[2]] };
  const conflict = 'This memory has changed since that tidy, so it cannot be undone as a whole.';
  await ui.render(h(Panel, { ownerId: 'b2', initial: { tidy: { ...tidy, scope: 'team' }, entries: after }, actions: {
    memoryTidyUndo: (...args) => {
      calls.push(args);
      if (calls.length === 1) return Promise.reject(new Error(conflict));
      if (calls.length === 2) throw new Error('Connection lost');
      return retry.promise;
    },
  } }));
  await ui.click('BUTTON');
  const alerts = all(ui.container, 'DIV').filter(node => node.getAttribute('role') === 'alert');
  assert.deepEqual(alerts.map(node => node.textContent), [`Undo: ${conflict}`]);
  assert.equal(ui.one('DETAILS').open, false);
  assert.equal(ui.one('BUTTON').disabled, false);
  assert.deepEqual(all(ui.one('SECTION'), 'P').map(node => node.textContent), after);
  await ui.click('SUMMARY');
  await ui.click('BUTTON');
  assert.match(ui.container.textContent, /Connection lost/);
  assert.equal(ui.one('BUTTON').textContent, 'Undo');
  assert.equal(ui.one('BUTTON').disabled, false);
  assert.equal(ui.one('DETAILS').open, true);
  await ui.click('BUTTON');
  assert.equal(ui.one('BUTTON').disabled, true);
  assert.equal(ui.one('DETAILS').open, true);
  assert.doesNotMatch(ui.container.textContent, /Connection lost/);
  assert.deepEqual(calls, Array.from({ length: 3 }, () => ['b2', 'team', 'batch-212']));
  await act(async () => { retry.resolve({ tidy: nextTidy, entries: before }); });
  assert.equal(ui.one('SUMMARY').children[0].textContent, 'Tidied: 0 merged, 1 moved, 0 archived');
  assert.equal(ui.one('DETAILS').open, false);
  assert.deepEqual(all(ui.one('SECTION'), 'P').map(node => node.textContent), before);
});

test('discard late success/refusal after scope, batch, owner or visibility changes', async t => {
  const ui = mount();
  t.after(ui.unmount);
  const scenarios: [string, Partial<Props> | null, boolean][] = [
    ['scope', { view: { tidy: { ...tidy, scope: 'team' }, entries: after } }, false],
    ['batch', { view: { tidy: { ...tidy, batch: 'batch-300' }, entries: after } }, false],
    ['owner', { ownerId: 'b9' }, false],
    ['close', { active: false }, false],
    ['unmount', null, false],
    ['late refusal after close', { active: false }, true],
  ];
  for (const [kind, replacement, reject] of scenarios) {
    await ui.render(null);
    const previous = Promise.withResolvers<View>();
    const calls: unknown[][] = [];
    const original = props({ actions: { memoryTidyUndo: (...args) => { calls.push(args); return previous.promise; } } });
    await ui.render(h(EntriesTidyNote<View>, original));
    await ui.click('SUMMARY');
    await ui.click('BUTTON');
    assert.equal(ui.one('DETAILS').open, true, kind);
    assert.deepEqual(calls, [['b2', 'own', 'batch-212']], kind);
    await ui.render(replacement && h(EntriesTidyNote<View>, props(replacement)));
    if (replacement === null || replacement.active === false) {
      assert.deepEqual(all(ui.container, 'BUTTON'), [], kind);
      await ui.render(h(EntriesTidyNote<View>, props())); // reopen identical target before the old response
    }
    await act(async () => { if (reject) previous.reject(new Error('A stale error')); else previous.resolve({ tidy: null, entries: before }); });
    assert.doesNotMatch(ui.container.textContent, /A stale error/, kind);
    assert.equal(ui.one('DETAILS').open, false, kind);
    assert.equal(ui.one('BUTTON').disabled, false, kind);
  }
});

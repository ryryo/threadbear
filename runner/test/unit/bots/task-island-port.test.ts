// Adapted UI evidence for DS Bot's bot-tasks.test.js (Apache-2.0),
// d104d9ca18d69a35460f14e15dff4d553181433a. No Runner, model or browser.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act, createElement as h, useState } from 'react';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { createRoot } from 'react-dom/client';
import {
  TaskIslandPod, TaskIslandPanel, TaskIslandLocale, TaskReaderView, taskCountsOf, taskDeckItems, TASKS_CSS,
} from '../../../src/bots/profile-panel/task-island-port/bot-tasks.mjs';
import type { ActionPorts, Approval, Bot, ReaderPage, Task } from '../../../src/bots/profile-panel/task-island-port/bot-tasks.mjs';

const task = (id: string, status: string, updatedAt: number, more: Partial<Task> = {}): Task => ({
  id, title: id, status, updatedAt, ...more,
});
const dm = task('DM only', 'running', 99);
const active = task('Inspect isolation boundary', 'running', 10, { roomId: 'room' });
const teammate = task('Waiting on group', 'waiting_work', 13, { roomId: 'room' });
const pending = task('Deploy check', 'waiting_approval', 8, { roomId: 'room' });
const finished = task('Big report', 'completed', 30, { roomId: 'room', summary: 'Preview, not full output' });
const a: Bot = { id: 'a', sessionId: 'dm-a', name: 'Chief', tasks: [dm, active, pending] };
const b: Bot = { id: 'b', sessionId: 'dm-b', name: 'Helper', tasks: [teammate, finished, task('Other room', 'running', 100, { roomId: 'other' })] };
const room = { id: 'room', members: ['a', 'absent', 'b'], sessionId: 'room-1' };
const roster = { byId: { a, b } };
const approval: Approval = {
  kind: 'tool', id: 'ask', approval: { id: 'request-1', taskId: pending.id, tool: 'read_file', reason: 'Needs access', detail: { text: 'Read task input', code: 'input.txt' } },
};
const appApproval: Approval = { kind: 'computer-app', id: 'app', bot: b, ask: { id: 'app-1', appName: 'Notes' } };

// Original host fixture L427–456: approval linked to its stable task; also
// exercise header ordering from the client source, across actual room members.
test('deck scopes DM/Group, preserves approval order, and includes only the focused settled task', () => {
  const approvals = [appApproval, approval];
  const items = taskDeckItems({ room, roster, approvals, focusTaskId: finished.id });
  assert.deepEqual(items.map(item => [item.key, item.bot?.id, item.task?.id, item.title]), [
    ['computer-app:app', 'b', undefined, 'Notes'],
    ['tool:ask', 'a', pending.id, 'Read task input'],
    [`task:${teammate.id}`, 'b', teammate.id, teammate.title],
    [`task:${active.id}`, 'a', active.id, active.title],
    [`task:${finished.id}`, 'b', finished.id, finished.title],
  ]);
  assert.deepEqual(taskDeckItems({ room, roster }).map(item => item.task?.id), [pending.id, teammate.id, active.id]);
  assert.deepEqual(taskDeckItems({ bot: a }).map(item => item.task?.id), [dm.id]);
  assert.deepEqual(taskCountsOf({ room, roster }), { active: 3, waitingApproval: 1, total: 4 });
  const closed = renderToStaticMarkup(h(TaskIslandPod, { room, roster, approvals, targetId: room.id, actions: {} }));
  assert.match(closed, /aria-expanded="false"[^>]*>.*3 background tasks · 2 needs approval/);
  assert.doesNotMatch(closed, /bt-task-panel/);
  const one = renderToStaticMarkup(h(TaskIslandPod, { bot: a, targetId: a.id, actions: {} }));
  assert.match(one, /DM only/);
  assert.equal(renderToStaticMarkup(h(TaskIslandPod, { bot: { ...a, tasks: [finished] }, targetId: a.id, actions: {} })), '');
  assert.match(TASKS_CSS, /prefers-reduced-motion:reduce/);
});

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
  const input = (text: string) => act(async () => { const el = byClass('bt-btask-input')[0]; el.value = text; dispatch(el, 'input'); });
  await render(view);
  return { container, render, unmount, button, byClass, click, input, dispatch };
}

// Original host fixture L404–456 and L527–556: stable recipient, foreground
// unchanged, owner approval and narrowly targeted stop. Assert actual UI ports.
test('open, page, approve, send and stop without replacing the conversation', async t => {
  const calls: unknown[][] = [];
  const followup = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const actions: ActionPorts = {
    answerApproval: (...args) => { calls.push(args); },
    computerAppAnswer: (...args) => { calls.push(args); },
    sendTask: (...args) => { calls.push(args); return followup.promise; },
    stopTask: (...args) => { calls.push(args); return stopped.promise; },
    openTask: (...args) => { calls.push(args); },
  };
  function Chat() {
    const [open, setOpen] = useState(false);
    return h('main', null, h('textarea', { className: 'foreground', defaultValue: 'Other chat work' }),
      h(TaskIslandPod, { room, roster, approvals: [approval, appApproval], open, targetId: room.id, actions: {
        ...actions, toggleTaskDeck: () => setOpen(!open), closeTaskDeck: () => setOpen(false),
      } }));
  }
  const ui = await mount(h(Chat));
  t.after(ui.unmount);
  const title = () => ui.byClass('bt-btask-title')[0]?.textContent;
  const foreground = ui.byClass('foreground')[0];
  foreground.value = 'Other chat work'; // Simulate the user editing the still-open input.
  await ui.click('3 background tasks · 2 needs approval');
  assert.equal(title(), 'Read task input');
  assert.equal(ui.byClass('bt-btask-reason')[0].textContent, 'Needs access');
  assert.equal(ui.byClass('bt-btask-cmd-code')[0].textContent, 'input.txt');
  await ui.click('Allow once');
  await ui.click('Reject');
  await ui.click('Next item');
  assert.equal(title(), 'Allow Helper to use Notes?');
  await ui.click('Deny');
  await ui.click('This time');
  await ui.click('Always');
  await ui.click('Next item');
  assert.equal(title(), teammate.title);
  await ui.input('別の下書き');
  await ui.click('Next item');
  assert.equal(title(), active.title);
  await ui.input(' 追加確認 ');
  const textbox = ui.byClass('bt-btask-input')[0];
  for (const opts of [{ isComposing: true }, { keyCode: 229 }, { shiftKey: true }]) {
    await act(async () => { assert.equal(ui.dispatch(textbox, 'keydown', { key: 'Enter', ...opts }).defaultPrevented, false); });
  }
  await act(async () => { assert.equal(ui.dispatch(textbox, 'keydown', { key: 'ArrowLeft' }).defaultPrevented, false); });
  assert.equal(title(), active.title);
  await act(async () => { assert.equal(ui.dispatch(textbox, 'keydown', { key: 'Enter' }).defaultPrevented, true); });
  assert.equal(textbox.value, '');
  assert.equal(ui.button('Send').disabled, true);
  assert.equal(ui.button('Send').getAttribute('aria-busy'), 'true');
  await ui.click('Send');
  await act(async () => { assert.equal(ui.dispatch(textbox, 'keydown', { key: 'ArrowLeft', altKey: true }).defaultPrevented, true); });
  assert.equal(title(), teammate.title);
  await act(async () => { followup.reject(new Error('Stale task revision')); });
  assert.equal(ui.byClass('bt-btask-err').length, 0, 'a failed send belongs to the original card');
  assert.equal(ui.byClass('bt-btask-input')[0].value, '別の下書き');
  await ui.click('Next item');
  assert.equal(ui.byClass('bt-btask-input')[0].value, '追加確認');
  assert.equal(ui.byClass('bt-btask-err')[0].textContent, 'Stale task revision');
  await ui.click('Previous item');
  await ui.click('Stop');
  assert.equal(ui.button('Stop').disabled, true);
  await ui.click('Stop');
  await act(async () => { stopped.resolve(); });
  await ui.click('View details');
  assert.equal(ui.byClass('bt-task-panel').length, 0);
  assert.equal(ui.byClass('foreground')[0], foreground);
  assert.equal(foreground.value, 'Other chat work');
  assert.deepEqual(calls, [
    ['request-1', 'allow'], ['request-1', 'reject'], ['app-1', 'deny'], ['app-1', 'once'], ['app-1', 'always'],
    ['a', active.id, '追加確認'], ['b', teammate.id], ['room-1', 'b', teammate.id],
  ]);
});

// Original host fixture L311–365, L707–833: task-only pages, follow-up and
// steps, recovered full text (not the summary), no foreground switch.
test('reader pages task-only history, keeps the full result, and rejects stale pages', async t => {
  const calls: unknown[][] = [];
  const oldPage = Promise.withResolvers<ReaderPage>();
  const olderAfterSteps = Promise.withResolvers<ReaderPage>();
  const full = 'PARAGRAPH-A '.repeat(500);
  const actions: ActionPorts = {
    readTask: (...args) => {
      calls.push(args);
      const [, id, cursor, steps] = args;
      if (id === active.id) return oldPage.promise;
      if (cursor === 'old' && !steps) return olderAfterSteps.promise;
      if (cursor === 'old-steps') return { sessionId: 'task-b', cursor: null, items: [
        { seq: 2, kind: 'task-brief', name: 'Chief', text: 'Inspect isolation boundary' },
        { seq: 3, kind: 'user', text: 'Also check mobile.' },
        { seq: 7, kind: 'bot', text: 'duplicate' },
        { seq: 7, sessionId: 'task-b-previous-part', kind: 'event', text: 'Context rolled over' },
      ] };
      return { sessionId: 'task-b', cursor: steps ? 'old-steps' : 'old', items: [
        { seq: 6, kind: 'steps', tools: [{ name: 'read_file', ok: false }] },
        { seq: 7, kind: 'bot', text: `**Full report**\n\n${full}` },
      ] };
    },
    closeTask: () => { calls.push(['close']); },
  };
  const ui = await mount(h(TaskReaderView, { bot: a, task: active, actions }));
  t.after(ui.unmount);
  assert.equal(ui.byClass('bt-tread-empty')[0].textContent, 'Loading…');
  await ui.render(h(TaskReaderView, { bot: b, task: finished, actions }));
  await act(async () => { oldPage.resolve({ items: [{ kind: 'bot', text: 'Prior unrelated foreground chat' }] }); });
  assert.equal(ui.byClass('bt-tread-title')[0].textContent, finished.title);
  assert.equal(ui.byClass('bt-tread-bot')[0].textContent, `Full report\n${full.trimEnd()}`);
  assert.equal(ui.byClass('bt-tread-steps').length, 0);
  await ui.click('Load earlier');
  await ui.click('Show steps');
  await act(async () => { olderAfterSteps.resolve({ items: [{ kind: 'user', text: 'Stale earlier result' }] }); });
  assert.equal(ui.button('Load earlier').disabled, false);
  await ui.click('Load earlier');
  assert.equal(ui.byClass('bt-tread-brief-text')[0].textContent, 'Inspect isolation boundary');
  assert.equal(ui.byClass('bt-tread-user')[0].textContent, 'Also check mobile.');
  assert.equal(ui.byClass('bt-tread-bot').length, 1);
  assert.equal(ui.byClass('bt-tread-event')[0].textContent, 'Context rolled over');
  assert.equal(ui.byClass('bt-tread-step')[0].getAttribute('data-ok'), 'false');
  assert.equal(ui.byClass('bt-tread-step-name')[0].textContent, 'read_file');
  assert.doesNotMatch(ui.container.textContent, /Prior unrelated foreground chat|Stale earlier result|Preview, not full output|duplicate/);
  await ui.click('Back to details');
  assert.deepEqual(calls, [
    ['a', active.id, undefined, false], ['b', finished.id, undefined, false], ['b', finished.id, 'old', false],
    ['b', finished.id, undefined, true], ['b', finished.id, 'old-steps', true], ['close'],
  ]);
});

test('Japanese follow-up honors Enter preference and does not carry a late result to the next chat', async t => {
  const send = Promise.withResolvers<void>();
  const calls: unknown[][] = [];
  const actions: ActionPorts = { sendTask: (...args) => { calls.push(args); return send.promise; } };
  const view = (bot: Bot) => h(TaskIslandLocale, { locale: 'ja' }, h(TaskIslandPanel, {
    bot, targetId: bot.id, roster: { prefs: { enterToSend: false } }, actions,
  }));
  const ui = await mount(view(a));
  t.after(ui.unmount);
  await ui.input('漢字のみ\n次の行');
  const input = ui.byClass('bt-btask-input')[0];
  await act(async () => { assert.equal(ui.dispatch(input, 'keydown', { key: 'Enter' }).defaultPrevented, false); });
  assert.equal(input.value, '漢字のみ\n次の行');
  assert.deepEqual(calls, []);
  await ui.click('送信');
  await ui.render(view({ ...b, tasks: [task(dm.id, 'running', 12)] }));
  await ui.input('別会話の未送信');
  await act(async () => { send.resolve(); });
  assert.equal(ui.byClass('bt-btask-input')[0].value, '別会話の未送信');
  assert.equal(ui.byClass('bt-btask-ok').length, 0);
  assert.deepEqual(calls, [['a', dm.id, '漢字のみ\n次の行']]);
});

test('settlement reload beats an older in-flight read without reopening the task', async t => {
  const before = Promise.withResolvers<ReaderPage>();
  const calls: unknown[][] = [];
  const actions: ActionPorts = { readTask: (...args) => {
    calls.push(args);
    if (calls.length === 1) return before.promise;
    return { items: [{ seq: 8, kind: 'bot', text: 'Final verified answer.' }] };
  } };
  const ui = await mount(h(TaskReaderView, { bot: a, task: dm, actions }));
  t.after(ui.unmount);
  await ui.render(h(TaskReaderView, { bot: a, task: { ...dm, status: 'completed' }, actions }));
  assert.equal(ui.byClass('bt-btask-status')[0].textContent, 'Done');
  assert.equal(ui.byClass('bt-tread-bot')[0].textContent, 'Final verified answer.');
  await act(async () => { before.resolve({ items: [{ seq: 4, kind: 'bot', text: 'Earlier interim reply.' }] }); });
  assert.equal(ui.byClass('bt-tread-bot')[0].textContent, 'Final verified answer.');
  assert.doesNotMatch(ui.container.textContent, /Earlier interim reply/);
  assert.deepEqual(calls, [['a', dm.id, undefined, false], ['a', dm.id, undefined, false]]);
});

test('a settled card can be explicitly focused without relaunching the task', () => {
  const html = renderToStaticMarkup(h(TaskIslandPanel, { room, roster, focusTaskId: finished.id, targetId: room.id, actions: {} }));
  assert.match(html, /4\/4.*Big report.*Preview, not full output.*View details/);
  assert.doesNotMatch(html, /bt-btask-input|>Stop</);
});

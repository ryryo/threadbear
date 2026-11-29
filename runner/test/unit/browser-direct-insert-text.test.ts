import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const SOURCE = readFileSync(
  new URL('../../../desktop/gpui/src/browser_direct/control.js', import.meta.url),
  'utf8',
);
const START = SOURCE.indexOf('function setFieldValue');
const END = SOURCE.indexOf('const observe =');
assert.ok(START > 0 && END > START, 'control.js keeps the insert-text functions together');

class FakeInputEvent {
  [key: string]: unknown;
  isTrusted = false;
  defaultPrevented = false;
  constructor(type: string, init: Record<string, unknown> = {}) {
    Object.assign(this, { type, ...init });
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
}

type FakeRoot = { activeElement: FakeElement | null };
const DOCUMENT = { execCommand: () => true };
type FakeElement = {
  localName: string;
  readOnly: boolean;
  isContentEditable: boolean;
  isConnected: boolean;
  ownerDocument: unknown;
  value: string;
  maxLength: number;
  selectionStart: number;
  selectionEnd: number;
  focus?: () => void;
  dispatchEvent(event: FakeInputEvent): boolean;
  getRootNode(): FakeRoot;
  contains(node: unknown): boolean;
  setSelectionRange(start: number, end: number): void;
};

function load() {
  const document = DOCUMENT;
  const window = { getSelection: () => null };
  const field = (el: FakeElement) => el.localName === 'input' || el.localName === 'textarea';
  const actionable = () => true;
  const ownsFocus = (el: FakeElement) => {
    const active = el.getRootNode().activeElement;
    return active === el || Boolean(active && el.contains(active));
  };
  const HTMLInputElement = {
    prototype: Object.defineProperty({}, 'value', {
      configurable: true,
      get(this: { _value?: string }) {
        return this._value;
      },
      set(this: { _value?: string }, value: string) {
        this._value = value;
      },
    }),
  };
  const factory = new Function(
    'field', 'actionable', 'ownsFocus', 'document', 'window', 'InputEvent',
    'HTMLInputElement', 'HTMLTextAreaElement',
    `${SOURCE.slice(START, END)}\nreturn { insertText, setFieldValue, truncated };`,
  ) as (...args: unknown[]) => {
    insertText(el: FakeElement, value: string): string | null;
  };
  return factory(
    field, actionable, ownsFocus, document, window, FakeInputEvent,
    HTMLInputElement, HTMLInputElement,
  );
}

function input(root: FakeRoot, value = ''): FakeElement {
  const el: FakeElement = {
    localName: 'input',
    readOnly: false,
    isContentEditable: false,
    isConnected: true,
    ownerDocument: DOCUMENT,
    value,
    maxLength: -1,
    selectionStart: value.length,
    selectionEnd: value.length,
    dispatchEvent: () => true,
    getRootNode: () => root,
    contains: node => node === el,
    setSelectionRange: (start, end) => {
      el.selectionStart = start;
      el.selectionEnd = end;
    },
    focus: () => {
      throw new Error('insertText must not call focus()');
    },
  };
  el.ownerDocument = DOCUMENT;
  Object.defineProperty(el, 'value', {
    configurable: true,
    get: () => (el as unknown as { _value?: string })._value ?? '',
    set: value => {
      (el as unknown as { _value?: string })._value = value;
    },
  });
  (el as unknown as { _value?: string })._value = value;
  root.activeElement = el;
  return el;
}

test('exact-node insert keeps focus and writes only its ref with synthetic events', () => {
  const root: FakeRoot = { activeElement: null };
  const el = input(root);
  const events: FakeInputEvent[] = [];
  el.dispatchEvent = event => {
    events.push(event);
    return true;
  };
  const error = load().insertText(el, 'aé');
  assert.equal(error, null);
  assert.equal(el.value, 'aé');
  assert.deepEqual(events.map(event => event.type), ['beforeinput', 'input']);
  assert.equal(events[0].inputType, 'insertText');
  assert.equal(events[0].isTrusted, false);
  assert.equal(events[1].isTrusted, false);
  assert.equal(root.activeElement, el);
});

test('a focus change before the write refuses and leaves both fields untouched', () => {
  const root: FakeRoot = { activeElement: null };
  const el = input(root);
  const other = input(root);
  root.activeElement = other;
  const events: FakeInputEvent[] = [];
  el.dispatchEvent = event => {
    events.push(event);
    return true;
  };
  const error = load().insertText(el, 'leak');
  assert.match(error ?? '', /lost focus/);
  assert.equal(el.value, '');
  assert.equal(other.value, '');
  assert.deepEqual(events, []);
});

test('a beforeinput handler that moves focus stops the write before mutation', () => {
  const root: FakeRoot = { activeElement: null };
  const el = input(root);
  const other = input(root);
  root.activeElement = el;
  const events: FakeInputEvent[] = [];
  el.dispatchEvent = event => {
    events.push(event);
    if (event.type === 'beforeinput') root.activeElement = other;
    return true;
  };
  const error = load().insertText(el, 'raced');
  assert.match(error ?? '', /changed while preparing/);
  assert.equal(el.value, '');
  assert.equal(other.value, '');
  assert.deepEqual(events.map(event => event.type), ['beforeinput']);
});

test('a canceled beforeinput refuses without writing', () => {
  const root: FakeRoot = { activeElement: null };
  const el = input(root);
  const events: FakeInputEvent[] = [];
  el.dispatchEvent = event => {
    events.push(event);
    if (event.type === 'beforeinput') {
      event.preventDefault();
      return false;
    }
    return true;
  };
  const error = load().insertText(el, 'canceled');
  assert.match(error ?? '', /canceled/);
  assert.equal(el.value, '');
  assert.deepEqual(events.map(event => event.type), ['beforeinput']);
});

test('maxLength truncates at a code point boundary and reports honest data', () => {
  const root: FakeRoot = { activeElement: null };
  const el = input(root);
  el.maxLength = 2;
  const events: FakeInputEvent[] = [];
  el.dispatchEvent = event => {
    events.push(event);
    return true;
  };
  assert.equal(load().insertText(el, 'a😀b'), null);
  assert.equal(el.value, 'a');
  assert.equal(events[1].data, 'a');
});

test('a single-line input refuses line breaks before the write', () => {
  const root: FakeRoot = { activeElement: null };
  const el = input(root);
  const events: FakeInputEvent[] = [];
  el.dispatchEvent = event => {
    events.push(event);
    return true;
  };
  const error = load().insertText(el, 'one\ntwo');
  assert.match(error ?? '', /Line breaks/);
  assert.equal(el.value, '');
  assert.deepEqual(events, []);
});

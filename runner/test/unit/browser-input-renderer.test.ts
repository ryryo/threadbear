// Tests the isolated-world input helper in desktop/gpui/src/browser_direct/input.js
// against made-up DOM nodes. Nothing here starts a browser, sends OS input,
// reads a real page or touches the clipboard.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import vm from 'node:vm';

const source = readFileSync(
  new URL('../../../desktop/gpui/src/browser_direct/input.js', import.meta.url),
  'utf8',
);

class FakeEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly composed: boolean;
  readonly isTrusted = false;

  constructor(type: string, init: { bubbles?: boolean; composed?: boolean } = {}) {
    this.type = type;
    this.bubbles = init.bubbles === true;
    this.composed = init.composed === true;
  }
}

type OptionEntry = {
  value: string;
  label?: string;
  disabled?: boolean;
  parent?: { localName: string; disabled?: boolean };
};
type TestOption = Omit<OptionEntry, 'parent'> & {
  parentElement: OptionEntry['parent'] | null;
  selected: boolean;
};
type Result = { status: string; reason?: string };

// HTMLElement.prototype.click is what the helper calls, so this base method
// carries the native activation behavior rather than a subclass override.
class FakeHTMLElement {
  readonly localName: string;
  isConnected = true;
  actionable = true;
  private = false;
  hit = true;
  readOnly = false;
  events: FakeEvent[] = [];
  clicks = 0;
  scrollIntoViewCalls: object[] = [];
  scrollByCalls: [number, number][] = [];
  options: TestOption[] = [];
  multiple = false;
  checked = false;
  indeterminate = false;
  value = '';
  type = '';
  group: FakeHTMLElement[] | null = null;
  onDispatch?: (event: FakeEvent) => void;
  throwAfterClick?: boolean;
  preventActivation?: boolean;
  overrideChecked?: boolean;

  constructor(localName: string) {
    this.localName = localName;
  }

  dispatchEvent(event: FakeEvent) {
    this.events.push(event);
    if (typeof this.onDispatch === 'function') this.onDispatch(event);
    return true;
  }

  click() {
    this.clicks++;
    this.dispatchEvent(new FakeEvent('click', { bubbles: true, composed: true }));
    if (this.throwAfterClick) throw new Error('page click handler threw');
    if (this.localName !== 'input' || this.preventActivation) return;
    if (this.type === 'checkbox') {
      this.checked = !this.checked;
      if (this.overrideChecked !== undefined) this.checked = this.overrideChecked;
      this.indeterminate = false;
      this.dispatchEvent(new FakeEvent('input', { bubbles: true, composed: true }));
      this.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    } else if (this.type === 'radio' && !this.checked) {
      for (const peer of this.group ?? [this]) peer.checked = false;
      this.checked = true;
      if (this.overrideChecked !== undefined) this.checked = this.overrideChecked;
      this.dispatchEvent(new FakeEvent('input', { bubbles: true, composed: true }));
      this.dispatchEvent(new FakeEvent('change', { bubbles: true }));
    }
  }

  scrollIntoView?: (options: object) => void = options => {
    this.scrollIntoViewCalls.push(options);
  };

  scrollBy?: (x: number, y: number) => void = (x, y) => {
    this.scrollByCalls.push([x, y]);
  };
}

function makeInput(type: string, { checked = false, value = '', readOnly = false, group = null }:
  { checked?: boolean; value?: string; readOnly?: boolean; group?: FakeHTMLElement[] | null } = {}) {
  const el = new FakeHTMLElement('input');
  el.type = type;
  el.checked = checked;
  el.value = value;
  el.readOnly = readOnly;
  el.group = group;
  return el;
}

function makeSelect(entries: OptionEntry[], { multiple = false, selected = [] }:
  { multiple?: boolean; selected?: string[] } = {}) {
  const el = new FakeHTMLElement('select');
  el.multiple = multiple;
  el.options = entries.map(entry => ({
    value: entry.value,
    disabled: entry.disabled === true,
    parentElement: entry.parent ?? null,
    selected: selected.includes(entry.value),
  }));
  return el;
}

const selectedValues = (el: FakeHTMLElement) => el.options.filter(option => option.selected).map(option => option.value);
const eventTypes = (el: FakeHTMLElement) => el.events.map(event => event.type);

function load() {
  const calls = {
    fill: [] as [FakeHTMLElement, string][], actionable: [] as FakeHTMLElement[],
    hit: [] as FakeHTMLElement[], private: [] as FakeHTMLElement[],
  };
  const context = vm.createContext({ Event: FakeEvent, HTMLElement: FakeHTMLElement });
  new vm.Script(source, { filename: 'input.js' }).runInContext(context);
  const direct = context.makeDirectInput({
    actionable: (el: FakeHTMLElement) => {
      calls.actionable.push(el);
      return el.actionable !== false;
    },
    privateField: (el: FakeHTMLElement) => {
      calls.private.push(el);
      return el.private === true;
    },
    field: (el: FakeHTMLElement) =>
      el.localName === 'textarea' ||
      (el.localName === 'input' && ['text', 'search', 'email', 'tel', 'url', 'number'].includes(el.type)),
    fill: (el: FakeHTMLElement, value: string) => {
      calls.fill.push([el, value]);
      if (!(el.localName === 'textarea' || el.localName === 'input')) {
        return 'This field cannot be filled.';
      }
      if (el.actionable === false || el.private === true || el.readOnly) {
        return 'This field cannot be filled.';
      }
      el.value = value;
      el.dispatchEvent(new FakeEvent('input', { bubbles: true, composed: true }));
      el.dispatchEvent(new FakeEvent('change', { bubbles: true }));
      return null;
    },
    hit: (el: FakeHTMLElement) => {
      calls.hit.push(el);
      return el.hit !== false;
    },
  });
  // The real helper runs in the page's realm and returns ordinary objects. A
  // host copy keeps deepEqual about content instead of vm object prototypes.
  const run = (request: unknown, el: unknown): Result | null => {
    const result: Result | null = direct(request, el);
    return result && typeof result === 'object' ? { ...result } : result;
  };
  return { run, calls, context };
}

test('exposes the exact helper contract and keeps source attribution', () => {
  const { run, context } = load();
  assert.equal(typeof context.makeDirectInput, 'function');
  assert.equal(typeof run, 'function');
  assert.match(source, /1d0435cbba5ac4665fe71b2db2e3486fb2920005/);
  assert.match(source, /46c0db9b2753a4b3501c039be16ff0bac8d86000/);
  assert.match(source, /MIT/);
  assert.equal(context.threadbearDirect, undefined);
  assert.equal(run({ action: 'click' }, makeInput('checkbox')), null);
  assert.equal(run({ action: 'fill' }, makeInput('text')), null);
  assert.equal(run({ action: 'scroll', pixels: 10 }, new FakeHTMLElement('div')), null);
  assert.equal(run({ action: 'type' }, makeInput('text')), null);
  assert.equal(run({ action: 'unknown' }, {}), null);
  assert.equal(run(null, {}), null);
});

test('selects a native option by explicit value and dispatches input then change', () => {
  const { run } = load();
  const el = makeSelect([{ value: 'red' }, { value: 'green' }, { value: 'blue' }], {
    selected: ['red'],
  });
  const result = run({ action: 'select', values: ['blue'] }, el);
  assert.deepEqual(result, { status: 'done' });
  assert.deepEqual(selectedValues(el), ['blue']);
  assert.deepEqual(eventTypes(el), ['input', 'change']);
  assert.equal(el.events[0].bubbles, true);
  assert.equal(el.events[0].composed, true);
  assert.equal(el.events[1].bubbles, true);
  assert.ok(el.events.every(event => event.isTrusted === false));
});

test('select matches option value, never visible label text', () => {
  const { run } = load();
  const el = makeSelect([{ value: 'b', label: 'Bravo' }], { selected: ['b'] });
  const result = run({ action: 'select', values: ['Bravo'] }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /missing/);
  assert.deepEqual(selectedValues(el), ['b']);
  assert.deepEqual(el.events, []);
});

test('select keeps the whole old selection for every invalid request', () => {
  const { run } = load();

  let el = makeSelect([{ value: 'a' }, { value: 'b' }], { selected: ['a'] });
  let result = run({ action: 'select', values: ['missing'] }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /missing/);
  assert.deepEqual(selectedValues(el), ['a']);
  assert.deepEqual(el.events, []);

  el = makeSelect([{ value: 'a' }, { value: 'b', disabled: true }], { selected: ['a'] });
  result = run({ action: 'select', values: ['b'] }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /disabled/);
  assert.deepEqual(selectedValues(el), ['a']);
  assert.deepEqual(el.events, []);

  const disabledGroup = { localName: 'optgroup', disabled: true };
  el = makeSelect([{ value: 'a' }, { value: 'b', parent: disabledGroup }], { selected: ['a'] });
  result = run({ action: 'select', values: ['b'] }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /disabled/);
  assert.deepEqual(selectedValues(el), ['a']);

  el = makeSelect([{ value: 'dup' }, { value: 'dup' }, { value: 'keep' }], {
    selected: ['keep'],
  });
  result = run({ action: 'select', values: ['dup'] }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /ambiguous/);
  assert.deepEqual(selectedValues(el), ['keep']);
  assert.deepEqual(el.events, []);

  el = makeSelect([{ value: 'a' }, { value: 'b' }], { selected: ['a'] });
  result = run({ action: 'select', values: ['a', 'b'] }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /exactly one/);
  assert.deepEqual(selectedValues(el), ['a']);
  assert.deepEqual(el.events, []);

  el = makeSelect([{ value: 'a' }, { value: 'b' }], { multiple: true, selected: ['a'] });
  result = run({ action: 'select', values: ['b', 'b'] }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /ambiguous/);
  assert.deepEqual(selectedValues(el), ['a']);

  result = run({ action: 'select', values: ['a', 'missing'] }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /missing/);
  assert.deepEqual(selectedValues(el), ['a']);
});

test('select replaces a multiple selection and can clear it with an empty list', () => {
  const { run } = load();
  const el = makeSelect([{ value: 'a' }, { value: 'b' }, { value: 'c' }], {
    multiple: true,
    selected: ['a'],
  });
  assert.deepEqual(run({ action: 'select', values: ['b', 'c'] }, el), { status: 'done' });
  assert.deepEqual(selectedValues(el), ['b', 'c']);
  assert.deepEqual(eventTypes(el), ['input', 'change']);

  el.events = [];
  assert.deepEqual(run({ action: 'select', values: [] }, el), { status: 'done' });
  assert.deepEqual(selectedValues(el), []);
  assert.deepEqual(eventTypes(el), ['input', 'change']);

  const single = makeSelect([{ value: 'a' }, { value: 'b' }], { selected: ['a'] });
  const result = run({ action: 'select', values: [] }, single);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /exactly one/);
  assert.deepEqual(selectedValues(single), ['a']);
});

test('select rejects non-native controls and protected or unavailable elements', () => {
  const { run } = load();
  assert.match(run({ action: 'select', values: ['a'] }, makeInput('text'))?.reason ?? '', /not a <select>/);
  assert.match(run({ action: 'select', values: ['a'] }, new FakeHTMLElement('div'))?.reason ?? '', /not a <select>/);

  let el = makeSelect([{ value: 'a' }]);
  el.private = true;
  assert.match(run({ action: 'select', values: ['a'] }, el)?.reason ?? '', /protected/);
  assert.deepEqual(selectedValues(el), []);

  el = makeSelect([{ value: 'a' }]);
  el.actionable = false;
  assert.match(run({ action: 'select', values: ['a'] }, el)?.reason ?? '', /unavailable/);
});

test('select rolls back if the page does not accept the new selection', () => {
  const { run } = load();
  const el = makeSelect([{ value: 'a' }, { value: 'b' }], { selected: ['a'] });
  Object.defineProperty(el.options[1], 'selected', {
    get: () => false,
    set: () => {},
  });
  const result = run({ action: 'select', values: ['b'] }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /rejected/);
  assert.deepEqual(selectedValues(el), ['a']);
  assert.deepEqual(el.events, []);
});

test('select reports outcome_unknown when listeners override the observable selection', () => {
  const { run } = load();
  const el = makeSelect([{ value: 'a' }, { value: 'b' }, { value: 'c' }], {
    multiple: true,
    selected: ['a'],
  });
  el.onDispatch = event => {
    if (event.type === 'change') el.options[0].selected = true;
  };
  const result = run({ action: 'select', values: ['b', 'c'] }, el);
  assert.equal(result?.status, 'outcome_unknown');
  assert.match(result?.reason ?? '', /listeners ran/);
  assert.match(result?.reason ?? '', /observable selection did not confirm/);
  assert.deepEqual(selectedValues(el), ['a', 'b', 'c']);
  assert.deepEqual(eventTypes(el), ['input', 'change']);
});

test('select reports outcome_unknown when dispatching throws after the selection changed', () => {
  const { run } = load();
  const el = makeSelect([{ value: 'a' }, { value: 'b' }], { selected: ['a'] });
  el.dispatchEvent = () => {
    throw new Error('page override');
  };
  const result = run({ action: 'select', values: ['b'] }, el);
  assert.equal(result?.status, 'outcome_unknown');
  assert.match(result?.reason ?? '', /selection was applied/);
  assert.match(result?.reason ?? '', /dispatching threw/);
  assert.deepEqual(selectedValues(el), ['b']);
});

test('set_checked clicks a checkbox through native activation', () => {
  const { run } = load();
  const el = makeInput('checkbox');
  assert.deepEqual(run({ action: 'set_checked', checked: true }, el), { status: 'done' });
  assert.equal(el.checked, true);
  assert.equal(el.clicks, 1);
  assert.deepEqual(eventTypes(el), ['click', 'input', 'change']);
  assert.ok(el.events.every(event => event.isTrusted === false));

  el.events = [];
  assert.deepEqual(run({ action: 'set_checked', checked: false }, el), { status: 'done' });
  assert.equal(el.checked, false);
  assert.equal(el.clicks, 2);
  assert.deepEqual(eventTypes(el), ['click', 'input', 'change']);
});

test('set_checked preserves flags when the state already matches', () => {
  const { run } = load();
  const el = makeInput('checkbox', { checked: true });
  el.indeterminate = true;
  assert.deepEqual(run({ action: 'set_checked', checked: true }, el), { status: 'done' });
  assert.equal(el.clicks, 0);
  assert.equal(el.indeterminate, true);
  assert.deepEqual(el.events, []);
});

test('set_checked refuses covered, unavailable, protected and non-native controls', () => {
  const { run } = load();

  let el = makeInput('checkbox');
  el.hit = false;
  let result = run({ action: 'set_checked', checked: true }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /viewport|covered/);
  assert.equal(el.checked, false);
  assert.equal(el.clicks, 0);

  el = makeInput('checkbox');
  el.actionable = false;
  result = run({ action: 'set_checked', checked: true }, el);
  assert.match(result?.reason ?? '', /unavailable/);
  assert.equal(el.clicks, 0);

  el = makeInput('checkbox');
  el.private = true;
  result = run({ action: 'set_checked', checked: true }, el);
  assert.match(result?.reason ?? '', /protected/);
  assert.equal(el.clicks, 0);

  el = makeInput('text');
  result = run({ action: 'set_checked', checked: true }, el);
  assert.match(result?.reason ?? '', /checkbox or radio/);
  assert.equal(el.clicks, 0);

  el = makeInput('checkbox');
  result = run({ action: 'set_checked', checked: 'yes' }, el);
  assert.match(result?.reason ?? '', /boolean/);
  assert.equal(el.clicks, 0);
});

test('set_checked reports outcome_unknown when preventDefault blocked activation', () => {
  const { run } = load();
  const el = makeInput('checkbox');
  el.preventActivation = true;
  const result = run({ action: 'set_checked', checked: true }, el);
  assert.equal(result?.status, 'outcome_unknown');
  assert.match(result?.reason ?? '', /click was invoked/);
  assert.match(result?.reason ?? '', /checked result did not confirm/);
  assert.equal(el.checked, false);
  assert.equal(el.clicks, 1);
  assert.deepEqual(eventTypes(el), ['click']);

  const radio = makeInput('radio');
  radio.preventActivation = true;
  const radioResult = run({ action: 'set_checked', checked: true }, radio);
  assert.equal(radioResult?.status, 'outcome_unknown');
  assert.match(radioResult?.reason ?? '', /click was invoked/);
  assert.equal(radio.checked, false);
});

test('set_checked reports outcome_unknown when page listeners override the result', () => {
  const { run } = load();
  const el = makeInput('checkbox');
  el.overrideChecked = false;
  const result = run({ action: 'set_checked', checked: true }, el);
  assert.equal(result?.status, 'outcome_unknown');
  assert.match(result?.reason ?? '', /click was invoked/);
  assert.match(result?.reason ?? '', /checked result did not confirm/);
  assert.equal(el.checked, false);
  assert.equal(el.clicks, 1);
  assert.deepEqual(eventTypes(el), ['click', 'input', 'change']);
});

test('set_checked reports outcome_unknown when activation throws after click dispatch', () => {
  const { run } = load();
  const el = makeInput('checkbox');
  el.throwAfterClick = true;
  const result = run({ action: 'set_checked', checked: true }, el);
  assert.equal(result?.status, 'outcome_unknown');
  assert.match(result?.reason ?? '', /click was invoked/);
  assert.match(result?.reason ?? '', /activation threw/);
  assert.match(result?.reason ?? '', /checked result did not confirm/);
  assert.equal(el.checked, false);
  assert.equal(el.clicks, 1);
  assert.deepEqual(eventTypes(el), ['click']);
});

test('set_checked uses a radio group and refuses a direct uncheck', () => {
  const { run } = load();
  const first = makeInput('radio', { checked: true });
  const second = makeInput('radio');
  first.group = [first, second];
  second.group = [first, second];

  assert.deepEqual(run({ action: 'set_checked', checked: true }, second), { status: 'done' });
  assert.equal(first.checked, false);
  assert.equal(second.checked, true);
  assert.equal(second.clicks, 1);
  assert.deepEqual(eventTypes(second), ['click', 'input', 'change']);

  const result = run({ action: 'set_checked', checked: false }, second);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /radio/);
  assert.equal(second.checked, true);
  assert.equal(second.clicks, 1);

  second.events = [];
  assert.deepEqual(run({ action: 'set_checked', checked: true }, second), { status: 'done' });
  assert.equal(second.clicks, 1);
  assert.deepEqual(second.events, []);

  const unchecked = makeInput('radio');
  assert.deepEqual(run({ action: 'set_checked', checked: false }, unchecked), { status: 'done' });
  assert.equal(unchecked.clicks, 0);
});

test('clear delegates to the existing fill with an empty value', () => {
  const { run, calls } = load();
  const el = makeInput('text', { value: 'old' });
  assert.deepEqual(run({ action: 'clear' }, el), { status: 'done' });
  assert.equal(el.value, '');
  assert.equal(calls.fill.length, 1);
  assert.equal(calls.fill[0][0], el);
  assert.equal(calls.fill[0][1], '');
  assert.deepEqual(eventTypes(el), ['input', 'change']);

  const area = new FakeHTMLElement('textarea');
  area.value = 'old';
  assert.deepEqual(run({ action: 'clear' }, area), { status: 'done' });
  assert.equal(area.value, '');
  assert.equal(calls.fill.length, 2);
});

test('clear does not touch read-only, protected or non-text controls', () => {
  const { run, calls } = load();

  let el = makeInput('text', { value: 'old', readOnly: true });
  let result = run({ action: 'clear' }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /cannot be filled/);
  assert.equal(el.value, 'old');

  el = makeInput('text', { value: 'secret' });
  el.private = true;
  result = run({ action: 'clear' }, el);
  assert.match(result?.reason ?? '', /protected/);
  assert.equal(el.value, 'secret');
  assert.equal(calls.fill.length, 1);

  el = makeInput('checkbox');
  result = run({ action: 'clear' }, el);
  assert.equal(result?.status, 'not_executed');
  assert.match(result?.reason ?? '', /field/);
  assert.equal(calls.fill.length, 1);

  el = makeInput('text', { value: 'old' });
  el.actionable = false;
  result = run({ action: 'clear' }, el);
  assert.match(result?.reason ?? '', /unavailable/);
  assert.equal(el.value, 'old');
  assert.equal(calls.fill.length, 1);
});

test('scroll_into_view uses bounded nearest scrolling', () => {
  const { run } = load();
  const el = new FakeHTMLElement('div');
  assert.deepEqual(run({ action: 'scroll_into_view' }, el), { status: 'done' });
  assert.deepEqual({ ...el.scrollIntoViewCalls[0] }, {
    block: 'nearest',
    inline: 'nearest',
    behavior: 'instant',
  });

  el.actionable = false;
  const result = run({ action: 'scroll_into_view' }, el);
  assert.match(result?.reason ?? '', /unavailable/);
  assert.equal(el.scrollIntoViewCalls.length, 1);

  const fixed = new FakeHTMLElement('div');
  fixed.scrollIntoView = undefined;
  assert.match(run({ action: 'scroll_into_view' }, fixed)?.reason ?? '', /cannot be scrolled/);
});

test('scroll_container scrolls only the resolved element within integer bounds', () => {
  const { run } = load();
  const el = new FakeHTMLElement('div');
  assert.deepEqual(run({ action: 'scroll_container', x: 120, y: -80 }, el), { status: 'done' });
  assert.deepEqual(el.scrollByCalls, [[120, -80]]);
  assert.deepEqual(run({ action: 'scroll_container', x: 3000, y: -3000 }, el), { status: 'done' });
  assert.deepEqual(el.scrollByCalls.at(-1), [3000, -3000]);
  assert.deepEqual(run({ action: 'scroll_container', x: 0, y: 0 }, el), { status: 'done' });
  assert.deepEqual(el.scrollByCalls.at(-1), [0, 0]);

  const calls = el.scrollByCalls.length;
  for (const request of [
    { x: 3001, y: 0 },
    { x: 0, y: -3001 },
    { x: 1.5, y: 0 },
    { x: '1', y: 0 },
    { x: 0, y: undefined },
  ]) {
    const result = run({ action: 'scroll_container', ...request }, el);
    assert.equal(result?.status, 'not_executed');
    assert.match(result?.reason ?? '', /integers|within/);
  }
  assert.equal(el.scrollByCalls.length, calls);

  el.actionable = false;
  assert.match(run({ action: 'scroll_container', x: 10, y: 10 }, el)?.reason ?? '', /unavailable/);
  assert.equal(el.scrollByCalls.length, calls);

  const fixed = new FakeHTMLElement('div');
  fixed.scrollBy = undefined;
  assert.match(run({ action: 'scroll_container', x: 10, y: 10 }, fixed)?.reason ?? '', /cannot be scrolled/);

  const throwing = new FakeHTMLElement('div');
  throwing.scrollBy = () => {
    throw new Error('no');
  };
  assert.match(run({ action: 'scroll_container', x: 10, y: 10 }, throwing)?.reason ?? '', /could not scroll/);
});

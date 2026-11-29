import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const SOURCE = readFileSync(
  new URL('../../../desktop/gpui/src/browser_direct/observe.js', import.meta.url),
  'utf8',
);

interface Observation {
  describe(node: unknown, secrets?: readonly string[]): {
    role: string;
    enabled: boolean;
    checked?: boolean;
    selected?: boolean;
    expanded?: boolean;
  };
  matchesWait(request: unknown, snapshot: unknown): boolean;
  label(node: unknown, secrets?: readonly string[]): string;
  snapshotNodePolicy(node: unknown, options?: { computedStyle?: (node: FakeNode) => { display?: string } }): 'accept' | 'skip' | 'reject';
}

interface Dependencies {
  visible(node: unknown): boolean;
  actionable(node: unknown): boolean;
  privateField(node: unknown): boolean;
  redact(value: string, secrets: readonly string[], limit: number): string;
  field(node: unknown): boolean;
}

interface FakeNode {
  nodeType: number;
  localName: string;
  visible: boolean;
  private: boolean;
  disabled: boolean;
  actionable: boolean;
  checked?: boolean;
  selected?: boolean;
  open?: boolean;
  textContent: string;
  placeholder: string;
  labels: Array<{ textContent: string }>;
  parent?: FakeNode;
  shadowRoot?: unknown;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  matches(selector: string): boolean;
  closest(selector: string): FakeNode | null;
}

function loadFactory(): (dependencies?: Partial<Dependencies>) => Observation {
  const factory = new Function(`${SOURCE}\nreturn makeDirectObservation;`)() as unknown;
  assert.equal(typeof factory, 'function');
  return factory as (dependencies?: Partial<Dependencies>) => Observation;
}

const makeDirectObservation = loadFactory();

function fakeNode(
  localName: string,
  attributes: Record<string, string> = {},
  overrides: Partial<FakeNode> = {},
): FakeNode {
  const attributesByName = new Map(
    Object.entries(attributes).map(([name, value]) => [name.toLowerCase(), value]),
  );
  const node: FakeNode = {
    nodeType: 1,
    localName,
    visible: true,
    private: false,
    disabled: false,
    actionable: true,
    textContent: '',
    placeholder: '',
    labels: [],
    getAttribute(name) {
      return attributesByName.get(name.toLowerCase()) ?? null;
    },
    hasAttribute(name) {
      return attributesByName.has(name.toLowerCase());
    },
    matches(selector) {
      return selector.split(',').map((part) => part.trim()).filter(Boolean).some((part) => {
        if (part === ':disabled') return node.disabled;
        if (part === '[aria-disabled="true"]') {
          return (node.getAttribute('aria-disabled') ?? '').toLowerCase() === 'true';
        }
        if (part === '[contenteditable]') return node.hasAttribute('contenteditable');
        if (part === '[inert]') return node.hasAttribute('inert');
        if (part === '[aria-hidden="true"]') {
          return (node.getAttribute('aria-hidden') ?? '').toLowerCase() === 'true';
        }
        if (part === '[href]') return node.hasAttribute('href');
        if (/^[a-z][a-z0-9-]*$/i.test(part)) return node.localName === part.toLowerCase();
        return false;
      });
    },
    closest(selector) {
      let current: FakeNode | undefined = node;
      while (current) {
        if (current.matches(selector)) return current;
        current = current.parent;
      }
      return null;
    },
    ...overrides,
  };
  return node;
}

function dependencies(overrides: Partial<Dependencies> = {}): Dependencies {
  return {
    visible: (node) => (node as FakeNode).visible !== false,
    actionable: (node) => {
      const element = node as FakeNode;
      return element.visible !== false && !element.private && element.actionable && !element.disabled;
    },
    privateField: (node) => (node as FakeNode).private === true,
    redact: (value) => value,
    field: (node) => {
      const name = (node as FakeNode).localName;
      return name === 'input' || name === 'textarea';
    },
    ...overrides,
  };
}

function observation(overrides: Partial<Dependencies> = {}): Observation {
  return makeDirectObservation(dependencies(overrides));
}

test('describe maps native and authored structure without inventing a frame capability', () => {
  const observe = observation();
  const cases: Array<[FakeNode, string]> = [
    [fakeNode('button'), 'button'],
    [fakeNode('a', { href: 'https://example.com/' }), 'link'],
    [fakeNode('a'), 'generic'],
    [fakeNode('input', { type: 'text' }), 'textbox'],
    [fakeNode('input', { type: 'search' }), 'searchbox'],
    [fakeNode('input', { type: 'checkbox' }), 'checkbox'],
    [fakeNode('input', { type: 'radio' }), 'radio'],
    [fakeNode('input', { type: 'range' }), 'slider'],
    [fakeNode('input', { type: 'number' }), 'spinbutton'],
    [fakeNode('textarea'), 'textbox'],
    [fakeNode('select'), 'combobox'],
    [fakeNode('select', { multiple: '' }), 'listbox'],
    [fakeNode('h2'), 'heading'],
    [fakeNode('option'), 'option'],
    [fakeNode('details'), 'group'],
    [fakeNode('summary'), 'button'],
    [fakeNode('div', { role: 'button fallback' }), 'button'],
    [fakeNode('div', { role: 'not-a-role' }), 'generic'],
    [fakeNode('input', { type: 'password' }), 'none'],
    [fakeNode('input', { type: 'file' }), 'none'],
    [fakeNode('iframe'), 'none'],
    [fakeNode('iframe', { role: 'button' }), 'none'],
    [fakeNode('object'), 'none'],
    [fakeNode('embed'), 'none'],
    [fakeNode('input', { type: 'password', role: 'button' }), 'none'],
  ];
  for (const [node, role] of cases) {
    assert.equal(observe.describe(node).role, role, node.localName);
  }
});

test('describe reports enabled and the optional checked, selected and expanded states', () => {
  const observe = observation();
  assert.deepEqual(observe.describe(fakeNode('button')), { role: 'button', enabled: true });
  assert.deepEqual(observe.describe(fakeNode('button', {}, { disabled: true })), {
    role: 'button',
    enabled: false,
  });
  assert.deepEqual(observe.describe(fakeNode('button', { 'aria-disabled': 'true' })), {
    role: 'button',
    enabled: false,
  });
  assert.deepEqual(observe.describe(fakeNode('h2')), { role: 'heading', enabled: true });
  assert.deepEqual(
    observe.describe(fakeNode('input', { type: 'checkbox' }, { checked: true })),
    { role: 'checkbox', enabled: true, checked: true },
  );
  assert.deepEqual(
    observe.describe(fakeNode('input', { type: 'radio' }, { checked: false })),
    { role: 'radio', enabled: true, checked: false },
  );
  assert.deepEqual(
    observe.describe(fakeNode('div', { role: 'switch', 'aria-checked': 'true' })),
    { role: 'switch', enabled: true, checked: true },
  );
  // "mixed" is present but cannot be represented by the boolean contract.
  assert.deepEqual(
    observe.describe(fakeNode('div', { role: 'checkbox', 'aria-checked': 'mixed' })),
    { role: 'checkbox', enabled: true },
  );
  assert.deepEqual(
    observe.describe(fakeNode('option', {}, { selected: true })),
    { role: 'option', enabled: true, selected: true },
  );
  assert.deepEqual(
    observe.describe(fakeNode('div', { role: 'tab', 'aria-selected': 'false' })),
    { role: 'tab', enabled: true, selected: false },
  );
  assert.deepEqual(
    observe.describe(fakeNode('button', { 'aria-expanded': 'true' })),
    { role: 'button', enabled: true, expanded: true },
  );
  assert.deepEqual(
    observe.describe(fakeNode('details', {}, { open: false })),
    { role: 'group', enabled: true, expanded: false },
  );
});

test('hidden, protected and inert nodes have no structural observation', () => {
  const observe = observation();
  const hiddenAncestor = fakeNode('div', { 'aria-hidden': 'true' });
  const child = fakeNode('button', {}, { parent: hiddenAncestor });
  const inertAncestor = fakeNode('div', { inert: '' });
  const inertChild = fakeNode('button', {}, { parent: inertAncestor });

  assert.deepEqual(observe.describe(null), { role: 'none', enabled: false });
  assert.deepEqual(observe.describe({ nodeType: 3 }), { role: 'none', enabled: false });
  assert.deepEqual(observe.describe(fakeNode('button', {}, { visible: false })), {
    role: 'none',
    enabled: false,
  });
  assert.deepEqual(observe.describe(fakeNode('input', { type: 'text' }, { private: true })), {
    role: 'none',
    enabled: false,
  });
  assert.deepEqual(observe.describe(child), { role: 'none', enabled: false });
  assert.deepEqual(observe.describe(inertChild), { role: 'none', enabled: false });
});

test('a protected value cannot echo through role and describe never emits a label', () => {
  const secret = 'correct horse battery staple';
  let redactCalls = 0;
  const observe = observation({
    redact: () => {
      redactCalls++;
      return '[protected]';
    },
  });
  const node = fakeNode(
    'div',
    { role: secret, 'aria-label': secret, 'aria-checked': 'true' },
    { textContent: secret },
  );
  const result = observe.describe(node, [secret]);
  assert.deepEqual(result, { role: 'generic', enabled: true });
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
  assert.equal(redactCalls, 0, 'describe must not need the secret list or redact a label');
});

test('label keeps the existing precedence, visibility policy and 120-character redaction', () => {
  const secret = 's3cret';
  const calls: Array<{ value: string; secrets: readonly string[]; limit: number }> = [];
  const observe = observation({
    redact: (value, secrets, limit) => {
      calls.push({ value, secrets, limit });
      return '[protected]';
    },
  });
  assert.equal(observe.label(fakeNode('button', { 'aria-label': secret }), [secret]), '[protected]');
  assert.deepEqual(calls, [{ value: secret, secrets: [secret], limit: 120 }]);

  const plain = observation();
  assert.equal(plain.label(fakeNode('button', {}, { textContent: 'Save' })), 'Save');
  assert.equal(plain.label(fakeNode('input', { type: 'text' }, { placeholder: 'Email' })), 'Email');
  assert.equal(
    plain.label(fakeNode('input', { type: 'text' }, { labels: [{ textContent: 'Full name' }] })),
    'Full name',
  );
  assert.equal(plain.label(fakeNode('button', {}, { visible: false }), [secret]), '');
  assert.equal(plain.label(fakeNode('input', { type: 'password' }, { private: true }), [secret]), '');
  assert.equal(plain.label(fakeNode('iframe', { 'aria-label': 'Embedded' })), '');
});

test('wait readiness reads document.readyState and text/url use only the supplied snapshot', () => {
  const observe = observation();
  const runtime = globalThis as unknown as {
    document?: { readyState: string };
    location?: { href: string };
  };
  const savedDocument = runtime.document;
  const savedLocation = runtime.location;
  try {
    runtime.document = { readyState: 'loading' };
    assert.equal(observe.matchesWait({ condition: 'ready' }, {}), false);
    runtime.document = { readyState: 'interactive' };
    assert.equal(observe.matchesWait({ condition: 'ready' }, {}), false);
    assert.equal(observe.matchesWait({ condition: 'ready', query: 'interactive' }, {}), true);
    runtime.document = { readyState: 'complete' };
    assert.equal(observe.matchesWait({ condition: 'ready' }, {}), true);

    runtime.location = { href: 'https://top-level.test/' };
    const frameSnapshot = {
      url: 'https://frame.test/inside',
      text: 'inside frame. Order 42.',
      elements: [],
    };
    assert.equal(observe.matchesWait({ condition: 'url', query: 'frame.test' }, frameSnapshot), true);
    assert.equal(observe.matchesWait({ condition: 'url', query: 'top-level' }, frameSnapshot), false);
    assert.equal(observe.matchesWait({ condition: 'url', query: 'frame.test' }, { href: 'https://frame.test/' }), true);
    assert.equal(observe.matchesWait({ condition: 'text', query: 'Order 42' }, frameSnapshot), true);
    assert.equal(observe.matchesWait({ condition: 'text', query: 'order 42' }, frameSnapshot), false);
    assert.equal(observe.matchesWait({ condition: 'text', query: 'missing' }, frameSnapshot), false);
  } finally {
    runtime.document = savedDocument;
    runtime.location = savedLocation;
  }
});

test('element waits match bounded structured observations without selectors or evaluation', () => {
  const observe = observation();
  const snapshot = {
    url: 'https://example.test/',
    text: 'Saved',
    elements: [
      { role: 'button', label: 'Save changes', enabled: true },
      { role: 'checkbox', label: 'Email me', enabled: true, checked: false },
      { role: 'link', name: 'Continue', enabled: true },
      { role: 'tab', label: 'Settings', selected: false, expanded: false },
    ],
  };
  assert.equal(observe.matchesWait({ condition: 'element', query: 'Save' }, snapshot), true);
  assert.equal(observe.matchesWait({ condition: 'element', query: 'button Save' }, snapshot), true);
  assert.equal(observe.matchesWait({ condition: 'element', query: 'continue' }, snapshot), true);
  assert.equal(observe.matchesWait({ condition: 'element', query: 'delete' }, snapshot), false);
  assert.equal(
    observe.matchesWait({ condition: 'element', query: { role: 'checkbox', checked: false } }, snapshot),
    true,
  );
  assert.equal(
    observe.matchesWait({ condition: 'element', query: { role: 'checkbox', checked: true } }, snapshot),
    false,
  );
  assert.equal(
    observe.matchesWait({ condition: 'element', query: { role: 'tab', expanded: false } }, snapshot),
    true,
  );
  assert.equal(
    observe.matchesWait({ condition: 'element', query: { label: 'Email', enabled: false } }, snapshot),
    false,
  );
  assert.equal(
    observe.matchesWait({ condition: 'element', role: 'link', name: 'Continue' }, snapshot),
    true,
  );
  assert.equal(
    observe.matchesWait({ condition: 'element', query: 'button[data-x]' }, snapshot),
    false,
    'a selector-like query is a literal label, never a selector',
  );
});

test('wait checks fail closed and stay bounded', () => {
  const observe = observation();
  assert.equal(observe.matchesWait(undefined, { text: 'Saved' }), false);
  assert.equal(observe.matchesWait({ condition: 'unknown', query: 'x' }, { text: 'x' }), false);
  assert.equal(observe.matchesWait({ condition: 'text' }, { text: 'Saved' }), false);
  assert.equal(observe.matchesWait({ condition: 'text', query: '' }, { text: 'Saved' }), false);
  assert.equal(observe.matchesWait({ condition: 'text', query: 'Saved' }, null), false);
  assert.equal(observe.matchesWait({ condition: 'url', query: 'https' }, { url: 42 }), false);
  assert.equal(observe.matchesWait({ condition: 'element', query: 'button' }, { elements: 'button' }), false);
  assert.equal(
    observe.matchesWait({ condition: 'text', query: 'tail' }, { text: `${'x'.repeat(20_000)}tail` }),
    false,
    'the parent-bound text is searched as supplied, not past its bound',
  );
  assert.equal(
    observe.matchesWait({ condition: 'text', query: 'x' }, { text: `${'x'.repeat(20_000)}tail` }),
    true,
  );
  const beyondBudget = Array.from({ length: 121 }, (_, index) => ({
    role: 'button',
    label: index === 120 ? 'Last' : `Other ${index}`,
  }));
  assert.equal(
    observe.matchesWait({ condition: 'element', query: 'Last' }, { elements: beyondBudget }),
    false,
  );
});

test('wait checks never call redact, read a selector, or schedule a timer', () => {
  const observe = observation({
    redact: () => {
      throw new Error('wait checks must not access redaction or secrets');
    },
  });
  const savedSetTimeout = globalThis.setTimeout;
  let timers = 0;
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    timers++;
    return savedSetTimeout(...args);
  }) as typeof setTimeout;
  try {
    assert.equal(observe.matchesWait({ condition: 'text', query: 'Saved' }, { text: 'Saved' }), true);
    assert.equal(observe.matchesWait({ condition: 'url', query: 'example' }, { url: 'https://example.test/' }), true);
    assert.equal(
      observe.matchesWait({ condition: 'element', query: 'Save' }, { elements: [{ role: 'button', label: 'Save' }] }),
      true,
    );
  } finally {
    globalThis.setTimeout = savedSetTimeout;
  }
  assert.equal(timers, 0, 'the parent owns bounded polling and its timer');
});

test('snapshot node policy preserves the existing accept, skip and reject surface', () => {
  const observe = observation();
  const contents = () => ({ display: 'contents' });

  assert.equal(observe.snapshotNodePolicy({ nodeType: 3 }), 'accept');
  assert.equal(observe.snapshotNodePolicy(fakeNode('div')), 'accept');
  assert.equal(observe.snapshotNodePolicy(fakeNode('script')), 'reject');
  assert.equal(observe.snapshotNodePolicy(fakeNode('iframe')), 'reject');
  assert.equal(observe.snapshotNodePolicy(fakeNode('object')), 'reject');
  assert.equal(observe.snapshotNodePolicy(fakeNode('div', { contenteditable: '' })), 'reject');
  assert.equal(observe.snapshotNodePolicy(fakeNode('input', { type: 'password' }, { private: true })), 'reject');
  assert.equal(observe.snapshotNodePolicy(fakeNode('input', { type: 'password' })), 'reject');
  assert.equal(observe.snapshotNodePolicy(fakeNode('input', { type: 'file' })), 'reject');

  const contentsButVisible = fakeNode('div', {}, { visible: false });
  assert.equal(observe.snapshotNodePolicy(contentsButVisible, { computedStyle: contents }), 'skip');
  const contentsAndHidden = fakeNode('div', { 'aria-hidden': 'true' });
  assert.equal(observe.snapshotNodePolicy(contentsAndHidden, { computedStyle: contents }), 'reject');
  const inertParent = fakeNode('div', { inert: '' });
  const contentsInsideInert = fakeNode('div', {}, { visible: false, parent: inertParent });
  assert.equal(observe.snapshotNodePolicy(contentsInsideInert, { computedStyle: contents }), 'reject');

  const throwing = fakeNode('div');
  throwing.matches = () => {
    throw new Error('selector failure');
  };
  assert.equal(observe.snapshotNodePolicy(throwing), 'reject');
});

test('the policy does not inspect shadow roots and frames remain unsupported observations', () => {
  const observe = observation();
  const host = fakeNode('x-secret');
  Object.defineProperty(host, 'shadowRoot', {
    get() {
      throw new Error('the snapshot policy must not walk a shadow root');
    },
  });
  assert.equal(observe.snapshotNodePolicy(host), 'accept');
  assert.deepEqual(observe.describe(fakeNode('iframe')), { role: 'none', enabled: false });
  assert.deepEqual(observe.describe(fakeNode('frame')), { role: 'none', enabled: false });
});

test('factories do not share dependencies or state', () => {
  const visible = observation({ visible: () => true });
  const hidden = observation({ visible: () => false });
  const button = fakeNode('button');
  assert.deepEqual(visible.describe(button), { role: 'button', enabled: true });
  assert.deepEqual(hidden.describe(button), { role: 'none', enabled: false });
  assert.deepEqual(Object.keys(visible).sort(), ['describe', 'label', 'matchesWait', 'snapshotNodePolicy']);
});

test('renderer source exposes no selector, evaluation or timer entry point', () => {
  assert.doesNotMatch(SOURCE, /\.querySelector(?:All)?\s*\(/);
  assert.doesNotMatch(SOURCE, /\beval\s*\(/);
  assert.doesNotMatch(SOURCE, /new\s+Function\s*\(/);
  assert.doesNotMatch(SOURCE, /\bset(?:Timeout|Interval)\s*\(/);
});

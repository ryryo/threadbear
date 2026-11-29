import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const SOURCE = readFileSync(
  new URL('../../../desktop/gpui/src/browser_direct/observe.js', import.meta.url),
  'utf8',
);

interface TreeResult {
  status: string;
  reason?: string;
  tree?: TreeNode;
  flat?: TreeNode[];
  lines?: string[];
  nodes?: number;
  truncated?: boolean;
  delta?: { kind: string; startLine?: number; deleteCount?: number; lines?: string[] };
  scopeRef?: string | null;
}

interface TreeNode {
  role: string;
  name: string;
  ref?: string;
  depth: number;
  enabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  expanded?: boolean;
  children?: TreeNode[];
  parentRef?: string | null;
}

interface SemanticResult {
  status: string;
  reason?: string;
  what?: string;
  value?: unknown;
  matched?: boolean;
}

interface LocateResult {
  status: string;
  reason?: string;
  node?: FakeNode;
  ref?: string | null;
  depth?: number;
  count?: number;
  nodes?: FakeNode[];
}

interface HighlightResult {
  status: string;
  reason?: string;
  phase?: string;
  id?: string;
  reused?: boolean;
  cleared?: boolean;
}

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
  tree(root: unknown, options?: Record<string, unknown>): TreeResult;
  flatten(tree: unknown): TreeNode[];
  deltaLines(previous: string[], current: string[]): { kind: string; startLine?: number; deleteCount?: number; lines?: string[] };
  commitSnapshot(previous: unknown, candidate: unknown): { committed: boolean; snapshot: unknown; reason?: string };
  locate(request: unknown, context: unknown): LocateResult;
  get(node: unknown, request: unknown, secrets?: readonly string[]): SemanticResult;
  is(node: unknown, request: unknown, secrets?: readonly string[]): SemanticResult;
  highlight(node: unknown, options?: Record<string, unknown>): HighlightResult;
  clearHighlights(): { status: string; phase: string; cleared: number };
  sameFrameIdentity(left: unknown, right: unknown): boolean;
  frameRequestMatches(request: unknown, response: unknown): boolean;
  capabilities: Record<string, unknown>;
}

interface Dependencies {
  visible(node: unknown): boolean;
  actionable(node: unknown): boolean;
  privateField(node: unknown): boolean;
  redact(value: string, secrets: readonly string[], limit: number): string;
  field(node: unknown): boolean;
  setTimeout(callback: () => void, milliseconds: number): ReturnType<typeof setTimeout>;
  clearTimeout(id: ReturnType<typeof setTimeout>): void;
  now(): number;
}

interface FakeStyle {
  [key: string]: string;
}

interface FakeOverlay {
  style: FakeStyle;
  attributes: Record<string, string>;
  parentNode: FakeParent | null;
  setAttribute(name: string, value: string): void;
  remove(): void;
}

interface FakeParent {
  appendChild(element: FakeOverlay): void;
  removeChild(element: FakeOverlay): void;
}

interface FakeDocument {
  documentElement: FakeParent;
  body: FakeParent;
  overlays: FakeOverlay[];
  comments: number;
  activeElement: FakeNode | null;
  defaultView: { innerWidth: number; innerHeight: number };
  createElement(tagName: string): FakeOverlay;
  createComment(text: string): object;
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
  innerText?: string;
  placeholder: string;
  value?: string;
  readOnly?: boolean;
  isContentEditable?: boolean;
  labels: Array<{ textContent: string }>;
  parent?: FakeNode;
  parentNode?: FakeNode | null;
  childNodes: Array<FakeNode>;
  children: Array<FakeNode>;
  ownerDocument: FakeDocument;
  isConnected: boolean;
  closedShadow?: boolean;
  shadowRoot?: FakeShadowRoot | null;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  matches(selector: string): boolean;
  closest(selector: string): FakeNode | null;
  getRootNode(): FakeNode | FakeDocument | FakeShadowRoot;
  getBoundingClientRect(): { left: number; top: number; width: number; height: number };
}

interface FakeShadowRoot {
  mode: 'open' | 'closed';
  host: FakeNode;
  childNodes: FakeNode[];
}

function loadFactory(): (dependencies?: Partial<Dependencies>) => Observation {
  const factory = new Function(`${SOURCE}\nreturn makeDirectObservation;`)() as unknown;
  assert.equal(typeof factory, 'function');
  return factory as (dependencies?: Partial<Dependencies>) => Observation;
}

const makeDirectObservation = loadFactory();

function fakeDocument(): FakeDocument {
  const overlays: FakeOverlay[] = [];
  const document = {} as FakeDocument;
  const parent: FakeParent = {
    appendChild(element) {
      element.parentNode = parent;
      if (!overlays.includes(element)) overlays.push(element);
    },
    removeChild(element) {
      const index = overlays.indexOf(element);
      if (index >= 0) overlays.splice(index, 1);
      element.parentNode = null;
    },
  };
  document.documentElement = parent;
  document.body = parent;
  document.overlays = overlays;
  document.comments = 0;
  document.activeElement = null;
  document.defaultView = { innerWidth: 1024, innerHeight: 768 };
  document.createElement = (tagName: string) => {
    const overlay: FakeOverlay = {
      style: {},
      attributes: {},
      parentNode: null,
      setAttribute(name, value) {
        overlay.attributes[name] = value;
      },
      remove() {
        parent.removeChild(overlay);
      },
    };
    overlay.attributes['data-tag'] = tagName;
    return overlay;
  };
  document.createComment = () => {
    document.comments++;
    return {};
  };
  return document;
}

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
    childNodes: [],
    children: [],
    ownerDocument: overrides.ownerDocument ?? fakeDocument(),
    isConnected: true,
    parentNode: null,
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
    getRootNode() {
      return node.ownerDocument;
    },
    getBoundingClientRect() {
      return { left: 10, top: 20, width: 30, height: 40 };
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
    setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
    clearTimeout: (id) => clearTimeout(id),
    now: () => Date.now(),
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
  assert.deepEqual(Object.keys(visible).sort(), [
    'capabilities', 'clearHighlights', 'commitSnapshot', 'deltaLines', 'describe', 'flatten',
    'frameRequestMatches', 'get', 'highlight', 'is', 'label', 'locate', 'matchesWait',
    'sameFrameIdentity', 'snapshotNodePolicy', 'tree',
  ]);
});

test('renderer source exposes no selector, raw HTML or evaluation entry point', () => {
  assert.doesNotMatch(SOURCE, /\.querySelector(?:All)?\s*\(/);
  assert.doesNotMatch(SOURCE, /\beval\s*\(/);
  assert.doesNotMatch(SOURCE, /new\s+Function\s*\(/);
  assert.doesNotMatch(SOURCE, /\bsetInterval\s*\(/);
  assert.doesNotMatch(SOURCE, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
});

function pageFixture() {
  const document = fakeDocument();
  const heading = fakeNode('h2', {}, { ownerDocument: document, textContent: 'Title' });
  const button = fakeNode('button', { 'aria-label': 'Save' }, { ownerDocument: document, textContent: 'Save' });
  const hidden = fakeNode('button', { 'aria-label': 'Hidden' }, {
    ownerDocument: document, visible: false, textContent: 'Hidden',
  });
  const panel = fakeNode('section', { 'aria-label': 'Panel' }, {
    ownerDocument: document, childNodes: [button], children: [button],
  });
  button.parent = panel;
  const body = fakeNode('body', {}, {
    ownerDocument: document, childNodes: [heading, panel, hidden], children: [heading, panel, hidden],
  });
  heading.parent = body;
  panel.parent = body;
  hidden.parent = body;
  const refs = new Map([['tab-abc:0', button], ['tab-abc:1', panel]]);
  return { document, heading, button, hidden, panel, body, refs };
}

function fakeClock() {
  let next = 1;
  const timers = new Map<number, () => void>();
  return {
    setTimeout(callback: () => void) {
      const id = next++;
      timers.set(id, callback);
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout(id: ReturnType<typeof setTimeout>) {
      timers.delete(id as unknown as number);
    },
    runAll() {
      for (const callback of [...timers.values()]) callback();
      timers.clear();
    },
    size() {
      return timers.size;
    },
  };
}

test('tree produces a bounded typed hierarchy with exact registry refs and optional scope', () => {
  const observe = observation();
  const { document, body, refs } = pageFixture();

  const shallow = observe.tree(body, { document, refs, depth: 1, secrets: [] });
  assert.equal(shallow.status, 'done');
  assert.equal(shallow.tree?.role, 'document');
  assert.deepEqual((shallow.tree?.children ?? []).map((node) => node.role), ['heading', 'region']);
  assert.equal((shallow.tree?.children ?? []).some((node) => node.role === 'button'), false);
  assert.equal((shallow.flat ?? []).some((node) => node.ref === 'tab-abc:0'), false);

  const deeper = observe.tree(body, { document, refs, depth: 2, secrets: [] });
  const save = (deeper.flat ?? []).find((node) => node.ref === 'tab-abc:0');
  assert.equal(save?.role, 'button');
  assert.equal(save?.name, 'Save');
  assert.equal(save?.parentRef, 'tab-abc:1');
  assert.equal((deeper.flat ?? []).some((node) => node.name === 'Hidden'), false);

  const scoped = observe.tree(body, {
    document, refs, depth: 1, scopeRef: 'tab-abc:1', secrets: [],
  });
  assert.equal(scoped.status, 'done');
  assert.equal(scoped.tree?.ref, 'tab-abc:1');
  assert.deepEqual((scoped.tree?.children ?? []).map((node) => node.ref), ['tab-abc:0']);
  assert.equal(scoped.scopeRef, 'tab-abc:1');

  assert.equal(observe.tree(body, { document, refs, scopeRef: 'stale:0' }).status, 'not_executed');
  assert.equal(observe.tree(body, { document, refs, depth: 99 }).status, 'not_executed');
  assert.equal(observe.tree(body, { document, refs, shadow: 'closed' }).status, 'not_executed');
});

test('tree keeps the previous lines intact for delta and normalizes no ref', () => {
  const observe = observation();
  const { document, body, refs } = pageFixture();
  const first = observe.tree(body, { document, refs, depth: 2, secrets: [] });
  const unchanged = observe.tree(body, {
    document, refs, depth: 2, secrets: [], delta: true, previous: { lines: first.lines },
  });
  assert.equal(unchanged.delta?.kind, 'unchanged');
  assert.deepEqual(first.lines, observe.tree(body, { document, refs, depth: 2, secrets: [] }).lines);

  const delta = observe.deltaLines(['a', 'b', 'c'], ['a', 'x', 'c']);
  assert.deepEqual(delta, { kind: 'delta', startLine: 1, deleteCount: 1, lines: ['x'] });
  assert.deepEqual(observe.deltaLines(['a'], ['a']), { kind: 'unchanged' });

  // A stale or ambiguous alias must not replace the exact registry ref.
  const other = fakeNode('button', {}, { ownerDocument: document });
  const refsWithAlias = new Map([...refs, ['alias:0', other], ['same:0', refs.get('tab-abc:0')]]);
  const aliased = observe.tree(body, {
    document, refs: refsWithAlias, depth: 2, secrets: [],
    refFor: (node: FakeNode) => node === refs.get('tab-abc:0') ? 'alias:0' : 'same:0',
  });
  const aliasedSave = (aliased.flat ?? []).find((node) => node.name === 'Save');
  assert.equal(aliasedSave?.ref, 'tab-abc:0');
});

test('tree honors only the explicit open-shadow capability and fails closed for closed roots', () => {
  const observe = observation();
  const document = fakeDocument();
  const inside = fakeNode('button', { 'aria-label': 'Inside' }, { ownerDocument: document });
  const host = fakeNode('x-card', {}, { ownerDocument: document });
  const shadowRoot: FakeShadowRoot = { mode: 'open', host, childNodes: [inside] };
  host.shadowRoot = shadowRoot;
  inside.parent = host;
  inside.getRootNode = () => shadowRoot;
  const root = fakeNode('body', {}, {
    ownerDocument: document, childNodes: [host], children: [host],
  });

  const without = observe.tree(root, { document, depth: 2, secrets: [] });
  assert.equal((without.flat ?? []).some((node) => node.name === 'Inside'), false);
  const withOpen = observe.tree(root, { document, depth: 2, secrets: [], shadow: 'open' });
  assert.equal((withOpen.flat ?? []).some((node) => node.name === 'Inside'), true);

  shadowRoot.mode = 'closed';
  assert.equal(observe.tree(root, { document, depth: 2, secrets: [], shadow: 'open' }).status, 'not_executed');
});

test('locate uses actual registry identity, optional scope/depth and explicit ambiguity', () => {
  const observe = observation();
  const { document, body, button, refs } = pageFixture();
  const exact = observe.locate({ ref: 'tab-abc:0' }, { document, refs });
  assert.equal(exact.status, 'done', exact.reason ?? '');
  assert.equal(exact.node, button);
  assert.equal(exact.depth, 0);

  const scoped = observe.locate({ ref: 'tab-abc:0', scopeRef: 'tab-abc:1', depth: 1 }, { document, refs });
  assert.equal(scoped.status, 'done');
  assert.equal(scoped.depth, 1);
  assert.equal(observe.locate({ ref: 'tab-abc:0', scopeRef: 'tab-abc:1', depth: 0 }, {
    document, refs,
  }).status, 'not_executed');

  const second = fakeNode('button', { 'aria-label': 'Save' }, { ownerDocument: document });
  second.parent = body;
  body.childNodes.push(second);
  body.children.push(second);
  const ambiguous = observe.locate({ role: 'button', name: 'Save' }, { document, refs, root: body });
  assert.equal(ambiguous.status, 'ambiguous');
  assert.equal(ambiguous.count, 2);
  const all = observe.locate({ role: 'button', all: true }, { document, refs, root: body });
  assert.equal(all.status, 'done');
  assert.equal(all.count, 2);

  assert.equal(observe.locate({ ref: 'other:0' }, { document, refs }).status, 'not_executed');
  assert.equal(observe.locate({ ref: 'tab-abc:0' }, {
    document, refs, identity: { tabId: 'a' }, current: { tabId: 'b' },
  }).status, 'not_executed');
});

test('semantic get and is expose only allowlisted, redacted, visible state', () => {
  const observe = observation({
    redact: (value, secrets, limit) => {
      let text = value;
      for (const secret of secrets) text = text.replaceAll(secret, '[protected]');
      return text.slice(0, limit);
    },
  });
  const { document, button, hidden } = pageFixture();
  assert.equal(observe.get(button, 'name').value, 'Save');
  assert.equal(observe.get(button, 'role').value, 'button');
  assert.equal(observe.get(button, 'html').status, 'not_executed');
  assert.equal(observe.get(button, { what: 'attr', attribute: 'id' }).status, 'not_executed');

  const field = fakeNode('input', { type: 'text' }, {
    ownerDocument: document, value: 'hunter2 visible', innerText: 'hunter2 visible',
  });
  assert.equal(observe.get(field, 'value', ['hunter2']).value, '[protected] visible');
  assert.equal(observe.get(field, 'text', ['hunter2']).value, '[protected] visible');
  const password = fakeNode('input', { type: 'password' }, { ownerDocument: document, value: 'secret' });
  assert.equal(observe.get(password, 'value').status, 'not_executed');
  assert.equal(observe.is(password, 'private').matched, true);
  assert.equal(observe.is(hidden, 'hidden').matched, true);
  assert.equal(observe.is(button, 'enabled').matched, true);

  const detached = fakeNode('button', {}, { ownerDocument: document, isConnected: false });
  assert.equal(observe.is(detached, 'attached').matched, false);
  assert.equal(observe.is(detached, 'enabled').status, 'not_executed');
  assert.equal(observe.get(detached, 'name').status, 'not_executed');
});

test('highlight is bounded, transient and reversible without touching page content', () => {
  const clock = fakeClock();
  const observe = observation({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: () => 1000,
  });
  const document = fakeDocument();
  const button = fakeNode('button', { 'aria-label': 'Save' }, { ownerDocument: document });
  const style = { color: 'red' };
  (button as unknown as { style: typeof style }).style = style;

  const shown = observe.highlight(button, {
    document, durationMs: 100, throttleMs: 1000, color: 'accent', now: () => 1000,
  });
  assert.equal(shown.status, 'done');
  assert.equal(document.overlays.length, 1);
  const overlay = document.overlays[0]!;
  assert.equal(overlay.style.position, 'fixed');
  assert.equal(overlay.style.pointerEvents, 'none');
  assert.match(overlay.style.border ?? '', /59, 130, 246/);
  assert.equal(document.comments, 0);
  assert.deepEqual(style, { color: 'red' });

  const throttled = observe.highlight(button, {
    document, durationMs: 100, throttleMs: 1000, color: 'accent', now: () => 1100,
  });
  assert.equal(throttled.reused, true);
  assert.equal(document.overlays.length, 1);

  assert.equal(observe.highlight(button, { document, durationMs: 5 }).status, 'not_executed');
  assert.equal(observe.highlight(button, { document, phase: 'later' }).status, 'not_executed');
  assert.equal(document.overlays.length, 1);

  const hidden = observe.highlight(button, { document, phase: 'hide', ref: shown.id });
  assert.equal(hidden.cleared, true);
  assert.equal(document.overlays.length, 0);

  const again = observe.highlight(button, { document, durationMs: 100, now: () => 2000 });
  assert.equal(again.status, 'done');
  assert.equal(document.overlays.length, 1);
  clock.runAll();
  assert.equal(document.overlays.length, 0);
  assert.equal(clock.size(), 0);
});

test('highlight and semantic reads fail closed on shadow, detached and cross-document targets', () => {
  const observe = observation();
  const document = fakeDocument();
  const other = fakeDocument();
  const detached = fakeNode('button', {}, { ownerDocument: document, isConnected: false });
  const cross = fakeNode('button', {}, { ownerDocument: other });

  assert.equal(observe.highlight(detached, { document }).status, 'not_executed');
  assert.equal(observe.highlight(cross, { document }).status, 'not_executed');
  assert.equal(observe.get(cross, { what: 'name', document }).status, 'not_executed');

  const host = fakeNode('x-card', {}, { ownerDocument: document });
  const inside = fakeNode('button', { 'aria-label': 'Inside' }, { ownerDocument: document });
  const openRoot: FakeShadowRoot = { mode: 'open', host, childNodes: [inside] };
  inside.getRootNode = () => openRoot;
  assert.equal(observe.highlight(inside, { document }).status, 'not_executed');
  assert.equal(observe.highlight(inside, { document, openShadow: true }).status, 'done');
  assert.equal(observe.is(inside, 'openshadow').status, 'not_executed');
  assert.equal(observe.is(inside, { what: 'openShadow', openShadow: true }).matched, true);

  const closedRoot: FakeShadowRoot = { mode: 'closed', host, childNodes: [inside] };
  inside.getRootNode = () => closedRoot;
  assert.equal(observe.highlight(inside, { document, openShadow: true }).status, 'not_executed');
  assert.equal(observe.get(inside, 'name').status, 'not_executed');
});

test('commitSnapshot preserves the previous valid snapshot on failure or partial output', () => {
  const observe = observation();
  const previous = { status: 'done', text: 'old', elements: [] };
  const failed = observe.commitSnapshot(previous, { status: 'not_executed', reason: 'no body' });
  assert.equal(failed.committed, false);
  assert.equal(failed.snapshot, previous);
  const partial = observe.commitSnapshot(previous, { status: 'done', text: 'partial' });
  assert.equal(partial.committed, false);
  assert.equal(partial.snapshot, previous);
  const next = { status: 'done', text: 'new', elements: [] };
  const committed = observe.commitSnapshot(previous, next);
  assert.equal(committed.committed, true);
  assert.equal(committed.snapshot, next);
});

test('frame identity fixtures match only the same tab, document, frame, process and epoch', () => {
  const observe = observation();
  const identity = {
    tabId: 'tab-abc-1', documentId: 'doc-1', frameId: 'frame-main',
    processId: 42, routingId: 7, epoch: 3,
  };
  assert.equal(observe.sameFrameIdentity(identity, { ...identity }), true);
  for (const field of ['tabId', 'documentId', 'frameId', 'processId', 'routingId', 'epoch']) {
    assert.equal(observe.sameFrameIdentity(identity, { ...identity, [field]: `other-${field}` }), false);
    const missing = { ...identity } as Record<string, unknown>;
    delete missing[field];
    assert.equal(observe.sameFrameIdentity(identity, missing), false);
  }
  const request = {
    requestId: 'req-1', tabId: 'tab-abc-1', identity, operation: 'observe',
    input: { depth: 2, scope: null, shadow: 'none' }, deadline: 123,
  };
  const response = {
    requestId: 'req-1', identity: { ...identity }, status: 'done', result: { nodes: 0 },
  };
  assert.equal(observe.frameRequestMatches(request, response), true);
  assert.equal(observe.frameRequestMatches(request, { ...response, requestId: 'req-2' }), false);
  assert.equal(observe.frameRequestMatches(request, {
    ...response, identity: { ...identity, frameId: 'frame-child' },
  }), false);
});

test('capabilities describe only explicit open shadow and no raw or cross-origin claims', () => {
  const observe = observation();
  assert.deepEqual(observe.capabilities, {
    openShadow: 'explicit', closedShadow: false, detachedTargets: false,
    crossOriginFrames: false, rawHtml: false, arbitrarySelectors: false,
  });
});

test('highlight tracks a bounded set and clearHighlights removes every overlay', () => {
  const clock = fakeClock();
  const observe = observation({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: () => 3000,
  });
  const document = fakeDocument();
  for (let index = 0; index < 8; index++) {
    const node = fakeNode('button', {}, { ownerDocument: document, textContent: `Button ${index}` });
    const result = observe.highlight(node, { document, durationMs: 1000, throttleMs: 0, now: () => 3000 + index });
    assert.equal(result.status, 'done');
  }
  assert.equal(document.overlays.length, 6);
  const cleared = observe.clearHighlights();
  assert.equal(cleared.cleared, 6);
  assert.equal(document.overlays.length, 0);
});

test('tree joins adjacent text before redaction so a split value cannot echo', () => {
  const observe = observation({
    redact: (value, secrets, limit) => {
      let text = value;
      for (const secret of secrets) text = text.replaceAll(secret, '[protected]');
      return text.slice(0, limit);
    },
  });
  const document = fakeDocument();
  const paragraph = fakeNode('p', {}, { ownerDocument: document });
  paragraph.childNodes = [
    { nodeType: 3, textContent: 'sec', ownerDocument: document } as FakeNode,
    { nodeType: 3, textContent: 'ret', ownerDocument: document } as FakeNode,
  ];
  paragraph.children = paragraph.childNodes;
  const root = fakeNode('body', {}, {
    ownerDocument: document, childNodes: [paragraph], children: [paragraph],
  });
  const result = observe.tree(root, { document, depth: 2, secrets: ['secret'] });
  const text = (result.flat ?? []).find((node) => node.role === 'text');
  assert.equal(text?.name, '[protected]');
});

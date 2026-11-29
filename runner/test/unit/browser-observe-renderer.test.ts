import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const SOURCE = readFileSync(
  new URL('../../../desktop/gpui/src/browser_direct/observe.js', import.meta.url),
  'utf8',
);
const CONTROL_SOURCE = readFileSync(
  new URL('../../../desktop/gpui/src/browser_direct/control.js', import.meta.url),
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
  ref?: string;
  label?: string;
  rect?: { x: number; y: number; width: number; height: number };
  isolated?: boolean;
  clipped?: boolean;
  reused?: boolean;
  cleared?: boolean;
  legend?: Array<{ ref?: string; label?: string }>;
}

interface LegendResult {
  status: string;
  reason?: string;
  phase?: string;
  entries?: Array<{ ref?: string; label?: string }>;
  truncated?: boolean;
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
  legend(entries: unknown, options?: Record<string, unknown>): LegendResult;
  overlayRoot(): FakeShadowRoot | null;
  ownsOverlay(node: unknown): boolean;
  sameFrameIdentity(left: unknown, right: unknown): boolean;
  sameCdpFrameIdentity(left: unknown, right: unknown): boolean;
  admitFrameObservation(frame: unknown, options?: unknown): {
    ok: boolean; code?: string; reason?: string; depth?: number;
  };
  frameObservation(root: unknown, options?: Record<string, unknown>): {
    status: string; reason?: string; code?: string; text?: string;
    roles?: Array<Record<string, unknown>>; truncated?: boolean; capability?: string;
  };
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

interface FakeContainer {
  childNodes: FakeOverlay[];
  children: FakeOverlay[];
  firstChild: FakeOverlay | null;
  appendChild(element: FakeOverlay): void;
  removeChild(element: FakeOverlay): void;
  contains(node: FakeOverlay): boolean;
}

interface FakeOverlay extends FakeContainer {
  style: FakeStyle;
  attributes: Record<string, string>;
  parentNode: FakeContainer | null;
  localName: string;
  textContent: string;
  isConnected: boolean;
  shadowRoot: FakeShadowRoot | null;
  setAttribute(name: string, value: string): void;
  remove(): void;
  attachShadow?(init: { mode: 'open' | 'closed' }): FakeShadowRoot;
}

interface FakeParent extends FakeContainer {}

interface FakeDocument {
  documentElement: FakeParent;
  body: FakeParent;
  overlays: FakeOverlay[];
  comments: number;
  activeElement: FakeNode | null;
  visibilityState: 'visible' | 'hidden';
  defaultView: {
    innerWidth: number;
    innerHeight: number;
    getComputedStyle(node: FakeNode): {
      display: string;
      position: string;
      overflowX: string;
      overflowY: string;
    };
    addEventListener(type: string, handler: () => void): void;
    removeEventListener(type: string, handler: () => void): void;
    dispatch(type: string): void;
  };
  addEventListener(type: string, handler: () => void): void;
  removeEventListener(type: string, handler: () => void): void;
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
  parentElement?: FakeNode | null;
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
  host: FakeNode | FakeOverlay;
  childNodes: Array<FakeNode | FakeOverlay>;
  children?: Array<FakeNode | FakeOverlay>;
  firstChild?: FakeNode | FakeOverlay | null;
  appendChild?(element: FakeOverlay): void;
  removeChild?(element: FakeOverlay): void;
}

function loadFactory(): (dependencies?: Partial<Dependencies>) => Observation {
  const factory = new Function(`${SOURCE}\nreturn makeDirectObservation;`)() as unknown;
  assert.equal(typeof factory, 'function');
  return factory as (dependencies?: Partial<Dependencies>) => Observation;
}

const makeDirectObservation = loadFactory();

function fakeContainer(): FakeContainer {
  const children: FakeOverlay[] = [];
  const container: FakeContainer = {
    childNodes: children,
    children,
    firstChild: null,
    appendChild(element) {
      element.parentNode = container;
      children.push(element);
      container.firstChild = children[0] ?? null;
    },
    removeChild(element) {
      const index = children.indexOf(element);
      if (index >= 0) children.splice(index, 1);
      element.parentNode = null;
      container.firstChild = children[0] ?? null;
    },
    contains(node) {
      return children.some(child => child === node || child.contains(node));
    },
  };
  return container;
}

function fakeDocument(): FakeDocument {
  const overlays: FakeOverlay[] = [];
  const document = {} as FakeDocument;
  const parent = fakeContainer() as FakeParent;
  parent.appendChild = (element) => {
    element.parentNode = parent;
    if (!overlays.includes(element)) overlays.push(element);
    if (!parent.children.includes(element)) parent.children.push(element);
    parent.firstChild = parent.children[0] ?? null;
  };
  parent.removeChild = (element) => {
    const index = overlays.indexOf(element);
    if (index >= 0) overlays.splice(index, 1);
    const childIndex = parent.children.indexOf(element);
    if (childIndex >= 0) parent.children.splice(childIndex, 1);
    element.parentNode = null;
    parent.firstChild = parent.children[0] ?? null;
  };
  document.documentElement = parent;
  document.body = parent;
  document.overlays = overlays;
  document.comments = 0;
  document.activeElement = null;
  document.visibilityState = 'visible';
  const documentListeners = new Map<string, Set<() => void>>();
  document.addEventListener = (type, handler) => {
    const set = documentListeners.get(type) ?? new Set();
    set.add(handler);
    documentListeners.set(type, set);
  };
  document.removeEventListener = (type, handler) => {
    documentListeners.get(type)?.delete(handler);
  };
  const windowListeners = new Map<string, Set<() => void>>();
  document.defaultView = {
    innerWidth: 1024,
    innerHeight: 768,
    getComputedStyle: () => ({
      display: 'block',
      position: 'relative',
      overflowX: 'visible',
      overflowY: 'visible',
    }),
    addEventListener: (type, handler) => {
      const set = windowListeners.get(type) ?? new Set();
      set.add(handler);
      windowListeners.set(type, set);
    },
    removeEventListener: (type, handler) => {
      windowListeners.get(type)?.delete(handler);
    },
    dispatch: (type) => {
      for (const handler of windowListeners.get(type) ?? []) handler();
      for (const handler of documentListeners.get(type) ?? []) handler();
    },
  };
  document.createElement = (tagName: string) => {
    const children: FakeOverlay[] = [];
    const style = {} as FakeStyle & {
      setProperty(name: string, value: string, priority?: string): void;
      getPropertyValue(name: string): string;
    };
    style.setProperty = (name, value) => {
      style[toCamel(name)] = value;
    };
    style.getPropertyValue = (name) => style[toCamel(name)] ?? '';
    const overlay: FakeOverlay = {
      style,
      attributes: {},
      parentNode: null,
      localName: tagName,
      textContent: '',
      isConnected: true,
      shadowRoot: null,
      childNodes: children,
      children,
      firstChild: null,
      setAttribute(name, value) {
        overlay.attributes[name] = value;
      },
      appendChild(element) {
        element.parentNode = overlay;
        children.push(element);
        overlay.firstChild = children[0] ?? null;
      },
      removeChild(element) {
        const index = children.indexOf(element);
        if (index >= 0) children.splice(index, 1);
        element.parentNode = null;
        overlay.firstChild = children[0] ?? null;
      },
      contains(node) {
        return children.some(child => child === node || child.contains(node));
      },
      attachShadow(init) {
        const root = {
          mode: init.mode,
          host: overlay,
          ...fakeContainer(),
        } as FakeShadowRoot;
        overlay.shadowRoot = root;
        return root;
      },
      remove() {
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        overlay.isConnected = false;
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

function toCamel(name: string): string {
  return name.replace(/-([a-z])/g, (_match, letter: string) => letter.toUpperCase());
}

function overlayParts(document: FakeDocument): {
  host: FakeOverlay | undefined;
  children: FakeOverlay[];
  boxes: FakeOverlay[];
  legend: FakeOverlay | undefined;
} {
  const host = document.overlays[0];
  const container = (host?.shadowRoot?.children?.[0] ?? host) as FakeOverlay | undefined;
  const children = (container?.children ?? []) as FakeOverlay[];
  return {
    host,
    children,
    boxes: children.filter(child => String(child.style.border ?? '').includes('solid')),
    legend: children.find(child => child.style.bottom === '8px'),
  };
}

function overlayBoxes(document: FakeDocument): FakeOverlay[] {
  return overlayParts(document).boxes;
}

function legendLines(document: FakeDocument): string[] {
  return overlayParts(document).legend?.children.map(child => String(child.textContent)) ?? [];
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
  if (overrides.parentElement === undefined) {
    Object.defineProperty(node, 'parentElement', {
      get: () => node.parent ?? null,
      configurable: true,
    });
  }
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
    'admitFrameObservation', 'capabilities', 'clearHighlights', 'commitSnapshot', 'deltaLines',
    'describe', 'flatten', 'frameObservation', 'frameRequestMatches', 'get', 'highlight', 'is',
    'label', 'legend', 'locate', 'matchesWait', 'overlayRoot', 'ownsOverlay', 'sameCdpFrameIdentity', 'sameFrameIdentity',
    'snapshotNodePolicy', 'tree',
  ]);
});

test('renderer source exposes no selector, raw HTML or evaluation entry point', () => {
  assert.doesNotMatch(SOURCE, /\.querySelector(?:All)?\s*\(/);
  assert.doesNotMatch(SOURCE, /\beval\s*\(/);
  assert.doesNotMatch(SOURCE, /new\s+Function\s*\(/);
  assert.doesNotMatch(SOURCE, /\bsetInterval\s*\(/);
  assert.doesNotMatch(SOURCE, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
});

test('control wires highlight only through live refs and clears it with the snapshot', () => {
  assert.match(CONTROL_SOURCE, /request\.action === 'highlight_root'/);
  assert.match(CONTROL_SOURCE, /request\.action === 'highlight'/);
  assert.match(CONTROL_SOURCE, /request\.action === 'clear_highlights'/);
  assert.match(CONTROL_SOURCE, /refs\.get\(request\.ref\)/);
  assert.match(CONTROL_SOURCE, /refLabels\.get\(request\.ref\)/);
  assert.match(CONTROL_SOURCE, /labels\.set\(ref, label\)/);
  assert.match(CONTROL_SOURCE, /refLabels = labels/);
  assert.match(CONTROL_SOURCE, /observe\.highlight\(target,/);
  assert.match(CONTROL_SOURCE, /observe\.clearHighlights\(\)/);
  assert.match(CONTROL_SOURCE, /replace: true/);
  assert.match(CONTROL_SOURCE, /MutationObserver\(records =>/);
  assert.match(CONTROL_SOURCE, /ownsOverlay\(record\.target\)/);
  assert.match(CONTROL_SOURCE, /changed\.every\(node => ownsOverlay\(node\)\)/);
  const start = CONTROL_SOURCE.indexOf('function highlightTarget');
  const end = CONTROL_SOURCE.indexOf('function inspectElements');
  assert.ok(start >= 0 && end > start);
  const block = CONTROL_SOURCE.slice(start, end);
  assert.doesNotMatch(block, /request\.(?:label|rect|color|durationMs|throttleMs|options|phase|id)\b/);
  assert.doesNotMatch(block, /querySelector|aria-label|textContent|innerText|\.value\b/);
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
  assert.equal(shown.isolated, true);
  assert.equal(document.overlays.length, 1);
  const boxes = overlayBoxes(document);
  assert.equal(boxes.length, 1);
  const overlay = boxes[0]!;
  assert.equal(overlay.style.position, 'fixed');
  assert.equal(overlay.style.pointerEvents, 'none');
  assert.match(String(overlay.style.border ?? ''), /59, 130, 246/);
  assert.equal(document.comments, 0);
  assert.deepEqual(style, { color: 'red' });

  const throttled = observe.highlight(button, {
    document, durationMs: 100, throttleMs: 1000, color: 'accent', now: () => 1100,
  });
  assert.equal(throttled.reused, true);
  assert.equal(overlayBoxes(document).length, 1);

  assert.equal(observe.highlight(button, { document, durationMs: 5 }).status, 'not_executed');
  assert.equal(observe.highlight(button, { document, phase: 'later' }).status, 'not_executed');
  assert.equal(overlayBoxes(document).length, 1);

  const hidden = observe.highlight(button, { document, phase: 'hide', ref: shown.id });
  assert.equal(hidden.cleared, true);
  assert.equal(document.overlays.length, 0);
  assert.equal(overlayBoxes(document).length, 0);

  const again = observe.highlight(button, { document, durationMs: 100, now: () => 2000 });
  assert.equal(again.status, 'done');
  assert.equal(overlayBoxes(document).length, 1);
  clock.runAll();
  assert.equal(document.overlays.length, 0);
  assert.equal(overlayBoxes(document).length, 0);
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

test('CDP frame identity keeps the loader document distinct and never matches the CEF shape', () => {
  const observe = observation();
  const frame = {
    tabId: 'tab-abc-1', documentId: 'loader-1', frameId: 'frame-child-1',
    contextId: 12, epoch: 4,
  };
  assert.equal(observe.sameCdpFrameIdentity(frame, { ...frame }), true);
  assert.equal(observe.sameCdpFrameIdentity(frame, { ...frame, documentId: frame.frameId }), false,
    'a document id may never double as the frame id');
  for (const field of ['tabId', 'documentId', 'frameId', 'contextId', 'epoch']) {
    assert.equal(observe.sameCdpFrameIdentity(frame, { ...frame, [field]: `other-${field}` }), false);
    const missing = { ...frame } as Record<string, unknown>;
    delete missing[field];
    assert.equal(observe.sameCdpFrameIdentity(frame, missing), false);
  }

  const { document, body } = pageFixture();
  assert.equal(observe.tree(body, { document, identity: frame, current: { ...frame } }).status, 'done');
  assert.equal(observe.tree(body, {
    document, identity: frame, current: { ...frame, documentId: 'loader-2' },
  }).status, 'not_executed');

  const request = { requestId: 'req-2', frame };
  const response = { requestId: 'req-2', frame: { ...frame } };
  assert.equal(observe.frameRequestMatches(request, response), true);
  assert.equal(observe.frameRequestMatches(request, { ...response, requestId: 'req-3' }), false);
  assert.equal(observe.frameRequestMatches(request, {
    ...response, frame: { ...frame, documentId: 'loader-2' },
  }), false);

  const cef = {
    tabId: 'tab-abc-1', documentId: 'doc-1', frameId: 'frame-main',
    processId: 42, routingId: 7, epoch: 4,
  };
  const cefRequest = { requestId: 'req-4', identity: cef };
  assert.equal(observe.frameRequestMatches(cefRequest, {
    requestId: 'req-4', identity: { ...cef },
  }), true);
  assert.equal(observe.frameRequestMatches(cefRequest, {
    requestId: 'req-4', identity: { ...frame },
  }), false, 'a CDP-local reply must not satisfy a CEF identity request');
  assert.equal(observe.frameRequestMatches(request, {
    requestId: 'req-2', identity: { ...cef },
  }), false, 'a CEF identity reply must not satisfy a CDP-local request');
});

test('frame admission refuses unproven origin, visibility, depth and document identity', () => {
  const observe = observation();
  const frame = {
    frameId: 'frame-child-1', documentId: 'loader-1', status: 'committed',
    originKey: 'same', topOriginKey: 'same', depth: 1, visible: true, admitted: true,
  };
  assert.deepEqual(observe.admitFrameObservation(frame), { ok: true, depth: 1 });
  assert.equal(observe.admitFrameObservation({ ...frame, originKey: 'other' }).code, 'cross_origin');
  assert.equal(observe.admitFrameObservation({ ...frame, originKey: 'null' }).code, 'opaque_origin');
  assert.equal(observe.admitFrameObservation({ ...frame, opaqueOrigin: true }).code, 'opaque_origin');
  assert.equal(observe.admitFrameObservation({ ...frame, visible: false }).code, 'invisible');
  assert.equal(observe.admitFrameObservation({ ...frame, admitted: false }).code, 'invisible');
  assert.equal(observe.admitFrameObservation({ ...frame, closedShadow: true }).code, 'closed_shadow');
  assert.equal(observe.admitFrameObservation({ ...frame, status: 'provisional' }).code, 'unavailable');
  assert.equal(observe.admitFrameObservation({ ...frame, depth: 5 }).code, 'depth');
  assert.equal(observe.admitFrameObservation({ ...frame, documentId: 'frame-child-1' }).code,
    'unverified_identity');
  assert.equal(observe.admitFrameObservation({ ...frame, frameId: '' }).code, 'unavailable');

  const identity = {
    tabId: 'tab-abc-1', documentId: 'loader-1', frameId: 'frame-child-1',
    contextId: 12, epoch: 4,
  };
  assert.equal(observe.admitFrameObservation(frame, {
    identity, current: { ...identity, documentId: 'loader-2' },
  }).code, 'document_changed');
});

test('child frame observation reads only bounded redacted roles without refs or origins', () => {
  const observe = observation({
    redact: (value, secrets, limit) => {
      let text = value;
      for (const secret of secrets) text = text.replaceAll(secret, '[protected]');
      return text.slice(0, limit);
    },
  });
  const document = fakeDocument();
  const inside = fakeNode('button', { 'aria-label': 'Inside frame' }, { ownerDocument: document });
  const secret = fakeNode('button', { 'aria-label': 'child-secret-value' }, { ownerDocument: document });
  const host = fakeNode('x-card', {}, { ownerDocument: document });
  const openRoot: FakeShadowRoot = { mode: 'open', host, childNodes: [inside, secret] };
  host.shadowRoot = openRoot;
  inside.parent = host;
  inside.getRootNode = () => openRoot;
  const body = fakeNode('body', {}, { ownerDocument: document, childNodes: [host], children: [host] });
  const frame = {
    frameId: 'frame-child-1', documentId: 'loader-1', status: 'committed',
    originKey: 'same', topOriginKey: 'same', depth: 1, visible: true, admitted: true,
  };
  const result = observe.frameObservation(body, {
    document, frame, admitted: true, treeDepth: 2, secrets: ['child-secret-value'],
  });
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.match(String(result.text), /Inside frame/);
  assert.equal(result.roles?.some(role => role.role === 'button'), true);
  assert.doesNotMatch(JSON.stringify(result), /"ref"|http:\/\/|https:\/\/|child-secret-value/);
  assert.equal(result.capability, 'same-origin-local');

  assert.equal(observe.frameObservation(body, {
    document, frame: { ...frame, visible: false, admitted: false }, admitted: false,
  }).code, 'invisible');
  assert.equal(observe.frameObservation(body, {
    document, frame: { ...frame, closedShadow: true }, admitted: true,
  }).code, 'closed_shadow');

  const identity = {
    tabId: 'tab-abc-1', documentId: 'loader-1', frameId: 'frame-child-1',
    contextId: 12, epoch: 4,
  };
  assert.equal(observe.frameObservation(body, {
    document, frame, admitted: true, identity,
    current: { ...identity, frameId: 'frame-other' },
  }).code, 'document_changed');
});

test('child frame observation never publishes a file input ref or its metadata', () => {
  const observe = observation();
  const document = fakeDocument();
  const file = fakeNode('input', { type: 'file', 'aria-label': 'Child file' }, {
    ownerDocument: document, private: true,
  });
  const body = fakeNode('body', {}, {
    ownerDocument: document, childNodes: [file], children: [file],
  });
  const frame = {
    frameId: 'frame-child-1', documentId: 'loader-1', status: 'committed',
    originKey: 'same', topOriginKey: 'same', depth: 1, visible: true, admitted: true,
  };
  const result = observe.frameObservation(body, {
    document, frame, admitted: true, treeDepth: 2, secrets: [],
  });
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.doesNotMatch(JSON.stringify(result), /"ref"|"type":"file"|Child file|"multiple"/);
  assert.equal(result.roles?.some(role => role.name === 'Child file' || role.role === 'textbox'), false);
});

test('capabilities describe only explicit open shadow, local child frames and no raw or cross-origin claims', () => {
  const observe = observation();
  assert.deepEqual(observe.capabilities, {
    openShadow: 'explicit', childFrames: 'same-origin-local', frameInput: false,
    closedShadow: false, detachedTargets: false, crossOriginFrames: false,
    rawHtml: false, arbitrarySelectors: false,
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
  assert.equal(overlayBoxes(document).length, 6);
  assert.equal(document.overlays.length, 1);
  const cleared = observe.clearHighlights();
  assert.equal(cleared.cleared, 6);
  assert.equal(overlayBoxes(document).length, 0);
  assert.equal(document.overlays.length, 0);
});

test('highlight draws a closed-shadow legend from a live ref and redacted label only', () => {
  const observe = observation({ now: () => 5000 });
  const document = fakeDocument();
  const button = fakeNode('button', { 'aria-label': 'Page-authored secret' }, {
    ownerDocument: document,
    textContent: 'Page-authored secret',
  });
  const refs = new Map([['tab-a:0', button]]);

  const result = observe.highlight(null, {
    document, refs, ref: 'tab-a:0', label: 'Save', durationMs: 1000, throttleMs: 0, now: () => 5000,
  });
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(result.isolated, true);
  assert.equal(result.ref, 'tab-a:0');
  assert.equal(result.label, 'Save');
  assert.deepEqual(result.rect, { x: 10, y: 20, width: 30, height: 40 });
  assert.equal(JSON.stringify(result).includes('Page-authored secret'), false);

  const parts = overlayParts(document);
  assert.equal(parts.host?.shadowRoot?.mode, 'closed');
  assert.equal(parts.host?.attributes['data-threadbear-highlight'], '');
  assert.equal(button.getAttribute('data-threadbear-highlight'), null);
  assert.equal(parts.boxes.length, 1);
  assert.equal(parts.boxes[0]!.style.pointerEvents, 'none');
  assert.deepEqual(legendLines(document), ['tab-a:0  Save']);
  assert.equal(document.comments, 0);
  assert.equal(observe.ownsOverlay(parts.host), true);
  assert.equal(observe.ownsOverlay(parts.boxes[0]), true);
  assert.equal(observe.ownsOverlay(document.documentElement), false);
  observe.clearHighlights();
  // The removed host stays recognizable so the page's mutation observer does
  // not count its own overlay removal as a page change.
  assert.equal(observe.ownsOverlay(parts.host), true);
});

test('the overlay root accessor never adopts a page-created closed root', () => {
  const observe = observation({ now: () => 5200 });
  const document = fakeDocument();
  const button = fakeNode('button', {}, { ownerDocument: document });
  const refs = new Map([['tab-a:0', button]]);
  assert.equal(observe.overlayRoot(), null);

  assert.equal(observe.highlight(button, {
    document, refs, ref: 'tab-a:0', label: 'Save', durationMs: 1000, throttleMs: 0, now: () => 5200,
  }).status, 'done');
  const ours = document.overlays.filter(host => observe.ownsOverlay(host));
  assert.equal(ours.length, 1);
  const ownRoot = observe.overlayRoot();
  assert.equal(ownRoot, ours[0]!.shadowRoot);

  const spoof = document.createElement('div');
  spoof.setAttribute('data-threadbear-highlight', '');
  spoof.attachShadow!({ mode: 'closed' });
  document.documentElement.appendChild(spoof);
  assert.notEqual(observe.overlayRoot(), spoof.shadowRoot);
  assert.equal(observe.ownsOverlay(spoof), false);

  const replaced = observe.highlight(button, {
    document, refs, ref: 'tab-a:0', label: 'Save', durationMs: 1000, throttleMs: 0,
    replace: true, now: () => 5300,
  });
  assert.equal(replaced.status, 'done');
  const nextOurs = document.overlays.filter(host => observe.ownsOverlay(host));
  assert.equal(nextOurs.length, 1);
  assert.notEqual(observe.overlayRoot(), ownRoot);
  assert.equal(observe.overlayRoot(), nextOurs[0]!.shadowRoot);

  observe.clearHighlights();
  assert.equal(observe.overlayRoot(), null);
  assert.equal(observe.ownsOverlay(spoof), false);
});

test('highlight refuses stale, private and unverified references before painting', () => {
  const observe = observation();
  const document = fakeDocument();
  const publicButton = fakeNode('button', {}, { ownerDocument: document });
  const privateInput = fakeNode('input', { type: 'password', 'data-threadbear-ref': 'tab-a:1' }, {
    ownerDocument: document,
    private: true,
  });
  const hiddenButton = fakeNode('button', {}, { ownerDocument: document, visible: false });
  const refs = new Map([
    ['tab-a:0', publicButton],
    ['tab-a:1', privateInput],
    ['tab-a:2', hiddenButton],
  ]);

  assert.equal(observe.highlight(null, { document, refs, ref: 'tab-a:9' }).status, 'not_executed');
  assert.equal(observe.highlight(null, { document, refs, ref: 'tab-a:1' }).status, 'not_executed');
  assert.equal(observe.highlight(null, { document, refs, ref: 'tab-a:2' }).status, 'not_executed');
  assert.equal(observe.highlight(publicButton, { document, refs, ref: 'tab-a:1' }).status, 'not_executed');
  assert.equal(observe.highlight(publicButton, { document, ref: 'tab-a:0' }).status, 'not_executed');
  assert.equal(observe.highlight(null, { document, refs, ref: 'page-forged' }).status, 'not_executed');
  const privateLegend = observe.legend([
    { ref: 'tab-a:1', label: 'private' },
    { ref: 'tab-a:2', label: 'hidden' },
  ], { document, refs });
  assert.equal(privateLegend.status, 'done');
  assert.deepEqual(privateLegend.entries, []);
  assert.equal(document.overlays.length, 0);
});

test('bounded viewport highlights clip to the viewport and cap the legend label', () => {
  const observe = observation({ now: () => 6000 });
  const document = fakeDocument();
  const result = observe.highlight(null, {
    document,
    rect: { x: -50, y: -20, width: 500, height: 200 },
    label: 'x'.repeat(300),
    durationMs: 1000,
    throttleMs: 0,
    now: () => 6000,
  });
  assert.equal(result.status, 'done', result.reason ?? '');
  assert.equal(result.clipped, true);
  assert.deepEqual(result.rect, { x: 0, y: 0, width: 450, height: 180 });
  assert.equal(result.label?.length, 120);
  assert.equal(legendLines(document)[0]?.length, 120);

  assert.equal(observe.highlight(null, {
    document, rect: { x: 0, y: 0, width: 0, height: 10 },
  }).status, 'not_executed');
  assert.equal(observe.highlight(null, {
    document, rect: { x: Number.NaN, y: 0, width: 10, height: 10 },
  }).status, 'not_executed');
  assert.equal(observe.highlight(null, {
    document, rect: { x: 2000, y: 2000, width: 10, height: 10 },
  }).status, 'not_executed');
});

test('a replacement clears the old outline and the ref legend stays bounded', () => {
  const observe = observation({ now: () => 7000 });
  const document = fakeDocument();
  const nodes = Array.from({ length: 8 }, () => fakeNode('button', {}, { ownerDocument: document }));
  const refs = new Map(nodes.map((node, index) => [`tab-a:${index}`, node]));

  assert.equal(observe.highlight(nodes[0], {
    document, refs, ref: 'tab-a:0', label: 'Zero', durationMs: 1000, throttleMs: 0,
  }).status, 'done');
  assert.equal(observe.highlight(nodes[1], {
    document, refs, ref: 'tab-a:1', label: 'One', durationMs: 1000, throttleMs: 0,
  }).status, 'done');
  assert.equal(overlayBoxes(document).length, 2);
  assert.deepEqual(legendLines(document), ['tab-a:0  Zero', 'tab-a:1  One']);

  const replacement = observe.highlight(nodes[2], {
    document, refs, ref: 'tab-a:2', label: 'Two', durationMs: 1000, throttleMs: 0, replace: true,
  });
  assert.equal(replacement.status, 'done');
  assert.equal(overlayBoxes(document).length, 1);
  assert.deepEqual(legendLines(document), ['tab-a:2  Two']);

  const legend = observe.legend(nodes.map((_node, index) => ({
    ref: `tab-a:${index}`, label: `L${index}`,
  })), { document, refs });
  assert.equal(legend.status, 'done', legend.reason ?? '');
  assert.equal(legend.entries?.length, 6);
  assert.equal(legend.truncated, true);
  assert.equal(legendLines(document).length, 6);

  const cleared = observe.clearHighlights();
  assert.equal(cleared.cleared, 1);
  assert.equal(overlayBoxes(document).length, 0);
  assert.equal(legendLines(document).length, 0);
  assert.equal(document.overlays.length, 0);
});

test('highlight expires, resets on a new document and follows viewport resize', () => {
  const clock = fakeClock();
  const observe = observation({
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    now: () => 8000,
  });
  const document = fakeDocument();
  const button = fakeNode('button', {}, { ownerDocument: document });
  const refs = new Map([['tab-a:0', button]]);

  assert.equal(observe.highlight(button, {
    document, refs, ref: 'tab-a:0', durationMs: 1000, throttleMs: 0,
  }).status, 'done');
  document.defaultView.innerWidth = 400;
  document.defaultView.innerHeight = 300;
  document.defaultView.dispatch('resize');
  assert.equal(overlayBoxes(document)[0]!.style.width, '30px');

  observe.clearHighlights();
  const rectResult = observe.highlight(null, {
    document, rect: { x: 0, y: 0, width: 800, height: 200 },
    durationMs: 1000, throttleMs: 0,
  });
  assert.deepEqual(rectResult.rect, { x: 0, y: 0, width: 400, height: 200 });
  document.defaultView.innerWidth = 300;
  document.defaultView.dispatch('resize');
  assert.equal(overlayBoxes(document)[0]!.style.width, '300px');
  document.visibilityState = 'hidden';
  document.defaultView.dispatch('visibilitychange');
  document.visibilityState = 'visible';
  document.defaultView.dispatch('visibilitychange');
  assert.equal(overlayBoxes(document).length, 1);

  const next = fakeDocument();
  const nextButton = fakeNode('button', {}, { ownerDocument: next });
  const nextRefs = new Map([['tab-b:0', nextButton]]);
  assert.equal(observe.highlight(nextButton, {
    document: next, refs: nextRefs, ref: 'tab-b:0', durationMs: 1000, throttleMs: 0, now: () => 8100,
  }).status, 'done');
  assert.equal(document.overlays.length, 0);
  assert.equal(next.overlays.length, 1);
  clock.runAll();
  assert.equal(next.overlays.length, 0);
  assert.equal(clock.size(), 0);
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

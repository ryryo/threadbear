import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import type { GroupSettingsSnapshot } from '../../../src/bots/profile-panel/group-settings-port/group-settings.mjs';

// Local hook/tree fixture, following group-settings-port.test.ts. No CEF, network or disk state.
type Props = Record<string, unknown> & {
  onClick(): void;
  onBlur(): void;
  onChange(event: { target: { value: string } }): void;
};
type Node = { type: unknown; props: Props; children: unknown[] };
type Slot = { value?: unknown; deps?: unknown[]; cleanup?: () => void };
const isNode = (value: unknown): value is Node => typeof value === 'object' && value !== null &&
  'children' in value && Array.isArray(value.children) && 'props' in value;
let take: () => Slot;
let effects: (() => void)[];
const same = (a: unknown[] | undefined, b: unknown[] | undefined) => a && b && a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
function effect(run: () => (() => void) | undefined, deps?: unknown[]) {
  const slot = take();
  if (same(slot.deps, deps)) return;
  slot.deps = deps;
  effects.push(() => { slot.cleanup?.(); slot.cleanup = run(); });
}
function memo<T>(fn: () => T, deps: unknown[]) {
  const slot = take();
  if (!same(slot.deps, deps)) { slot.deps = deps; slot.value = fn(); }
  return slot.value as T;
}
const react = {
  Fragment: Symbol('fragment'),
  createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node =>
    ({ type, props: (props ?? {}) as Props, children: children.flat(Infinity) }),
  useState(initial: unknown) {
    const slot = take();
    if (!('value' in slot)) slot.value = typeof initial === 'function' ? initial() : initial;
    return [slot.value, (next: unknown) => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
  },
  useRef: (initial: unknown) => (take().value ??= { current: initial }),
  useEffect: effect, useLayoutEffect: effect, useMemo: memo,
  useCallback: <T,>(fn: T, deps: unknown[]) => memo(() => fn, deps),
  useId: () => 'fixture',
  useSyncExternalStore: (_sub: unknown, read: () => unknown) => read(),
};
const nodes = (tree: Node, match: (n: Node) => boolean): Node[] => [
  ...(match(tree) ? [tree] : []), ...tree.children.filter(isNode).flatMap(child => nodes(child, match)),
];
const text = (value: unknown): string => typeof value === 'string' ? value : isNode(value) ? value.children.map(text).join('') : '';
const tick = () => new Promise(resolve => setImmediate(resolve));

const savePath = '/api/group-settings/save';
const countPath = '/api/group-settings/memory-count';
type Body = { expectedRevision: number; changes: Record<string, unknown>; operationId: string };
type Call = [path: string, method: string, body: Body | Record<string, never>];
const bots = ['Chief', 'Writer', 'Tester', 'Helper'].map(name => ({ id: name.toLowerCase(), name }));
const initial: GroupSettingsSnapshot = {
  room: { id: 'r1', revision: 5, name: 'Ops', named: true, notice: 'Original notice', members: ['chief', 'writer', 'tester'],
    admin: 'writer', mode: 'admin', pinned: false, hidden: false },
  roster: { bots, byId: Object.fromEntries(bots.map(bot => [bot.id, bot])) }, adminOptional: true,
};

test('Group Settings sends only lease-scoped commands, retains a conflicted draft in Memory, and retries each lost reply once', async t => {
  const fixtureKey = 'threadbear.group-settings-host.test';
  Reflect.set(globalThis, Symbol.for(fixtureKey), { react, 'react-dom': { createPortal: (node: Node) => node } });
  Reflect.set(globalThis, 'window', { matchMedia: () => ({ matches: false }), addEventListener() {}, removeEventListener() {} });
  Reflect.set(globalThis, 'cancelAnimationFrame', () => {});
  const hook = registerHooks({ resolve(id, ctx, next) {
    const names = id === 'react' ? Object.keys(react) : id === 'react-dom' ? ['createPortal'] : undefined;
    if (!names) return next(id, ctx);
    const source = `export const { ${names.join(',')} } = globalThis[Symbol.for(${JSON.stringify(fixtureKey)})][${JSON.stringify(id)}];`;
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  } });
  const states = new Map<string, Slot[]>();
  const cleanup = (slots: Slot[]) => { for (const slot of slots) slot.cleanup?.(); };
  t.after(() => {
    for (const slots of states.values()) cleanup(slots);
    Reflect.deleteProperty(globalThis, 'window');
    Reflect.deleteProperty(globalThis, 'cancelAnimationFrame');
  });
  const { GroupSettingsHost } = await import(new URL('../../../src/bots/profile-panel/group-settings-port/group-settings-host.mjs', import.meta.url).href).finally(() => {
    hook.deregister();
    Reflect.deleteProperty(globalThis, Symbol.for(fixtureKey));
  });

  const calls: Call[] = [];
  const saves = () => calls.filter(([path]) => path === savePath);
  const counts = () => calls.filter(([path]) => path === countPath);
  const pinned = { ...initial, room: { ...initial.room, revision: 6, pinned: true } };
  const fresh = { ...pinned, room: { ...pinned.room, revision: 9, name: 'Owner renamed', hidden: true } };
  const views: unknown[] = [];
  const props = { initial, language: 'en',
    memoryActions: { async memoryView(id: string, flags: unknown) {
      views.push([id, flags]);
      return { entries: [], activeCount: 0, canAsk: false };
    } },
    async request(...call: Call) {
      calls.push(call);
      if (call[0] === countPath) return { count: counts().length === 1 ? 1 : 2 };
      assert.equal(call[0], savePath);
      switch (saves().length) {
        case 2: return { status: 'saved', snapshot: pinned };
        case 3: return { status: 'rejected', message: 'The Group changed.', snapshot: fresh };
        default: throw new TypeError('Network response lost');
      }
    },
  };

  function tree() {
    const seen = new Set<string>();
    effects = [];
    function expand(node: Node, path: string): Node {
      const { type, props: attrs, children } = node;
      if (typeof type === 'function') {
        const key = `${path}/${type.name}`;
        seen.add(key);
        const slots = states.get(key) ?? [];
        states.set(key, slots);
        let i = 0;
        take = () => slots[i++] ??= {};
        const rendered: unknown = type({ ...attrs, children: children.length === 1 ? children[0] : children });
        assert.ok(isNode(rendered), 'The fixture can expand an element with child nodes');
        return expand(rendered, key);
      }
      return { ...node, children: children.map((child, i) => isNode(child) ? expand(child, `${path}/${String(child.props.key ?? i)}`) : child) };
    }
    const root = expand(react.createElement(GroupSettingsHost, props), 'root');
    for (const [key, slots] of states) if (!seen.has(key)) { cleanup(slots); states.delete(key); }
    for (const run of effects) run();
    return root;
  }
  function one(match: (n: Node) => boolean, root = tree()) {
    const selected = nodes(root, match);
    assert.equal(selected.length, 1);
    return selected[0]!;
  }
  const label = (name: string) => one(n => n.props['aria-label'] === name);
  const field = () => label('Group notice').props;
  const manage = (name: string) => label(`Manage ${name}'s memory`);

  assert.match(text(manage('Ops')), /Loading/);
  await tick();
  assert.match(text(manage('Ops')), /1 entry/);
  assert.match(text(tree()), /Working folder settings are not available here/);
  assert.match(text(tree()), /Adding or removing members is not available here/);
  assert.match(text(tree()), /Shared permissions are not available here/);
  assert.equal(label('Working folder: Current folder unavailable').props.disabled, true);
  assert.equal(label('Remove Chief from the group').props.disabled, true);
  assert.equal(one(n => n.type === 'button' && text(n) === 'Add member').props.disabled, true);
  assert.ok(nodes(tree(), n => n.type === 'button' && text(n) === 'Make admin').every(n => !n.props.disabled));
  assert.equal(label('Group name').props.readOnly, false);

  label('Pin').props.onClick();
  await tick();
  assert.equal(label('Pin').props['aria-checked'], true);
  assert.equal(saves().length, 2);
  assert.deepEqual(saves()[0], saves()[1]);
  assert.deepEqual(saves()[0], [savePath, 'POST', { expectedRevision: 5, changes: { pinned: true }, operationId: (saves()[0]![2] as Body).operationId }]);
  assert.match((saves()[0]![2] as Body).operationId, /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i);

  field().onChange({ target: { value: 'My draft notice' } });
  field().onBlur();
  manage('Ops').props.onClick();
  await tick();
  assert.equal(saves().length, 3, 'a definite refusal is not a transport retry');
  assert.equal((saves()[2]![2] as Body).expectedRevision, 6);
  assert.equal(text(one(n => n.props.role === 'alert')), 'The Group changed.');
  assert.equal(label('Hide from sidebar').props['aria-checked'], true);
  assert.deepEqual(views, [], 'a click that waits for a refused save does not open Memory');

  manage('Owner renamed').props.onClick();
  const dialog = one(n => n.props.role === 'dialog');
  assert.equal(dialog.props['aria-label'], "Owner renamed's memory");
  const hidden = one(n => n.props.hidden === true);
  assert.equal(one(n => n.props['aria-label'] === 'Group notice', hidden).props.value, 'My draft notice');
  await tick();
  assert.deepEqual(views, [['r1', { summarize: true }]]);
  assert.match(text(tree()), /Nothing is saved for this group yet/);
  assert.deepEqual(counts(), [[countPath, 'POST', {}]]);
  label('Close memory').props.onClick();
  assert.equal(nodes(tree(), n => n.props.hidden === true || n.props.role === 'dialog').length, 0);
  assert.equal(field().value, 'My draft notice');
  await tick();
  assert.match(text(manage('Owner renamed')), /2 entries/);
  assert.deepEqual(counts(), [[countPath, 'POST', {}], [countPath, 'POST', {}]]);

  field().onBlur();
  label('Pin').props.onClick(); // Queued behind the retry, not safe to send if still unconfirmed.
  await tick();
  assert.equal(saves().length, 5);
  assert.deepEqual(saves()[3], saves()[4]);
  const retry = saves()[3]![2] as Body;
  assert.deepEqual(saves()[3], [savePath, 'POST', { expectedRevision: 9, changes: { notice: 'My draft notice' }, operationId: retry.operationId }]);
  assert.notEqual(retry.operationId, (saves()[2]![2] as Body).operationId, 'a new explicit edit after a definite refusal has a new operation');
  assert.equal(field().value, 'My draft notice');
  assert.equal(field().readOnly, true);
  assert.equal(label('Pin').props.disabled, true);
  assert.match(text(one(n => n.props.role === 'alert')), /Reopen group settings/);
  field().onBlur();
  await tick();
  assert.equal(saves().length, 5, 'an unknown result blocks all further writes in this mount');
});

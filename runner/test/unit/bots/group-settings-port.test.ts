// Group fixture follows DS-Bot d104d9ca test/group-status.test.js (Ops, Chief, Writer),
// test/groups.test.js (explicit @mentions), and test/work-dir.test.js (set and clear).
// Hook fixture adapted from DS-Bot test/model-menu-inline.test.js, Apache-2.0.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test, type TestContext } from 'node:test';

type Node = { type: any; props: Record<string, any>; children: any[] };
type Slot = { value?: any; deps?: unknown[]; cleanup?: any };
let frame: { take: () => Slot; effects: (() => void)[] };
const effect = (run: () => unknown, deps?: unknown[]) => {
  const slot = frame.take();
  if (deps && slot.deps?.length === deps.length && deps.every((x, i) => Object.is(x, slot.deps?.[i]))) return;
  slot.deps = deps;
  frame.effects.push(() => { slot.cleanup?.(); slot.cleanup = run(); });
};
const react = {
  Fragment: Symbol('fragment'),
  createElement: (type: unknown, props: Node['props'] | null, ...children: any[]): Node => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState(initial: any) {
    const slot = frame.take();
    if (!('value' in slot)) slot.value = typeof initial === 'function' ? initial() : initial;
    return [slot.value, (next: any) => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
  },
  useRef: (initial: any) => (frame.take().value ??= { current: initial }),
  useEffect: effect, useLayoutEffect: effect,
  useCallback: (fn: unknown) => fn,
  useId: () => 'fixture',
  useMemo: (fn: () => unknown) => fn(),
  useSyncExternalStore: (_sub: unknown, read: () => unknown) => read(),
};
const fixtureKey = Symbol.for('threadbear.group-settings-port.fixture');
Reflect.set(globalThis, fixtureKey, { react, 'react-dom': { createPortal: (node: Node) => node } });
const listeners = new Map<string, Set<(event: any) => void>>();
const document = { body: {}, activeElement: null };
const window = {
  innerWidth: 640, innerHeight: 480, matchMedia: () => ({ matches: false }),
  addEventListener(name: string, fn: (event: any) => void) {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)!.add(fn);
  },
  removeEventListener(name: string, fn: (event: any) => void) { listeners.get(name)?.delete(fn); },
};
Reflect.set(globalThis, 'window', window);
Reflect.set(globalThis, 'document', document);
Reflect.set(globalThis, 'cancelAnimationFrame', () => {});
after(() => { for (const name of ['window', 'document', 'cancelAnimationFrame']) Reflect.deleteProperty(globalThis, name); });
const hook = registerHooks({ resolve(id, ctx, next) {
  const names = id === 'react' ? Object.keys(react) : id === 'react-dom' ? ['createPortal'] : undefined;
  if (!names) return next(id, ctx);
  const source = `export const { ${names.join(',')} } = globalThis[Symbol.for('threadbear.group-settings-port.fixture')][${JSON.stringify(id)}];`;
  return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
} });
const { GroupSettingsPanel, GROUP_SETTINGS_CSS } = await import('../../../src/bots/profile-panel/group-settings-port/group-settings.mjs').finally(() => {
  hook.deregister();
  Reflect.deleteProperty(globalThis, fixtureKey);
});

const nodes = (tree: any, match: (n: Node) => boolean): Node[] => Array.isArray(tree) ? tree.flatMap(n => nodes(n, match)) :
  tree?.children ? [...(match(tree) ? [tree] : []), ...nodes(tree.children, match)] : [];
const text = (x: any): string => typeof x === 'string' ? x : x?.children?.map(text).join('') ?? '';
const label = (tree: Node, value: string) => nodes(tree, n => n.props['aria-label'] === value)[0]!;
const button = (tree: Node, value: string) => nodes(tree, n => n.type === 'button' && text(n) === value)[0]!;
const byRole = (tree: Node, value: string) => nodes(tree, n => n.props.role === value)[0];
const klass = (tree: Node, value: string) => nodes(tree, n => n.props.className?.split(' ').includes(value))[0]!;
const status = (tree: Node) => text(byRole(tree, 'status'));
const tick = () => new Promise(resolve => setImmediate(resolve));

// Render the actual handlers, including the nested field and folder menu. The
// fake framework does not assert React scheduling, DOM focus order or layout.
function mount(t: TestContext, props: any) {
  const states = new Map<string, { type: any; slots: Slot[] }>();
  const refs = new Map<string, any>();
  let live = true;
  function close() {
    if (!live) return;
    live = false;
    for (const { slots } of states.values()) for (const slot of slots) slot.cleanup?.();
  }
  t.after(close);
  return { close, get tree() {
    assert.ok(live);
    const seen = new Set<string>();
    const effects: (() => void)[] = [];
    const expand = (node: any, path: string): any => {
      if (!node?.children) return node;
      const { type, props, children } = node as Node;
      if (typeof type === 'function') {
        seen.add(path);
        if (states.get(path)?.type !== type) {
          for (const slot of states.get(path)?.slots ?? []) slot.cleanup?.();
          states.set(path, { type, slots: [] });
        }
        const { slots } = states.get(path)!;
        let i = 0;
        frame = { take: () => slots[i++] ??= {}, effects };
        return expand(type({ ...props, children: children.length === 1 ? children[0] : children }), `${path}/${type.name}`);
      }
      if (props.ref) {
        if (!refs.has(path)) refs.set(path, {
          getBoundingClientRect: () => ({ top: 50, bottom: 80, left: 190, right: 330, width: 140 }),
          focus() {}, contains: () => false, dataset: {}, style: {},
          blur: () => props.onBlur?.(), querySelector: () => null, querySelectorAll: () => [],
        });
        props.ref.current = refs.get(path);
        props.ref.current.blur = () => props.onBlur?.();
      }
      return { type, props, children: children.map((child, index) => expand(child, `${path}/${child?.props?.key ?? index}`)) };
    };
    const result = expand(react.createElement(GroupSettingsPanel, props), 'root');
    for (const [path, { slots }] of states) if (!seen.has(path)) {
      for (const slot of slots) slot.cleanup?.();
      states.delete(path);
    }
    for (const run of effects) run();
    return result as Node;
  } };
}

const bots = [{ id: 'a', name: 'Chief' }, { id: 'b', name: 'Writer' }, { id: 'c', name: 'Tester' }];
const roster = { bots, byId: Object.fromEntries(bots.map(bot => [bot.id, bot])), mainBotIds: ['a'] };
const seed = { room: { id: 'r1', revision: 5, name: 'Ops', named: true, notice: 'Original notice', members: ['a', 'b'], admin: 'b', mode: 'admin', folder: null, pinned: false, hidden: false }, roster, adminOptional: true };
const field = (tree: Node) => label(tree, 'Group notice');
function enter(node: Node, key = 'Enter', composing = false) {
  node.props.onKeyDown({ key, keyCode: composing ? 229 : 0, nativeEvent: { isComposing: composing }, currentTarget: node.props.ref.current, preventDefault() {}, stopPropagation() {} });
}
function host(start: any = seed) {
  let saved = structuredClone(start);
  const calls: any[] = [];
  const actions = {
    async save(command: any) {
      calls.push(command);
      assert.equal(command.expectedRevision, saved.room.revision);
      const { folderRef, add, remove, ...changes } = command.changes;
      const old = saved.room;
      const members = [...new Set([...old.members, ...add ?? []])].filter(id => !remove?.includes(id));
      saved = { ...saved, room: { ...old, ...changes, members, revision: old.revision + 1,
        ...(Object.hasOwn(command.changes, 'folderRef') && { folder: folderRef === null ? null : { ref: folderRef, label: 'Shared Docs' } }),
        ...(changes.name === '' && { name: 'You, Chief, Writer', named: false }),
      } };
      return { status: 'saved', snapshot: structuredClone(saved) };
    },
  };
  return { actions, calls, snapshot: () => structuredClone(saved) };
}

test('Group Notice: blur, multiline Enter and IME, failure retains draft, retry commits, Escape restores', async t => {
  const db = host();
  const deferred = Promise.withResolvers<any>();
  const requests: unknown[] = [];
  const save = (command: any) => { requests.push(command); return requests.length === 1 ? deferred.promise : db.actions.save(command); };
  const pane = mount(t, { initial: seed, actions: { save } });
  assert.equal(klass(pane.tree, 'bt-bs-sub').children[0], '2 members · Admin Writer');
  assert.equal(field(pane.tree).type, 'textarea');
  field(pane.tree).props.onChange({ target: { value: '  共有手順\n第二行  ' } });
  enter(field(pane.tree), 'Enter', true);
  enter(field(pane.tree));
  assert.equal(requests.length, 0);
  field(pane.tree).props.onBlur();
  field(pane.tree).props.onBlur();
  await tick();
  assert.deepEqual(requests, [{ expectedRevision: 5, changes: { notice: '共有手順\n第二行' } }]);
  assert.equal(status(pane.tree), 'Saving…');
  deferred.resolve({ status: 'rejected', message: 'Could not save the notice.' });
  await tick();
  assert.equal(text(byRole(pane.tree, 'alert')), 'Could not save the notice.');
  assert.equal(field(pane.tree).props.value, '  共有手順\n第二行  ');
  assert.equal(db.snapshot().room.notice, 'Original notice');
  field(pane.tree).props.onBlur();
  await tick();
  assert.equal(field(pane.tree).props.value, '共有手順\n第二行');
  field(pane.tree).props.onChange({ target: { value: 'discard me' } });
  enter(field(pane.tree), 'Escape');
  assert.equal(field(pane.tree).props.value, '共有手順\n第二行');
  assert.equal(requests.length, 2);
  const reopened = mount(t, { initial: db.snapshot(), actions: db.actions });
  assert.equal(field(reopened.tree).props.value, '共有手順\n第二行');
});

test('old accepted save cannot clear a newer edit; a conflict refreshes without replay and keeps the draft', async t => {
  const slow = Promise.withResolvers<any>();
  const seen: any[] = [];
  const fresh = { ...seed, room: { ...seed.room, revision: 9, notice: 'Another writer', hidden: true } };
  const db = host(fresh);
  const save = (command: any) => {
    seen.push(command);
    if (seen.length === 1) return slow.promise;
    if (seen.length === 2) return { status: 'rejected', message: 'The Group changed.', snapshot: fresh };
    return db.actions.save(command);
  };
  const view = mount(t, { initial: seed, actions: { save } });
  field(view.tree).props.onChange({ target: { value: 'first' } });
  field(view.tree).props.onBlur();
  await tick();
  field(view.tree).props.onChange({ target: { value: 'second' } });
  field(view.tree).props.onBlur();
  slow.resolve({ status: 'saved', snapshot: { ...seed, room: { ...seed.room, revision: 6, notice: 'first' } } });
  await tick();
  assert.deepEqual(seen, [{ expectedRevision: 5, changes: { notice: 'first' } }, { expectedRevision: 6, changes: { notice: 'second' } }]);
  assert.equal(field(view.tree).props.value, 'second');
  assert.equal(text(byRole(view.tree, 'alert')), 'The Group changed.');
  assert.equal(label(view.tree, 'Hide from sidebar').props['aria-checked'], true);
  field(view.tree).props.onBlur();
  await tick();
  assert.deepEqual(seen[2], { expectedRevision: 9, changes: { notice: 'second' } });
  assert.equal(db.snapshot().room.notice, 'second');
});

test('admin choice, removal and no-admin reply mode never choose a replacement client-side', async t => {
  const db = host();
  const view = mount(t, { initial: seed, actions: db.actions });
  button(view.tree, 'Make admin').props.onClick();
  await tick();
  assert.equal(text(klass(view.tree, 'bt-bs-sub')), '2 members · Admin Chief');
  button(view.tree, 'Unset').props.onClick();
  await tick();
  assert.equal(text(klass(view.tree, 'bt-bs-sub')), '2 members · No admin');
  assert.equal(button(view.tree, 'Everyone').props['aria-pressed'], true);
  assert.equal(button(view.tree, 'Admin leads').props.disabled, true);
  assert.match(text(view.tree), /@mentions always pick who answers/);
  assert.deepEqual(db.calls.map(x => x.changes), [{ admin: 'a' }, { admin: null }]);
  assert.equal(db.snapshot().room.mode, 'admin');
  const reopened = mount(t, { initial: db.snapshot(), actions: db.actions });
  assert.equal(button(reopened.tree, 'Admin leads').props.disabled, true);
  assert.equal(nodes(reopened.tree, n => n.type === 'button' && text(n) === 'Make admin').length, 2);

  const required = mount(t, { initial: { ...seed, adminOptional: false }, actions: { save: () => assert.fail('mandatory admin must not write a replacement or null') } });
  assert.equal(button(required.tree, 'Unset').props.disabled, true);
  assert.match(text(required.tree), /This Runner requires a group admin/);
  assert.equal(text(klass(required.tree, 'bt-bs-sub')), '2 members · Admin Writer');
});

test('folder list only offers scoped references, refreshes, and clearing restores the per-Bot default', async t => {
  const db = host();
  let read = 0;
  const actions = { ...db.actions, folders() {
    read += 1;
    return [{ ref: 'approved_docs', label: 'Shared Docs', path: '/synthetic/do-not-display' },
      { ref: '/hidden/root', label: 'bad ref' }, { ref: 'bad_label', label: 'C:\\hidden\\root' }];
  } };
  const pane = mount(t, { initial: seed, actions });
  const open = async (named: string) => {
    label(pane.tree, `Working folder: ${named}`).props.onClick();
    void pane.tree; // Commit the anchor layout effect before looking for the portal.
    await tick();
  };
  await open("Each Bot's own folder");
  const items = () => nodes(pane.tree, n => n.props.role === 'menuitemradio');
  assert.deepEqual(items().map(n => [text(n), n.props['aria-checked']]), [["Each Bot's own folder", true], ['Shared Docs', false]]);
  assert.doesNotMatch(JSON.stringify(pane.tree), /synthetic|hidden[\\/]|Enter a path|Browse folders|Choose a folder/);
  items()[1]!.props.onClick();
  await tick();
  assert.equal(db.snapshot().room.folder.ref, 'approved_docs');
  assert.equal(label(pane.tree, 'Working folder: Shared Docs').props['aria-expanded'], false);
  await open('Shared Docs');
  assert.equal(items()[1]!.props['aria-checked'], true);
  items()[0]!.props.onClick();
  await tick();
  assert.equal(read, 2);
  assert.deepEqual(db.calls.map(x => x.changes), [{ folderRef: 'approved_docs' }, { folderRef: null }]);
  assert.equal(db.snapshot().room.folder, null);
  const reopened = mount(t, { initial: db.snapshot(), actions });
  assert.ok(label(reopened.tree, "Working folder: Each Bot's own folder"));
});

test('Pin and Hide preserve independent values across saving, refusal and reread', async t => {
  const db = host();
  const refused = Promise.withResolvers<any>();
  let hide = 0;
  const save = (command: any) => command.changes.hidden === true && ++hide === 1 ? refused.promise : db.actions.save(command);
  const pane = mount(t, { initial: seed, actions: { save } });
  label(pane.tree, 'Pin').props.onClick();
  await tick();
  assert.equal(label(pane.tree, 'Pin').props['aria-checked'], true);
  label(pane.tree, 'Hide from sidebar').props.onClick();
  await tick();
  assert.equal(label(pane.tree, 'Hide from sidebar').props.disabled, true);
  refused.resolve({ status: 'rejected', message: 'Try Hide again.' });
  await tick();
  assert.equal(label(pane.tree, 'Pin').props['aria-checked'], true);
  assert.equal(label(pane.tree, 'Hide from sidebar').props['aria-checked'], false);
  assert.equal(text(byRole(pane.tree, 'alert')), 'Try Hide again.');
  label(pane.tree, 'Hide from sidebar').props.onClick();
  await tick();
  label(pane.tree, 'Pin').props.onClick();
  await tick();
  assert.deepEqual(db.calls.map(x => x.changes), [{ pinned: true }, { hidden: true }, { pinned: false }]);
  const reopened = mount(t, { initial: db.snapshot(), actions: db.actions });
  assert.equal(label(reopened.tree, 'Pin').props['aria-checked'], false);
  assert.equal(label(reopened.tree, 'Hide from sidebar').props['aria-checked'], true);
});

test('Group Memory follows Manage, waits for an inline blur, and reopens the same scoped Group', async t => {
  const pending = Promise.withResolvers<any>();
  const opened: unknown[] = [];
  const db = host();
  const first = { ...db.actions, save: () => pending.promise, memoryCount: async () => 2, openMemory: async (...args: unknown[]) => { opened.push(args); } };
  const pane = mount(t, { initial: seed, actions: first });
  const manage = () => label(pane.tree, "Manage Ops's memory");
  assert.match(text(manage()), /Loading…Manage/);
  await tick();
  assert.match(text(manage()), /2 entriesManage/);
  field(pane.tree).props.onChange({ target: { value: 'Keep this draft' } });
  field(pane.tree).props.onBlur();
  manage().props.onClick();
  await tick();
  assert.deepEqual(opened, []);
  pending.resolve({ status: 'rejected', message: 'Cannot save.' });
  await tick();
  assert.deepEqual(opened, []);
  assert.equal(field(pane.tree).props.value, 'Keep this draft');
  manage().props.onClick();
  await tick();
  assert.deepEqual(opened, [[]]); // The adapter is already bound; no alternate owner ID or scope crosses the call.
  assert.equal(field(pane.tree).props.value, 'Keep this draft');
});

test('Group settings retain original card order and member/archive actions', async t => {
  const db = host();
  const operations: any[] = [];
  const pane = mount(t, { initial: seed, actions: { ...db.actions,
    openMember: (id: string) => { operations.push(['chat', id]); },
    archive: (request: any) => { operations.push(['archive', request]); return { status: 'archived' }; },
    onArchived: () => { operations.push(['close']); },
  } });
  assert.deepEqual(nodes(pane.tree, n => n.type === 'h3').map(text), ['Profile', 'Who answers', 'Working folder', 'Members · 2', 'Sidebar', 'Manage']);
  label(pane.tree, "Open Writer's chat").props.onClick();
  await tick();
  button(pane.tree, 'Add member').props.onClick();
  button(pane.tree, 'TesterAdd').props.onClick();
  await tick();
  label(pane.tree, 'Remove Tester from the group').props.onClick();
  await tick();
  const name = () => label(pane.tree, 'Group name');
  name().props.onChange({ target: { value: '' } });
  enter(name());
  await tick();
  assert.equal(text(klass(pane.tree, 'bt-bs-name')), 'You, Chief, Writer');
  assert.equal(name().props.value, '');
  assert.deepEqual(db.calls.map(x => x.changes), [{ add: ['c'] }, { remove: ['c'] }, { name: '' }]);
  klass(pane.tree, 'bt-bs-danger').props.onClick();
  assert.match(text(klass(pane.tree, 'bt-bs-danger')), /Delete You, Chief, Writer\?/);
  assert.deepEqual(operations, [['chat', 'b']]);
  klass(pane.tree, 'bt-bs-danger').props.onClick();
  await tick();
  assert.deepEqual(operations, [['chat', 'b'], ['archive', { expectedRevision: 8 }], ['close']]);
  assert.match(GROUP_SETTINGS_CSS, /\.bt-gs-who\{flex:1/);
  assert.match(GROUP_SETTINGS_CSS, /\.bt-mem-row-copy\{flex:1/);
});

test('an uncertain result keeps the draft and stops queued changes until the Group is reopened', async t => {
  const pending = Promise.withResolvers<any>();
  const commands: any[] = [];
  const actions = { save: (command: any) => { commands.push(command); return pending.promise; } };
  const pane = mount(t, { initial: seed, actions });
  field(pane.tree).props.onChange({ target: { value: 'not confirmed' } });
  field(pane.tree).props.onBlur();
  label(pane.tree, 'Pin').props.onClick();
  pending.reject(new Error('Server did not answer'));
  await tick();
  assert.deepEqual(commands, [{ expectedRevision: 5, changes: { notice: 'not confirmed' } }]);
  assert.equal(field(pane.tree).props.value, 'not confirmed');
  assert.equal(field(pane.tree).props.readOnly, true);
  assert.equal(label(pane.tree, 'Pin').props.disabled, true);
  assert.match(text(byRole(pane.tree, 'alert')), /Reopen group settings/);
});

test('closing the Group before its save replies does not send pending writes or navigate', async t => {
  const pending = Promise.withResolvers<any>();
  const calls: any[] = [];
  const actions = {
    save: (command: any) => { calls.push(command); return pending.promise; },
    openMemory: () => { calls.push('open'); },
  };
  const pane = mount(t, { initial: seed, actions });
  field(pane.tree).props.onChange({ target: { value: 'in flight' } });
  field(pane.tree).props.onBlur();
  await tick();
  label(pane.tree, 'Hide from sidebar').props.onClick();
  label(pane.tree, "Manage Ops's memory").props.onClick();
  pane.close();
  pending.resolve({ status: 'saved', snapshot: { ...seed, room: { ...seed.room, revision: 6, notice: 'in flight' } } });
  await tick();
  assert.deepEqual(calls, [{ expectedRevision: 5, changes: { notice: 'in flight' } }]);
});

test('Japanese labels and a non-projectable saved folder do not imply the default', async t => {
  const scoped = { ...seed, room: { ...seed.room, folder: undefined } };
  const db = host(scoped);
  const pane = mount(t, { initial: scoped, language: 'ja', actions: { ...db.actions, folders: () => [] } });
  assert.ok(label(pane.tree, 'グループアナウンス'));
  label(pane.tree, '作業フォルダ: 現在のフォルダを表示できません').props.onClick();
  void pane.tree;
  await tick();
  const row = button(pane.tree, '各 Bot の個別フォルダ');
  assert.equal(row.props['aria-checked'], false);
  row.props.onClick();
  await tick();
  assert.deepEqual(db.calls.map(x => x.changes), [{ folderRef: null }]);
  assert.ok(label(pane.tree, '作業フォルダ: 各 Bot の個別フォルダ'));
});

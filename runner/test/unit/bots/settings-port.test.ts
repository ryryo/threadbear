// Hook fixture adapted from DS-Bot d104d9ca test/model-menu-inline.test.js
// (Apache-2.0; see third_party/dsbot/LICENSE and NOTICE). Threadbear tests the
// actual imported menu without a browser, a bundle, or any live services.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { after, test } from 'node:test';
import type {
  BotExecutionCardsProps, ExecutionBot, ExecutionCommand, ExecutionModel, ExecutionRoster,
} from '../../../src/bots/profile-panel/settings-port/settings-port.mjs';

/* The fixtures stand in for React/DOM only; no settings or model logic is mocked. */
type Node = { type: any; props: Record<string, any>; children: any[] };
type Slot = { value?: any; ref?: { current: any }; deps?: readonly unknown[]; cleanup?: (() => void) | void };
let render: { take: () => Slot; effects: (() => void)[] };
const effect = (run: () => Slot['cleanup'], deps?: readonly unknown[]) => {
  const entry = render.take();
  if (deps && entry.deps?.length === deps.length && deps.every((dep, i) => Object.is(dep, entry.deps?.[i]))) return;
  entry.deps = deps;
  render.effects.push(() => { entry.cleanup?.(); entry.cleanup = run(); });
};
const react = {
  Fragment: Symbol('fragment'),
  createElement: (type: any, props: Node['props'] | null, ...children: any[]): Node =>
    ({ type, props: props ?? {}, children: children.flat(Infinity) }),
  useState(initial: any) {
    const entry = render.take();
    if (!('value' in entry)) entry.value = typeof initial === 'function' ? initial() : initial;
    return [entry.value, (next: any) => { entry.value = typeof next === 'function' ? next(entry.value) : next; }];
  },
  useRef: (initial: any) => (render.take().ref ??= { current: initial }),
  useEffect: effect, useLayoutEffect: effect,
  useCallback: (fn: unknown) => fn, useMemo: (make: () => unknown) => make(), useId: () => 'fixture',
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
};
const document = { activeElement: null as unknown, body: {} };
const listeners = new Map<string, Set<(event: any) => void>>();
const window = {
  innerWidth: 640, innerHeight: 480, matchMedia: () => ({ matches: false }),
  addEventListener(name: string, fn: (event: any) => void) {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)?.add(fn);
  },
  removeEventListener(name: string, fn: (event: any) => void) { listeners.get(name)?.delete(fn); },
};
const fixtureKey = 'threadbear.settings-port.test.platform';
const fixture = Symbol.for(fixtureKey);
Reflect.set(globalThis, fixture, { react, 'react-dom': { createPortal: (node: Node) => node } });
Reflect.set(globalThis, 'window', window);
Reflect.set(globalThis, 'document', document);
after(() => {
  for (const key of [fixture, 'window', 'document']) Reflect.deleteProperty(globalThis, key);
});
const hook = registerHooks({
  resolve(specifier, context, next) {
    const names = specifier === 'react' ? Object.keys(react) : specifier === 'react-dom' ? ['createPortal'] : undefined;
    if (!names) return next(specifier, context);
    const contents = `export const { ${names.join(',')} } = globalThis[Symbol.for(${JSON.stringify(fixtureKey)})][${JSON.stringify(specifier)}];`;
    return { url: `data:text/javascript,${encodeURIComponent(contents)}`, shortCircuit: true };
  },
});
const { BotExecutionCards } = await import('../../../src/bots/profile-panel/settings-port/settings-port.mjs').finally(() => {
  hook.deregister();
  Reflect.deleteProperty(globalThis, fixture);
});

const nodes = (value: Node | Node[] | null, match: (node: Node) => boolean): Node[] => {
  if (Array.isArray(value)) return value.flatMap(node => nodes(node, match));
  if (!value || typeof value !== 'object') return [];
  return [...(match(value) ? [value] : []), ...nodes(value.children, match)];
};
const text = (node: Node): string => node.children.map(child => typeof child === 'string' ? child : child?.children ? text(child) : '').join('');
const by = (tree: Node, key: string, value: unknown) => nodes(tree, node => node.props[key] === value)[0];
const button = (tree: Node, label: string) => nodes(tree, node => node.type === 'button' && text(node) === label)[0];
const settle = () => new Promise(resolve => setImmediate(resolve));
const keys = (key: string) => ({ key, preventDefault() {}, stopPropagation() {} });
function mount<Props>(component: (props: Props) => Node, initial: Props, t: { after: (fn: () => void) => void }) {
  const slots: Slot[] = [];
  let props = initial;
  t.after(() => { for (const entry of slots) entry.cleanup?.(); });
  return {
    get tree() {
      let index = 0;
      render = { take: () => slots[index++] ??= {}, effects: [] };
      const tree = component(props);
      for (const run of render.effects) run();
      return tree;
    },
    rerender(next: Props) { props = next; },
  };
}

const codex = 'local-acp-codex-cli-000000000000000000000001';
const second = 'local-acp-codex-cli-000000000000000000000002';
const thinking = { efforts: [{ id: 'low', name: 'Low' }, { id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultEffort: 'low' } satisfies ExecutionModel['reasoning'];
const roster = {
  generation: 'catalog-1', defaultModel: 'cloud/flash', prefs: { defaultBotModel: 'cloud/pro' },
  rooms: [{ members: ['writer'] }, { members: ['writer', 'other'] }, { members: ['other'] }],
  agents: [{ route: codex, name: 'Codex One', signedIn: true }, { route: second, name: 'Codex Two', signedIn: false }],
  models: [
    { ref: 'cloud/flash', provider: 'cloud', name: 'Flash', providerName: 'Hosted', reasoning: thinking },
    { ref: 'cloud/pro', provider: 'cloud', name: 'Pro', providerName: 'Hosted', reasoning: { efforts: [] } },
    { ref: 'relay/flash', provider: 'relay', name: 'Relay Flash', providerName: 'Hosted' },
    { ref: `${codex}/default`, id: 'default', provider: codex, name: 'CLI default', providerName: 'Codex One' },
    { ref: `${second}/default`, id: 'default', provider: second, name: 'CLI default', providerName: 'Codex Two' },
  ],
} satisfies ExecutionRoster;
const bot = { id: 'writer', name: '校正者', revision: 5, model: 'cloud/flash', appliedModel: 'cloud/flash', effort: 'low', private: true, capabilities: ['mcp'] } satisfies ExecutionBot;
const Card: BotExecutionCardsProps['Card'] = ({ title, children }) => react.createElement('section', { title }, children);
const noSave = () => { assert.fail('unexpected save'); };
const propsFor = (extra: Partial<BotExecutionCardsProps> = {}): BotExecutionCardsProps => ({ bot, roster, Card, actions: { save: noSave }, ...extra });
// The hook fixture, not the public API, supplies the extra `children` field used by the tree walker.
const renderCards = (props: BotExecutionCardsProps): Node => BotExecutionCards(props) as Node;
const modelMenu = (tree: Node) => nodes(tree, node => node.type?.name === 'ModelMenu')[0];
const runMode = (tree: Node) => nodes(tree, node => node.type?.name === 'RunModeCard')[0];
function openModel(entry: Node, t: Parameters<typeof mount>[2]) {
  const popup = entry.type(entry.props);
  const view = mount(popup.type, popup.props, t);
  const trigger = () => by(view.tree, 'className', 'bt-model-trigger');
  trigger().props.ref.current = { getBoundingClientRect: () => ({ top: 50, bottom: 90, right: 330, width: 160 }), focus() {} };
  trigger().props.onClick();
  void view.tree;
  assert.equal(trigger().props['aria-expanded'], true);
  return { view, trigger };
}

// BotSettingsForm's four hint branches and its refresh on opening the settings.
test('model hint distinguishes unset, unknown, missing, applied and next message', t => {
  const refreshed: string[] = [];
  const initial = propsFor({ actions: { save: noSave, refreshModels: () => { refreshed.push('open'); } } });
  const cards = mount(renderCards, initial, t);
  const hint = () => text(nodes(cards.tree, n => n.props.className === 'bt-set-hint').at(-1)!);
  assert.equal(hint(), 'Every message of this Bot runs on it.');
  assert.deepEqual(refreshed, ['open']);
  cards.rerender({ ...initial, bot: { ...bot, model: 'old/provider/model' } });
  assert.equal(hint(), 'This model is not available now. Pick another one.');
  cards.rerender({ ...initial, roster: { ...roster, models: [] }, bot: { ...bot, model: 'old/provider/model' } });
  assert.equal(hint(), 'Applies from the next message.');
  cards.rerender({ ...initial, bot: { ...bot, model: undefined, appliedModel: undefined } });
  assert.equal(hint(), 'Pick the model this Bot runs on.');
  assert.deepEqual(refreshed, ['open']);
});

test('Runs on can browse other routes without offering a save or a handoff', t => {
  const cards = mount(renderCards, propsFor(), t);
  const component = runMode(cards.tree);
  const run = mount(component.type, component.props, t);
  button(run.tree, 'View other routes').props.onClick();
  assert.match(text(by(run.tree, 'role', 'note')), /cannot switch to another CLI or login/);
  by(run.tree, 'title', 'Codex Two').props.onClick();
  assert.equal(by(run.tree, 'title', 'Codex Two').props['aria-pressed'], true);
  assert.equal(button(run.tree, 'Change and start a new part'), undefined);
  assert.doesNotMatch(text(run.tree), /new part|handoff/);
  button(run.tree, 'Close').props.onClick();
  assert.ok(button(run.tree, 'View other routes'));
});

test('a local Bot offers the preferred served model in Runs on and excludes its own CLI in the local list', t => {
  const cards = mount(renderCards, propsFor({ bot: { ...bot, model: `${codex}/default`, engine: codex } }), t);
  const component = runMode(cards.tree);
  const run = mount(component.type, component.props, t);
  button(run.tree, 'View other routes').props.onClick();
  const menu = modelMenu(run.tree);
  assert.equal(menu.props.bot.model, 'cloud/pro');
  assert.equal(menu.props.withEfforts, false);
  const segmented = nodes(run.tree, n => n.type?.name === 'Segmented')[0];
  button(segmented, 'Local agent').props.onClick();
  assert.equal(by(run.tree, 'title', 'Codex One'), undefined);
  assert.ok(by(run.tree, 'title', 'Codex Two'));
});

test('the original popup searches the current login by provider and tokens; selection saves only the model', async t => {
  const saves: ExecutionCommand[] = [];
  const cards = mount(renderCards, propsFor({ actions: { save: patch => { saves.push(patch); return true; } } }), t);
  const { view, trigger } = openModel(modelMenu(cards.tree), t);
  const rowsProps = () => nodes(view.tree, n => n.type?.name === 'ModelRows')[0];
  const rows = mount(rowsProps().type, rowsProps().props, t);
  const list = () => { rows.rerender(rowsProps().props); const el = rows.tree; return el.type(el.props); };
  const refs = () => nodes(list(), n => n.props.role === 'menuitemradio').map(n => n.props['aria-description']);
  assert.deepEqual(refs(), ['cloud/flash', 'cloud/pro']);
  by(view.tree, 'type', 'search').props.onChange({ target: { value: 'HOSTED   flash' } });
  assert.deepEqual(refs(), ['cloud/flash']);
  assert.equal(by(list() as unknown as Node, 'aria-description', 'relay/flash'), undefined);
  assert.equal(by(list() as unknown as Node, 'aria-description', 'cloud/flash').props['aria-checked'], true);
  by(view.tree, 'type', 'search').props.onChange({ target: { value: 'hosted pro' } });
  by(list() as unknown as Node, 'aria-description', 'cloud/pro').props.onClick();
  await settle();
  assert.equal(trigger().props['aria-expanded'], false);
  assert.deepEqual(structuredClone(saves), [{ model: 'cloud/pro', expectedRevision: 5, generation: 'catalog-1' }]);
});

test('the real popup effort slider serializes picks, restores rejected level, and writes explicit Default', async t => {
  const saves: ExecutionCommand[] = [];
  const results = [Promise.withResolvers<boolean>(), Promise.withResolvers<boolean>()];
  const initial = propsFor({ actions: { save: patch => { saves.push(patch); return results[saves.length - 1]?.promise ?? true; } } });
  const cards = mount(renderCards, initial, t);
  const { view } = openModel(modelMenu(cards.tree), t);
  const effort = () => nodes(view.tree, node => node.type?.name === 'EffortBar')[0];
  const bar = mount(effort().type, effort().props, t);
  const slider = () => by(bar.tree, 'role', 'slider');
  slider().props.onKeyDown(keys('ArrowRight'));
  slider().props.onKeyDown(keys('End'));
  assert.equal(slider().props['aria-valuetext'], 'High');
  await settle();
  assert.deepEqual(structuredClone(saves), [{ effort: 'medium', expectedModel: 'cloud/flash', expectedRevision: 5, generation: 'catalog-1' }]);
  cards.rerender({ ...initial, bot: { ...bot, revision: 6, effort: 'medium' } });
  const updated = modelMenu(cards.tree);
  view.rerender(updated.type(updated.props).props);
  bar.rerender(effort().props);
  assert.equal(slider().props['aria-valuetext'], 'High');
  results[0].resolve(true);
  await settle();
  assert.deepEqual(structuredClone(saves[1]), { effort: 'high', expectedModel: 'cloud/flash', expectedRevision: 6, generation: 'catalog-1' });
  results[1].resolve(false);
  await settle();
  assert.equal(slider().props['aria-valuetext'], 'Medium');
  assert.equal(text(by(cards.tree, 'role', 'alert')), 'Could not save Bot settings.');
  by(bar.tree, 'className', 'bt-effort-reset').props.onClick();
  await settle();
  assert.deepEqual(structuredClone(saves[2]), { effort: null, expectedModel: 'cloud/flash', expectedRevision: 6, generation: 'catalog-1' });
  assert.equal(slider().props['aria-valuetext'], 'Low');
});

test('a queued effort from the old popup cannot save to a different model', async t => {
  const writes: ExecutionCommand[] = [];
  const first = Promise.withResolvers<boolean>();
  const initial = propsFor({ actions: { save: patch => { writes.push(patch); return first.promise; } } });
  const cards = mount(renderCards, initial, t);
  const oldMenu = modelMenu(cards.tree);
  const { view } = openModel(oldMenu, t);
  const effort = nodes(view.tree, n => n.type?.name === 'EffortBar')[0];
  const bar = mount(effort.type, effort.props, t);
  const slider = () => by(bar.tree, 'role', 'slider');
  slider().props.onKeyDown(keys('ArrowRight'));
  slider().props.onKeyDown(keys('End'));
  cards.rerender({ ...initial, bot: { ...bot, model: 'cloud/pro', revision: 6 } });
  assert.equal(text(by(cards.tree, 'className', 'bt-set-hint')), 'Applies from the next message.');
  assert.notEqual(modelMenu(cards.tree).props.key, oldMenu.props.key);
  first.resolve(true);
  await settle();
  assert.deepEqual(writes, [{ effort: 'medium', expectedModel: 'cloud/flash', expectedRevision: 5, generation: 'catalog-1' }]);
  assert.equal(modelMenu(cards.tree).props.bot.model, 'cloud/pro');
});

test('local discovery failure allows retry; sign-in opens only the native route', async t => {
  const refresh = Promise.withResolvers<void>();
  const opened: string[] = [];
  const calls: string[] = [];
  const initial = propsFor({ roster: { ...roster, agents: undefined }, actions: {
    save: noSave,
    refreshAgents() { calls.push('refresh'); return calls.length === 1 ? refresh.promise : Promise.resolve(); },
    openAgentSignIn(route: string) { opened.push(route); },
  } });
  const cards = mount(renderCards, initial, t);
  const component = runMode(cards.tree);
  const run = mount(component.type, component.props, t);
  button(run.tree, 'View other routes').props.onClick();
  assert.equal(text(by(run.tree, 'role', 'status')), 'Looking for agent CLIs…');
  refresh.reject(new Error('must not render arbitrary host error'));
  await settle();
  assert.equal(text(by(cards.tree, 'role', 'alert')), 'Could not read Bot settings.');
  button(run.tree, 'Refresh').props.onClick();
  await settle();
  assert.deepEqual(calls, ['refresh', 'refresh']);
  const extra = { ...roster.agents[1], signIn: 'private-command', command: 'private-path', args: ['private-arg'] };
  cards.rerender({ ...initial, roster: { ...roster, agents: [extra] } });
  run.rerender(runMode(cards.tree).props);
  assert.doesNotMatch(text(run.tree), /private-(?:command|path|arg)/);
  button(run.tree, 'Sign in').props.onClick();
  assert.deepEqual(opened, [second]);
});

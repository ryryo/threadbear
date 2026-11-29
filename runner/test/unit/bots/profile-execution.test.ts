import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import type { ExecutionCommand } from '../../../src/bots/profile-panel/settings-port/settings-port.mjs';
import { profileExecution } from '../../../src/bots/profile-panel/settings-port/profile-execution.mjs';
import type { ExecutionState } from '../../../src/bots/profile-panel/settings-port/profile-execution.mjs';

const models = ['First', 'Second'].map(name => ({ ref: `provider/${name}`, name }));
const snapshot = (revision: number, model = models[0].ref, generation = 'one') => ({
  bot: { id: 'writer', name: 'Writer', revision, model }, roster: { generation, models, agents: [] },
});
const change = { model: models[1].ref, expectedRevision: 5, generation: 'one' } satisfies ExecutionCommand;
const http = (status: number) => Object.assign(new Error('do not render raw server details'), { status });

type Payload = ExecutionCommand & { operationId: string };
function fixture(respond: (method: string, payload?: Payload) => unknown) {
  assert.ok(profileExecution, 'the existing Bot profile has no execution-settings adapter');
  let state: ExecutionState | undefined;
  let profileRevision = 5;
  let seen = 0;
  const events: string[] = [];
  const writes: Payload[] = [];
  const panel = profileExecution({
    botId: 'writer',
    async request(path, method, payload) {
      assert.equal(path, '/api/execution-settings');
      events.push(method);
      if (payload) writes.push(structuredClone(payload));
      return respond(method, payload);
    },
    async reloadProfile(revision) { events.push(`profile ${revision}`); profileRevision = revision; },
    publish(next) { state = next; },
    operationId: () => `00000000-0000-4000-8000-${String(++seen).padStart(12, '0')}`,
  });
  return { panel, writes, events, state: () => state!, profileRevision: () => profileRevision };
}

test('profile advertises original execution styling without a separate stylesheet route', () => {
  const css = readFileSync(new URL('../../../src/bots/profile-panel/avatar.css', import.meta.url), 'utf8');
  for (const selector of ['.bt-cli-meta[data-state=true]', '.bt-model-search-input', '.bt-effort-track', '.bt-runmode-confirm']) {
    assert.ok(css.includes(selector), `missing original ${selector} style in the existing profile asset`);
  }
});

test('an older server advertises no execution cards and does not gate profile writes', async () => {
  const f = fixture(() => { throw http(404); });
  await f.panel.read();
  assert.equal(f.state().phase, 'unsupported');
  assert.equal(f.state().view, undefined);
  await f.panel.beforeProfileWrite();
  assert.deepEqual(f.events, ['GET']);
});

test('a model acknowledgement reloads the authoritative profile before the next text save', async () => {
  const accepted = snapshot(6, models[1].ref);
  const f = fixture((method, payload) => method === 'GET' ? snapshot(5) : { ...accepted, operationId: payload?.operationId });
  await f.panel.read();
  assert.equal(await f.panel.save(change), true);
  await f.panel.beforeProfileWrite();
  assert.equal(f.profileRevision(), 6);
  assert.deepEqual(f.events, ['GET', 'PATCH', 'profile 6']);
  assert.deepEqual(f.state().view, accepted);
  assert.equal(f.state().draft, undefined);
  assert.deepEqual(Object.keys(f.writes[0]).sort(), ['expectedRevision', 'generation', 'model', 'operationId']);
});

test('a conflict keeps the draft, reads current values separately and only rebases on a new explicit submit', async () => {
  let current = snapshot(5);
  let attempt = 0;
  const f = fixture((method, payload) => {
    if (method === 'GET') return current;
    if (++attempt === 1) { current = snapshot(7, models[0].ref, 'two'); throw http(409); }
    return { ...snapshot(8, models[1].ref, 'two'), operationId: payload?.operationId };
  });
  await f.panel.read();
  assert.equal(await f.panel.save(change), false);
  assert.equal(f.state().phase, 'conflict');
  assert.equal(f.state().draft?.model, models[1].ref);
  assert.equal(f.state().view?.bot.model, models[0].ref);
  assert.equal(f.state().view?.bot.revision, 7);
  assert.deepEqual(f.events, ['GET', 'PATCH', 'GET']);
  await f.panel.retry();
  assert.equal(f.writes[1].expectedRevision, 7);
  assert.equal(f.writes[1].generation, 'two');
  assert.notEqual(f.writes[1].operationId, f.writes[0].operationId);
});

test('a lost or mismatched acknowledgement retries the same UUID and both CAS values', async () => {
  const saved = { ...snapshot(6, models[0].ref, 'two'), bot: { ...snapshot(6).bot, effort: null } };
  const reset = { effort: null, expectedModel: models[0].ref, expectedRevision: 5, generation: 'one' } satisfies ExecutionCommand;
  let attempt = 0;
  const f = fixture((method, payload) => {
    if (method === 'GET') return attempt ? saved : snapshot(5);
    if (++attempt === 1) throw new TypeError('response lost');
    return { ...saved, operationId: attempt === 2 ? 'different-operation' : payload?.operationId };
  });
  await f.panel.read();
  await f.panel.save(reset);
  assert.equal(f.state().phase, 'uncertain');
  await f.panel.read(); // Even refreshed values matching the draft are not acknowledgement.
  assert.equal(f.state().phase, 'uncertain');
  assert.equal(await f.panel.save(change), false);
  await f.panel.retry();
  assert.equal(f.state().phase, 'uncertain');
  await f.panel.retry();
  assert.deepEqual(f.writes, [f.writes[0], f.writes[0], f.writes[0]]);
  assert.equal(f.state().phase, 'ready');
  assert.equal(f.state().view?.bot.effort, null);
  assert.equal(f.state().view?.bot.appliedEffort, undefined);
});

// Like the original ModelMenu tests, replace React with a small hook fixture.
// Render the actual profile and call its two save callbacks without a server.
test('the existing profile queues a text blur behind a model save and reloads the profile shape', async () => {
  type Element = {
    type: { name?: string } | string;
    props: { appearance?: boolean; execution?: Element | null; actions?: {
      memoryView?: () => void;
      save?(command: ExecutionCommand): Promise<boolean>;
      updateBot?(id: string, patch: { role: string }): Promise<boolean>;
    } };
    children: Element[];
  };
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../../../src/bots/profile-panel/profile-panel.mjs', import.meta.url))],
    bundle: true, format: 'cjs', write: false, external: ['react', 'react-dom'],
  });
  let index = 0;
  const slots: Array<{ value?: unknown; deps?: unknown[] }> = [];
  const effects: Array<() => void> = [];
  const take = () => slots[index++] ??= {};
  const changed = (prev: unknown[] | undefined, next: unknown[]) => !prev || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]));
  const react = {
    createElement: (type: Element['type'], props: Element['props'], ...children: Element[]): Element => ({ type, props, children }),
    useRef: (current: unknown) => (take().value ??= { current }),
    useState(value: unknown) {
      const slot = take();
      if (!('value' in slot)) slot.value = value;
      return [slot.value, (next: unknown) => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
    },
    useMemo(fn: () => unknown, deps: unknown[]) {
      const slot = take();
      if (changed(slot.deps, deps)) { slot.deps = deps; slot.value = fn(); }
      return slot.value;
    },
    useEffect(run: () => void, deps: unknown[]) {
      const slot = take();
      if (changed(slot.deps, deps)) { slot.deps = deps; effects.push(run); }
    },
  };
  const module: { exports: { ProfilePanel?: (props: Record<string, unknown>) => Element } } = { exports: {} };
  runInNewContext(outputFiles[0].text, {
    module, URLSearchParams, crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000001' },
    require: (name: string) => name === 'react' ? react : {},
  });
  const initial = { ...snapshot(5).bot, role: 'Old', instructions: '' };
  const events: string[] = [];
  const accepted = Promise.withResolvers<void>();
  const props = {
    initial, appearance: true, memory: { memoryView() {} }, t: (text: string) => text,
    async executionRequest(_path: string, method: string, data?: Payload) {
      if (method === 'GET') return snapshot(5);
      events.push('model patch');
      await accepted.promise;
      return { ...snapshot(6, models[1].ref), operationId: data?.operationId };
    },
    async readProfile() { events.push('profile get'); return { ...initial, revision: 6, instructions: 'Authoritative instructions' }; },
    async callOwner(method: string, data: { botId: string; expectedRevision: number; role: string }) {
      events.push(`profile patch at ${data.expectedRevision}`);
      assert.equal(method, 'bots.update');
      assert.equal(data.botId, 'writer');
      assert.equal(data.role, 'Edited');
      if (data.expectedRevision !== 6) throw http(409);
      return { bot: { ...initial, revision: 7, role: data.role } };
    },
  };
  const render = () => {
    index = 0;
    const [form] = module.exports.ProfilePanel!(props).children;
    effects.splice(0).forEach(run => run());
    return form;
  };
  const settle = () => new Promise(resolve => setImmediate(resolve));
  assert.equal(render().props.execution, null);
  await settle();
  const profile = render();
  const { execution: cards } = profile.props;
  assert.ok(cards);
  assert.equal(typeof profile.type === 'function' && profile.type.name, 'BotProfileCards');
  assert.equal(typeof cards.type === 'function' && cards.type.name, 'BotExecutionCards');
  assert.equal(profile.props.appearance, true);
  const profileActions = profile.props.actions;
  const settingsActions = cards.props.actions;
  assert.ok(profileActions?.updateBot && settingsActions?.save);
  assert.equal(profileActions.memoryView, props.memory.memoryView);
  const saved = settingsActions.save(change);
  const text = profileActions.updateBot('writer', { role: 'Edited' });
  await settle();
  assert.deepEqual(events, ['model patch']);
  accepted.resolve();
  assert.deepEqual(await Promise.all([saved, text]), [true, true]);
  assert.deepEqual(events, ['model patch', 'profile get', 'profile patch at 6']);
});

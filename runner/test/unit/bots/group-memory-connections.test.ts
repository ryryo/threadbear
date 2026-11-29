import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { RunnerClient } from '../../../src/client.ts';
import { nullLogger } from '../../../src/log.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { threadKey } from '../../../src/rpc-auth.ts';
import { CallerGate } from '../../../src/rpc-gate.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { MemoryPanel } from '../../../src/bots/memory-panel.ts';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
import { ProfilePanelServer } from '../../../src/bots/profile-panel.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';

const at = '2026-12-01T00:00:00.000Z';
type Lease = { id: string; url: string };

test('only live desktop owners receive Group save notices and open separate memory panels over RPC', async t => {
  const h = makeHarness();
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const bot = repo.create({ name: 'Writer' });
  const groups = new BotGroups({ runner: h.runner, owns: () => true, store: new GroupStore(root, repo, () => {}) });
  const create = (title: string) => groups.create({ title, teamId: repo.workspaceId(), memberIds: [bot.id], adminId: bot.id });
  const a = create('Left Group');
  const b = create('Right Group');
  const runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'runner',
    enabled: () => true, guarded: () => true, owns: () => true, canChangePrivacy: () => true });
  t.mock.method(runtime, 'groupsAvailable', () => true);
  t.mock.method(runtime, 'groups', () => groups);
  const token = 'isolated-group-memory-owner';
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger,
    gate: new CallerGate({ runner: h.runner }), botProfilePanel: runtime.profilePanelControl(), methods: runtime.methods });
  const clients: RunnerClient[] = [];
  t.after(async () => {
    clients.forEach(client => client.close());
    runtime.stopRequests();
    await server.close();
    await h.runner.shutdown();
  });
  const { port } = await server.listen();
  const connect = async (clientName: string, threadId?: string) => {
    const client = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`, threadId ? threadKey(token, threadId) : token, { threadId });
    clients.push(client);
    const notices: unknown[] = [];
    client.onNotification((name, params) => { if (name === 'bots.groups.memoryUpdated') notices.push(params); });
    const hello = () => client.call('hello', { client: clientName });
    await hello();
    return { client, notices, hello };
  };
  const left = await connect('threadbear-desktop');
  const right = await connect('threadbear-desktop');
  const generic = await connect('threadbear-feature-spec');
  const limited = await connect('threadbear-desktop', h.runner.makeThread({ text: '', worktree: false }).st.rec.id);
  const open = (client: RunnerClient, groupId: string) => client.call<Lease>('bots.profilePanel.open', { groupId });
  await assert.rejects(open(generic.client, a.id), /local Threadbear/);
  await assert.rejects(open(limited.client, a.id), /owner/);
  const notices = [a, b].map(({ id }) => ({ groupId: id, changed: 1 }));
  for (const params of notices) h.runner.notify({ method: 'bots.groups.memoryUpdated', params });
  await Promise.all([left.hello(), right.hello(), generic.hello(), limited.hello()]);
  assert.deepEqual(left.notices, notices);
  assert.deepEqual(right.notices, notices);
  assert.deepEqual(generic.notices, []);
  assert.deepEqual(limited.notices, []);
  const first = await open(left.client, a.id);
  const second = await open(right.client, b.id);
  for (const [lease, title] of [[first, 'Left Group'], [second, 'Right Group']] as const) {
    const response = await request(lease, 'group-memory');
    assert.equal(response.status, 200);
    assert.match(await response.text(), new RegExp(title));
  }
  await right.client.call('bots.profilePanel.close', { id: first.id });
  assert.equal((await request(first, 'group-memory')).status, 200);
  await left.client.call('bots.profilePanel.close', { id: first.id });
  assert.equal((await view(first)).status, 403);
  assert.equal((await request(second, 'group-memory')).status, 200);
});

function fixture(t: TestContext) {
  let now = 0;
  const bot = { id: randomUUID(), name: 'Bot', role: '', instructions: '', revision: 1 };
  const server = new ProfilePanelServer({ read: id => id === bot.id ? bot : undefined, countMemory: () => 0,
    memoryPanel: () => assert.fail('unexpected Bot memory access'), update: () => assert.fail('unexpected Bot edit'), now: () => now });
  t.after(() => server.dispose());
  const closed: { id: string; groupId: string }[] = [];
  const makeGroup = (name: string) => {
    const id = randomUUID();
    const note = `Only ${name} keeps this note.`;
    const store = new PersonalMemory(join(tmpDir(), 'group'), { scope: 'group' });
    store.add(note, {}, at);
    return { id, name, note, store };
  };
  const a = makeGroup('Left');
  const b = makeGroup('Right');
  const open = (group: typeof a, owner?: symbol, options?: { connected?: () => boolean;
    name?: () => string | undefined; ask?: ConstructorParameters<typeof MemoryPanel>[0]['ask'] }) =>
    server.openGroupMemory(group.id, options?.connected ?? (() => true), options?.name ?? (() => group.name), language =>
      new MemoryPanel({ name: group.name, language, group: true, open: () => ({ group: group.store }),
        now: () => at, redact: String, ask: options?.ask }), notice => closed.push(notice), owner);
  return { server, bot, a, b, open, closed, elapse: (ms: number) => { now += ms; } };
}

function request(lease: Lease, path: string, body?: object, headers?: Record<string, string>) {
  const { origin } = new URL(lease.url);
  return fetch(`${origin}/api/${path}`, { method: body ? 'POST' : 'GET',
    ...(body && { body: JSON.stringify(body) }),
    headers: { 'X-Threadbear-Profile': lease.id, ...(body && { 'Content-Type': 'application/json', Origin: origin }), ...headers },
  });
}
const view = (lease: Lease) => request(lease, 'memory-view', { language: 'en' });

test('retry confirmation stays with the selected Group, lease, and offered window until the save', async t => {
  const { server, a, b, open } = fixture(t);
  const owner = Symbol();
  const other = await open(b, Symbol());
  let generation = 'first';
  let calls = 0;
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const lease = await server.openGroupMemory(a.id, () => true, () => a.name,
    () => assert.fail('retry must not request another panel'), () => {}, owner, () => ({
      generation,
      run: async current => {
        calls++;
        started.resolve();
        await finish.promise;
        return current();
      },
    }));
  const readOffer = async () => {
    const response = await request(lease, 'group-memory');
    assert.equal(response.status, 200);
    return (await response.json() as { reviewRetry?: string }).reviewRetry;
  };
  const first = await readOffer();
  assert.equal(typeof first, 'string');
  generation = 'updated';
  const retry = (selected: Lease, token: string | undefined, extra = {}, headers = {}) =>
    request(selected, 'group-memory/retry-review', { token, ...extra }, headers);
  assert.equal((await retry(lease, first)).status, 409);
  const second = await readOffer();
  assert.notEqual(first, second);
  assert.equal((await retry(other, second)).status, 403);
  assert.equal((await retry(lease, second, { groupId: b.id })).status, 400);
  assert.equal((await retry(lease, second, {}, { Origin: 'https://foreign.invalid' })).status, 403);
  const pending = retry(lease, second);
  await started.promise;
  assert.equal((await retry(lease, second)).status, 409);
  server.close(lease.id, undefined, owner);
  finish.resolve();
  assert.equal((await pending).status, 403);
  assert.equal(calls, 1);
  assert.equal((await view(other)).status, 200);
});
async function shows(lease: Lease, group: { id: string; name: string; note: string }) {
  const metadata = await request(lease, 'group-memory');
  assert.equal(metadata.status, 200);
  assert.deepEqual(await metadata.json(), { id: group.id, name: group.name, group: true });
  const response = await view(lease);
  assert.equal(response.status, 200);
  const { entries } = await response.json() as { entries: { scope: string; text: string }[] };
  assert.deepEqual(entries.map(({ scope, text }) => ({ scope, text })), [{ scope: 'group', text: group.note }]);
}

test('two owners open, replace, and close only their own exact Group memory', async t => {
  const f = fixture(t);
  const left = Symbol('desktop A');
  const right = Symbol('desktop B');
  const a = await f.open(f.a, left);
  const b = await f.open(f.b, right);
  await shows(a, f.a);
  await shows(b, f.b);
  // A token cannot be used to choose another Group or access Bot profile data.
  assert.equal((await request(a, 'memory-view', { language: 'en', groupId: f.b.id })).status, 400);
  assert.equal((await request(a, 'profile')).status, 403);
  assert.equal((await request(a, 'memory-view', { language: 'en' }, { 'X-Threadbear-Profile': '' })).status, 403);
  assert.equal((await request(a, 'memory-view', { language: 'en' }, { Origin: 'http://foreign.invalid' })).status, 403);
  assert.equal((await request(a, 'group-memory', undefined, { Origin: 'http://foreign.invalid' })).status, 403);
  assert.equal((await request(a, 'group-memory/close', {}, { Origin: 'http://foreign.invalid' })).status, 403);
  f.server.close(a.id, undefined, right);
  f.server.close(b.id);
  await shows(a, f.a);
  const replacement = await f.open(f.b, left);
  f.server.close(a.id, undefined, left);
  assert.equal((await view(a)).status, 403);
  await shows(replacement, f.b);
  await shows(b, f.b);
  assert.equal((await request(replacement, 'group-memory/close', {})).status, 200);
  assert.deepEqual(f.closed, [{ id: replacement.id, groupId: f.b.id }]);
  assert.equal((await view(replacement)).status, 403);
  await shows(b, f.b);
  f.server.close(b.id, undefined, right);
  assert.equal((await view(b)).status, 403);
});

test('pending opens are owner-specific, and disconnect and disposal retire selections', async t => {
  const f = fixture(t);
  const left = Symbol();
  const right = Symbol();
  const superseded = assert.rejects(f.open(f.a, left), /cannot be opened/);
  const a = f.open(f.b, left);
  const b = f.open(f.a, right);
  await superseded;
  await assert.rejects(f.open(f.a, left, { name: () => undefined }), /cannot be opened/);
  await shows(await a, f.b);
  const pending = assert.rejects(f.open(f.a, left), /cannot be opened/);
  f.server.disconnectSchedule(left);
  await pending;
  assert.equal((await view(await a)).status, 403);
  await shows(await b, f.a);
  const stopped = assert.rejects(f.open(f.b, right), /cannot be opened/);
  await f.server.dispose();
  await stopped;
  const reopened = await f.open(f.b, Symbol());
  assert.equal((await view({ ...reopened, id: (await b).id })).status, 403);
  await shows(reopened, f.b);
  assert.deepEqual(f.closed, []);
});

test('timeout and Group availability are checked per lease, separate from the legacy slot', async t => {
  const f = fixture(t);
  const owner = Symbol();
  const soon = await f.open(f.a, owner);
  f.elapse(60_000);
  let available = true;
  let connected = true;
  const other = await f.open(f.b, Symbol(), { name: () => available ? f.b.name : undefined, connected: () => connected });
  const legacy = await f.open(f.a);
  f.server.close(legacy.id, undefined, owner);
  await shows(legacy, f.a);
  const newLegacy = await f.open(f.b);
  assert.equal((await view(legacy)).status, 403);
  await shows(newLegacy, f.b);
  const profile = await f.server.open(f.bot.id, () => true, () => {});
  assert.equal((await view(newLegacy)).status, 403);
  assert.equal((await request(profile, 'profile')).status, 200);
  await shows(soon, f.a);
  await shows(other, f.b);
  f.elapse(29 * 60_000);
  assert.equal((await view(soon)).status, 403);
  await shows(other, f.b);
  available = false;
  assert.equal((await view(other)).status, 403);
  available = true;
  connected = false;
  assert.equal((await view(other)).status, 403);
});

test('a replaced lease cannot apply a waiting memory answer', { timeout: 5_000 }, async t => {
  const f = fixture(t);
  const left = Symbol();
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const a = await f.open(f.a, left, { ask: async () => {
    entered.resolve();
    await resume.promise;
    return JSON.stringify({ reply: 'Saved', changes: [{ op: 'add', text: 'Must not be saved.' }] });
  } });
  const pending = request(a, 'memory-question', { language: 'en', text: 'Remember this.', operationId: randomUUID() });
  try {
    assert.equal(await Promise.race([entered.promise.then(() => 'waiting'), pending.then(res => res.status)]), 'waiting');
    const b = await f.open(f.b, Symbol());
    await shows(a, f.a);
    await f.open(f.b, left);
    await shows(b, f.b);
  } finally {
    resume.resolve();
  }
  assert.equal((await pending).status, 403);
  assert.deepEqual(f.a.store.list(at.slice(0, 10)).map(note => note.text), [f.a.note]);
});

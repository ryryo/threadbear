import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ProfilePanelServer } from '../../../src/bots/profile-panel.ts';
import type { GroupPanelFolderRequest, GroupPanelSnapshot } from '../../../src/bots/group-settings-panel.ts';
import { RunnerClient } from '../../../src/client.ts';
import { nullLogger } from '../../../src/log.ts';
import { threadKey } from '../../../src/rpc-auth.ts';
import { CallerGate } from '../../../src/rpc-gate.ts';
import { RpcServer } from '../../../src/rpc.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { join } from 'node:path';
import { install as installAvatarLibrary } from '../../../src/bots/ported/avatar-library.js';

const tinyPhoto = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aJhsAAAAASUVORK5CYII=';

test('the profile panel can edit only its selected live Bot and only one profile field', async t => {
  let available = true;
  let connected = true;
  let now = 0;
  const profiles = new Map([
    ['one', { id: 'one', name: '編集者', role: '', instructions: '', revision: 1 }],
    ['two', { id: 'two', name: 'Other', role: '', instructions: '', revision: 1 }],
  ]);
  const panel = new ProfilePanelServer({
    now: () => now,
    read: id => available ? profiles.get(id) : undefined,
    countMemory: id => id === 'one' ? 2 : 7,
    update: (id, revision, field) => {
      const previous = profiles.get(id)!;
      if (previous.revision !== revision) throw new Error('The Bot changed.');
      const saved = { ...previous, ...field, revision: revision + 1 };
      profiles.set(id, saved);
      return saved;
    },
  });
  t.after(() => panel.dispose());
  const opened: { id: string; botId: string }[] = [];
  const open = (id: string) => panel.open(id, () => connected, request => opened.push(request));
  const first = await open('one');
  const url = new URL(first.url);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.hash, '#' + first.id);
  const request = (id: string, body?: object, origin = url.origin) => fetch(new URL('/api/profile', url), {
    method: body ? 'PATCH' : 'GET',
    headers: { 'X-Threadbear-Profile': id, ...(body ? { 'Content-Type': 'application/json', Origin: origin } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });

  const html = await fetch(url.origin);
  assert.match(html.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.match(await html.text(), /profile\.js/);
  const script = await fetch(new URL('/profile.js', url));
  assert.equal(script.status, 200);
  assert.ok((await script.text()).includes('X-Threadbear-Profile'));
  assert.equal((await request('missing')).status, 403);
  assert.deepEqual(await (await request(first.id)).json(), profiles.get('one'));
  const count = new URL('/api/memory-count', url);
  const manage = new URL('/api/open-memory', url);
  const headers = { 'X-Threadbear-Profile': first.id };
  assert.deepEqual(await (await fetch(count, { headers })).json(), { count: 2 });
  assert.equal((await fetch(count + '?botId=two', { headers })).status, 404);
  assert.equal((await fetch(manage, { method: 'POST', headers })).status, 403);
  const receivedOrigin = { ...headers, Origin: url.origin };
  assert.equal((await fetch(manage, { method: 'POST', headers: receivedOrigin, body: JSON.stringify({ botId: 'two' }) })).status, 400);
  assert.equal((await fetch(manage, { method: 'POST', headers: receivedOrigin })).status, 200);
  assert.equal((await fetch(manage, { method: 'POST', headers: receivedOrigin })).status, 200);
  assert.deepEqual(opened, [{ id: first.id, botId: 'one' }]);
  const change = { expectedRevision: 1, role: '校正者' };
  assert.equal((await request(first.id, change, 'https://not-the-panel.example')).status, 403);
  for (const unwanted of [{ ...change, botId: 'two' }, { ...change, private: true }, { ...change, name: 'New' }]) {
    assert.equal((await request(first.id, unwanted)).status, 400);
  }
  assert.equal((await request(first.id, change)).status, 200);
  assert.equal((await request(first.id, change)).status, 409);
  assert.equal(profiles.get('one')?.role, '校正者');
  assert.equal(profiles.get('two')?.role, '');

  const second = await open('two');
  assert.equal((await request(first.id)).status, 403);
  assert.equal((await fetch(count, { headers })).status, 403);
  assert.equal((await fetch(manage, { method: 'POST', headers: receivedOrigin })).status, 403);
  panel.close(first.id);
  assert.equal((await request(second.id)).status, 200);
  available = false;
  assert.equal((await request(second.id)).status, 403);
  available = true;
  panel.close(second.id);
  assert.equal((await request(second.id)).status, 403);
  const third = await open('two');
  connected = false;
  assert.equal((await request(third.id)).status, 403);
  connected = true;
  now += 24 * 60 * 60_000;
  assert.equal((await request(third.id)).status, 403);
});

test('only the local owner desktop connection can open the profile and its disconnect revokes access', async t => {
  const h = makeHarness(tmpDir());
  const profile = { id: 'fixture-bot', name: 'Editor', role: '', instructions: '', revision: 1 };
  const panel = new ProfilePanelServer({ read: () => profile, countMemory: () => 2, update: () => assert.fail('read-only fixture') });
  const token = 'isolated-profile-owner';
  const rpc = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger,
    gate: new CallerGate({ runner: h.runner }),
    botProfilePanel: { open: (p, connected, openMemory) => panel.open(String(p.botId), connected, openMemory), close: () => ({}) },
  });
  const { port } = await rpc.listen();
  const address = `ws://127.0.0.1:${port}/rpc`;
  const owner = await RunnerClient.connect(address, token);
  const observer = await RunnerClient.connect(address, token);
  const id = h.runner.makeThread({ text: '', permissionMode: 'full' }).st.rec.id;
  const thread = await RunnerClient.connect(address, threadKey(token, id), { threadId: id });
  t.after(async () => { owner.close(); observer.close(); thread.close(); await rpc.close(); await panel.dispose(); });
  await assert.rejects(owner.call('bots.profilePanel.open', { botId: profile.id }), /local Threadbear/);
  await thread.call('hello', { client: 'threadbear-desktop' });
  await assert.rejects(thread.call('bots.profilePanel.open', { botId: profile.id }), /owner/);
  await owner.call('hello', { client: 'threadbear-desktop' });
  await observer.call('hello', { client: 'threadbear-desktop' });
  const lease = await owner.call<{ id: string; url: string }>('bots.profilePanel.open', { botId: profile.id });
  const read = () => fetch(new URL('/api/profile', lease.url), { headers: { 'X-Threadbear-Profile': lease.id } });
  assert.deepEqual(await (await read()).json(), profile);
  const notice = Promise.withResolvers<unknown>();
  const leaks: unknown[] = [];
  owner.onNotification((method, params) => { if (method === 'bots.profilePanel.memory') notice.resolve(params); });
  for (const peer of [thread, observer]) peer.onNotification((method, params) => { if (method === 'bots.profilePanel.memory') leaks.push(params); });
  const { origin } = new URL(lease.url);
  const open = await fetch(new URL('/api/open-memory', lease.url), { method: 'POST', headers: { 'X-Threadbear-Profile': lease.id, Origin: origin } });
  assert.equal(open.status, 200);
  assert.deepEqual(await notice.promise, { id: lease.id, botId: profile.id });
  await observer.call('auth.whoami', {});
  await thread.call('auth.whoami', {});
  assert.deepEqual(leaks, []);
  owner.close();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const reply = await read();
    await reply.body?.cancel();
    if (reply.status === 403) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('The profile capability outlived its owner connection');
});

test('creation results travel only to the opening local owner connection', async t => {
  const h = makeHarness(tmpDir());
  const token = 'isolated-creation-owner';
  const result = { botId: randomUUID(), threadId: randomUUID(), conversationId: randomUUID() };
  const operationId = randomUUID();
  const panel = new ProfilePanelServer({ read: () => undefined, countMemory: () => 0, update: () => assert.fail('create only') });
  const rpc = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: h.runner, log: nullLogger,
    gate: new CallerGate({ runner: h.runner }),
    botProfilePanel: {
      open: (_, connected, _memory, notify) => panel.openCreation(connected, { catalog: () => ({}), create: () => result, notify }),
      close: () => ({}),
    },
  });
  const { port } = await rpc.listen();
  const address = `ws://127.0.0.1:${port}/rpc`;
  const id = h.runner.makeThread({ text: '', permissionMode: 'full' }).st.rec.id;
  const owner = await RunnerClient.connect(address, token);
  const observer = await RunnerClient.connect(address, token);
  const thread = await RunnerClient.connect(address, threadKey(token, id), { threadId: id });
  t.after(async () => { owner.close(); observer.close(); thread.close(); await rpc.close(); await panel.dispose(); });
  await assert.rejects(owner.call('bots.profilePanel.open', { create: true }), /local Threadbear/);
  for (const client of [owner, observer, thread]) await client.call('hello', { client: 'threadbear-desktop' });
  await assert.rejects(thread.call('bots.profilePanel.open', { create: true }), /owner/);
  const lease = await owner.call<{ id: string; url: string }>('bots.profilePanel.open', { create: true });
  const notice = Promise.withResolvers<unknown>();
  const leaks: unknown[] = [];
  owner.onNotification((method, params) => { if (method === 'bots.profilePanel.creation') notice.resolve(params); });
  for (const peer of [thread, observer]) peer.onNotification((method, params) => { if (method === 'bots.profilePanel.creation') leaks.push(params); });
  const { origin } = new URL(lease.url);
  const reply = await fetch(origin + '/api/creation/submit', { method: 'POST',
    headers: { 'X-Threadbear-Profile': lease.id, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ operationId, generation: 'a'.repeat(64), name: '編集者' }) });
  assert.deepEqual(await reply.json(), result);
  assert.deepEqual(await notice.promise, { id: lease.id, operationId, result });
  await observer.call('auth.whoami', {});
  await thread.call('auth.whoami', {});
  assert.deepEqual(leaks, []);
});

test('closing a view rejects a save that has not finished sending its body', async t => {
  let checking: (() => void) | undefined;
  const profile = { id: 'fixture-bot', name: 'Editor', role: '', instructions: '', revision: 1 };
  const panel = new ProfilePanelServer({ read: () => { checking?.(); return profile; }, countMemory: () => 0, update: () => assert.fail('closed view wrote') });
  t.after(() => panel.dispose());
  const lease = await panel.open(profile.id, () => true, () => assert.fail('closed view opened memory'));
  const url = new URL('/api/profile', lease.url);
  const reading = Promise.withResolvers<void>();
  const complete = Promise.withResolvers<number | undefined>();
  checking = reading.resolve;
  const first = '{"expectedRevision":1,';
  const rest = '"role":"Late"}';
  const send = httpRequest(url, { method: 'PATCH', headers: {
    'X-Threadbear-Profile': lease.id, Origin: url.origin,
    'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(first + rest),
  } }, response => {
    response.resume();
    complete.resolve(response.statusCode);
  });
  send.on('error', error => complete.reject(error));
  send.write(first);
  await reading.promise;
  panel.close(lease.id);
  send.end(rest);
  assert.equal(await complete.promise, 403);
});

test('the selected Bot can persist its original color, shape, validated photo and reset independently', async t => {
  const root = join(tmpDir(), 'bots');
  const repo = new BotRepository(root, 'local');
  const bot = repo.create({ name: 'Editor', role: 'Copy editor', instructions: 'Preserve this.' });
  const other = repo.create({ name: 'Other' });
  const panel = new ProfilePanelServer({
    read: id => repo.get(id), countMemory: () => 0,
    update: (id, rev, changes) => repo.update(id, rev, changes),
    updateAppearance: (id, rev, changes) => repo.updateAppearance(id, rev, changes),
  });
  t.after(() => panel.dispose());
  const lease = await panel.open(bot.id, () => true, () => {});
  const url = new URL('/api/appearance', lease.url);
  const change = (body: object, origin = url.origin) => fetch(url, {
    method: 'PATCH', headers: { 'X-Threadbear-Profile': lease.id, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal((await change({ expectedRevision: 1, avatar: { shape: 'star' }, botId: other.id })).status, 400);
  assert.equal((await change({ expectedRevision: 1, color: 'fake-ink' })).status, 409);
  assert.equal((await change({ expectedRevision: 1, color: 'aurora' }, 'https://not-the-editor.test')).status, 403);
  assert.equal((await change({ expectedRevision: 1, avatar: { shape: 'star' } })).status, 200);
  assert.equal((await change({ expectedRevision: 1, color: 'aurora' })).status, 409);
  assert.equal((await change({ expectedRevision: 2, color: 'aurora' })).status, 200);
  assert.equal((await change({ expectedRevision: 3, avatar: { image: 'data:image/png;base64,YWJjZA==' } })).status, 409);
  const png = tinyPhoto;
  assert.equal((await change({ expectedRevision: 3, avatar: { shape: 'star', image: png } })).status, 200);
  const reopened = new BotRepository(root, 'local');
  assert.deepEqual(reopened.get(bot.id).avatar, { shape: 'star', image: png });
  assert.equal(reopened.get(bot.id).color, 'aurora');
  assert.equal(reopened.get(bot.id).role, 'Copy editor');
  assert.equal(reopened.get(bot.id).instructions, 'Preserve this.');
  assert.deepEqual(reopened.get(other.id), other);
  assert.equal((await change({ expectedRevision: 4, avatar: null, color: null })).status, 200);
  assert.equal(repo.get(bot.id).avatar, undefined);
  assert.equal(repo.get(bot.id).color, undefined);
  panel.close(lease.id);
  assert.equal((await change({ expectedRevision: 5, color: 'red' })).status, 403);
});

test('the active profile alone can read, import and remove photos without changing an adopted copy', async t => {
  const home = tmpDir();
  const repo = new BotRepository(join(home, 'bots'), 'local');
  const bot = repo.create({ name: 'Editor' });
  const other = repo.create({ name: 'Reader' });
  const library = installAvatarLibrary({ home });
  const waiting = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const panel = new ProfilePanelServer({
    read: id => repo.get(id), countMemory: () => 0,
    update: (id, rev, changes) => repo.update(id, rev, changes),
    updateAppearance: (id, rev, changes) => repo.updateAppearance(id, rev, changes),
    avatarLibrary: {
      ...library,
      async avatarLibraryImport(items, authorize) {
        if (items[0]?.name === 'late') { waiting.resolve(); await proceed.promise; }
        return library.avatarLibraryImport(items, authorize);
      },
    },
  });
  t.after(() => panel.dispose());
  const choose = (id: string) => panel.open(id, () => true, () => {});
  const lease = await choose(bot.id);
  const origin = new URL(lease.url).origin;
  const request = (method: string, body?: object, id = lease.id, path = '/api/avatar-library', source = origin) => fetch(new URL(path, origin), {
    method, headers: { 'X-Threadbear-Profile': id, ...(body ? { 'Content-Type': 'application/json', Origin: source } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  assert.equal((await request('GET', undefined, 'unbound')).status, 403);
  assert.equal((await request('GET', undefined, lease.id, '/api/avatar-library?botId=other')).status, 400);
  const sample = { items: [{ name: 'test photo', image: tinyPhoto }] };
  assert.equal((await request('POST', sample, lease.id, '/api/avatar-library', 'https://other.test')).status, 403);
  assert.equal((await request('POST', { items: Array.from({ length: 21 }, () => sample.items[0]) })).status, 400);
  const importResponse = await request('POST', sample);
  assert.equal(importResponse.status, 200);
  const result = await importResponse.json() as { imported: { id: string }[] };
  const id = result.imported[0].id;
  const page = await (await request('GET', undefined, lease.id, '/api/avatar-library?offset=0&limit=1')).json() as { items: { id: string; image: string }[] };
  assert.equal(page.items[0].image, tinyPhoto);
  assert.equal((await request('PATCH', { expectedRevision: 1, avatar: { image: page.items[0].image } }, lease.id, '/api/appearance')).status, 200);
  assert.equal((await request('DELETE', { id, botId: other.id })).status, 400);
  assert.deepEqual(await (await request('DELETE', { id })).json(), { removed: true });
  assert.deepEqual(await (await request('DELETE', { id })).json(), { removed: false });
  assert.equal((await library.avatarLibraryView()).total, 0);
  assert.deepEqual(repo.get(bot.id).avatar, { image: tinyPhoto });
  assert.deepEqual(repo.get(other.id), other);

  const delayed = request('POST', { items: [{ name: 'late', image: tinyPhoto }] });
  await waiting.promise;
  const next = await choose(other.id);
  proceed.resolve();
  assert.equal((await delayed).status, 403);
  assert.equal(await (await request('GET', undefined, next.id)).status, 200);
  assert.equal((await request('DELETE', { id })).status, 403);
  assert.equal((await library.avatarLibraryView()).total, 0);
});


test('management settings use the selected profile lease, origin and current revision', async t => {
  let connected = true;
  let saved: { id: string; revision: number; folder?: string | null } = { id: 'writer', revision: 1, folder: '/fixture/editorial' };
  const profiles = {
    writer: () => ({ ...saved, name: 'Writer', role: '', instructions: '' }),
    other: () => ({ id: 'other', revision: 1, name: 'Other', role: '', instructions: '' }),
  };
  const get = (id: string) => profiles[id as keyof typeof profiles]?.();
  const panel = new ProfilePanelServer({
    read: get,
    countMemory: () => 0,
    update: () => { throw new Error('wrong route'); },
    management: {
      read: id => ({ id, workFolder: id === saved.id ? saved.folder : null }),
      write: (id, rev, change) => {
        assert.equal(id, saved.id);
        if (saved.revision !== rev) throw new Error('The Bot changed.');
        if (change.op !== 'workFolder') throw new Error('wrong command');
        saved = { id, revision: rev + 1, folder: change.folder };
        return profiles.writer();
      },
    },
  });
  t.after(() => panel.dispose());
  const { id, url } = await panel.open('writer', () => connected, () => {}, { owner: Symbol(), request: () => {} });
  const origin = new URL(url).origin;
  const request = (data?: object, requestOrigin = origin) => fetch(origin + '/api/management', {
    method: data ? 'PATCH' : 'GET',
    headers: { 'X-Threadbear-Profile': id, ...(data && { Origin: requestOrigin, 'Content-Type': 'application/json' }) },
    ...(data && { body: JSON.stringify(data) }),
  });
  const draft = { expectedRevision: 1, change: { op: 'workFolder', folder: null } };
  assert.deepEqual(await (await request()).json(), { settings: { id: 'writer', workFolder: '/fixture/editorial' } });
  assert.equal((await request(draft, 'https://unrelated.example')).status, 403);
  assert.equal((await request({ ...draft, botId: 'other' })).status, 400);
  assert.equal((await request({ ...draft, change: { ...draft.change, folder: '/fixture/other' } })).status, 400);
  assert.equal((await request({ expectedRevision: 1, change: { op: 'rosterFlags' } })).status, 400);
  const applied = await request(draft);
  assert.equal(applied.status, 200);
  assert.deepEqual(await applied.json(), { bot: { id: 'writer', name: 'Writer', role: '', instructions: '', revision: 2 }, settings: { id: 'writer', workFolder: null } });
  assert.equal((await request(draft)).status, 409);
  connected = false;
  assert.equal((await request()).status, 403);
});

test('a profile folder dialog saves only the choice from the opening desktop', async t => {
  const owner = Symbol();
  const prompts: { id: string; requestId: string; botId: string; purpose: 'work' | 'private' }[] = [];
  const picked: { id: string; purpose: string; folder: string | null }[] = [];
  let revision = 1;
  const read = (id: string) => ({ id, name: 'Writer', role: '', instructions: '', revision });
  const panel = new ProfilePanelServer({
    read, countMemory: () => 0, update: () => { throw new Error('wrong route'); },
    management: {
      read: () => ({ canChooseFolder: true, canMakePrivate: true }),
      write: () => { throw new Error('wrong route'); },
      picked: (id, expectedRevision, purpose, folder) => {
        assert.equal(revision, expectedRevision);
        picked.push({ id, purpose, folder });
        revision += 1;
        return read(id);
      },
    },
  });
  t.after(() => panel.dispose());
  const { id, url } = await panel.open('writer', () => true, () => {}, { owner, request: prompt => { prompts.push(prompt); } });
  const origin = new URL(url).origin;
  const request = (data: object) => fetch(origin + '/api/management-folder', { method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Threadbear-Profile': id }, body: JSON.stringify(data) });
  const prompt = async (expected: number) => {
    for (let i = 0; prompts.length < expected && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(prompts.length, expected);
    return prompts[expected - 1];
  };
  assert.equal((await request({ expectedRevision: 1, purpose: 'work', folder: '/fixture/wrong' })).status, 400);
  const saving = request({ expectedRevision: 1, purpose: 'work' });
  const first = await prompt(1);
  assert.equal(first.botId, 'writer');
  assert.throws(() => panel.chooseFolder({ id, requestId: first.requestId, folder: '/fixture/wrong' }, Symbol()));
  panel.chooseFolder({ id, requestId: first.requestId, folder: '/fixture/editorial' }, owner);
  assert.equal((await saving).status, 200);
  assert.deepEqual(picked, [{ id: 'writer', purpose: 'work', folder: '/fixture/editorial' }]);

  const cancelled = request({ expectedRevision: 2, purpose: 'private' });
  panel.chooseFolder({ id, requestId: (await prompt(2)).requestId, folder: null }, owner);
  assert.deepEqual(await (await cancelled).json(), {});
  const closing = request({ expectedRevision: 2, purpose: 'work' });
  await prompt(3);
  panel.close(id, undefined, owner);
  assert.equal((await closing).status, 403);
  assert.equal(picked.length, 1);
});

test('Group settings save the displayed Group and choose its folder through the opening desktop', async t => {
  const groupId = randomUUID();
  const owner = Symbol();
  const snapshot: GroupPanelSnapshot = {
    room: { id: groupId, name: 'Editorial', named: true, revision: 1, notice: '', members: [], admin: null,
      mode: 'everyone', workFolder: null, hidden: false, pinned: false },
    roster: { bots: [], byId: {} },
    adminOptional: true, canSetFlags: true, detail: { todos: [], activity: [], tasks: [] },
  };
  const panel = new ProfilePanelServer({
    read: () => undefined, countMemory: () => 0, update: () => { throw new Error('wrong panel'); },
  });
  t.after(() => panel.dispose());
  const prompt = Promise.withResolvers<GroupPanelFolderRequest>();
  const { id, url } = await panel.openGroup(groupId, false, () => true, {
    owner, folder: prompt.resolve, navigate: () => {},
  }, {
    read: () => snapshot,
    write: async (rev, changes) => {
      assert.equal(rev, snapshot.room.revision);
      assert.deepEqual(changes, { notice: 'Use metric units.' });
      snapshot.room.notice = 'Use metric units.';
      snapshot.room.revision += 1;
    },
    pick: async (rev, folder) => {
      assert.equal(rev, snapshot.room.revision);
      snapshot.room.workFolder = folder;
      snapshot.room.revision += 1;
    },
    archive: async () => {},
  });
  const origin = new URL(url).origin;
  const call = (resource: string, method = 'GET', body?: object) => fetch(origin + '/api/group-settings/' + resource, {
    method, headers: { 'X-Threadbear-Profile': id, Origin: origin, 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body),
  });
  assert.match(await (await fetch(url)).text(), /group-settings\.css/);
  assert.equal((await call('view')).status, 200);
  const saved = await call('edit', 'PATCH', { expectedRevision: 1, changes: { notice: 'Use metric units.' } });
  assert.equal(saved.status, 200);
  const view = await saved.json() as { snapshot: GroupPanelSnapshot };
  assert.equal(view.snapshot.room.notice, 'Use metric units.');
  assert.equal((await call('folder', 'POST', { expectedRevision: 2, folder: '/fixture/different' })).status, 400);
  const picking = call('folder', 'POST', { expectedRevision: 2 });
  const choice = await prompt.promise;
  assert.equal(choice.groupId, groupId);
  assert.throws(() => panel.chooseFolder({ id, requestId: choice.requestId, folder: '/fixture/different' }, Symbol()));
  panel.chooseFolder({ id, requestId: choice.requestId, folder: '/fixture/editorial' }, owner);
  const picked = await (await picking).json() as { snapshot: GroupPanelSnapshot };
  assert.equal(picked.snapshot.room.workFolder, '/fixture/editorial');
  panel.close(id, undefined, owner);
  assert.equal((await call('view')).status, 403);
});

test('the Chief settings lease reads and saves only the selected Chief, and closes for its owner', async t => {
  const panel = new ProfilePanelServer({ read: () => undefined, countMemory: () => 0,
    update: () => assert.fail('a Chief settings lease cannot edit a Bot profile') });
  t.after(() => panel.dispose());
  const owner = Symbol();
  let subject = { team: { id: 'one', title: 'Editorial', revision: 13, memberIds: ['chief'], chiefIds: ['chief'], grantByChief: {} },
    chiefId: 'chief', chiefName: 'Chief', bots: [{ id: 'chief', name: 'Chief' }], groups: [] };
  const writes: { revision: number; grant: object }[] = [];
  const lease = await panel.openChiefGrants({ owner, closed: () => {} }, () => true,
    { subject: () => subject, save: (revision, grant) => {
      writes.push({ revision, grant });
      subject = { ...subject, team: { ...subject.team, revision: 14 } };
    } });
  const url = new URL(lease.url);
  assert.equal(url.pathname, '/chief-grants');
  assert.match(await (await fetch(url.origin + url.pathname)).text(), /Chief grants/);
  const call = (payload: object, origin = url.origin, id = lease.id) => fetch(url.origin + '/api/chief-grants', {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Threadbear-Profile': id },
    body: JSON.stringify(payload),
  });
  const shown = await call({ action: 'read' });
  assert.equal(shown.status, 200);
  assert.deepEqual(await shown.json(), { snapshot: subject });
  const body = { action: 'save', expectedRevision: 13, grant: { stopOtherBot: { botIds: [] } } };
  assert.equal((await call({ ...body, chiefId: 'other' })).status, 400);
  assert.equal((await call({ ...body, teamId: 'other' })).status, 400);
  assert.equal((await call(body, 'http://127.0.0.1:9999')).status, 403);
  assert.deepEqual(writes, []);
  const saved = await call(body);
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { snapshot: subject });
  assert.deepEqual(writes, [{ revision: 13, grant: body.grant }]);
  panel.close(lease.id, undefined, Symbol());
  assert.equal((await call({ action: 'read' })).status, 200);
  panel.close(lease.id, undefined, owner);
  assert.equal((await call(body)).status, 403);
  assert.equal(writes.length, 1);
});

test('schedule and task panels localize real host errors only in Japanese', async t => {
  const upstream = await import(new URL('../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js', import.meta.url).href);
  const { scheduleHostText } = await import(new URL('../../../src/bots/profile-panel/schedule-port/conversation-schedules.mjs', import.meta.url).href);
  const { taskErrorText } = await import(new URL('../../../src/bots/profile-panel/task-conversation.browser.mjs', import.meta.url).href);
  let language = 'ja';
  t.after(upstream.installLocale({
    getLocale: () => ({ active: language }),
    register: () => {},
    bind: () => (message: string) => upstream.DICTIONARY[language]?.[message] ?? message,
  }));

  const scheduleErrors = [
    ['Pick an hour and minute', '時刻を指定してください。'],
    ['Pick a time zone', 'タイムゾーンを選択してください。'],
    ['Pick a valid time zone', '有効なタイムゾーンを選択してください。'],
    ['Enter a schedule', '実行する日時や間隔を入力してください。'],
    ['This task is busy. Try again in a moment.', 'この予約は処理中です。少し待ってから再試行してください。'],
    ['Choose this conversation.', 'この会話を選択してください。'],
  ] as const;
  for (const [error, translated] of scheduleErrors) {
    assert.equal(upstream.hostText(error), error);
    assert.equal(scheduleHostText(error), translated);
  }
  assert.equal(scheduleHostText('Choose an account'), upstream.hostText('Choose an account'));
  assert.equal(taskErrorText(new Error('This task is not in this conversation.'), 'ja'), 'このタスクはこの会話にありません。');
  assert.equal(taskErrorText('The task changed before it was stopped.', 'ja'), '停止する前にタスクが変更されました。');
  assert.equal(taskErrorText(new Error('This Bot task has ended.'), 'en'), 'This Bot task has ended.');
  assert.equal(taskErrorText(new Error('An unknown error.'), 'ja'), 'An unknown error.');

  language = 'en';
  for (const [error] of scheduleErrors) assert.equal(scheduleHostText(error), error);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotCreationCatalog } from '../../../src/bots/create-catalog.ts';
import { bindProfileExecutionSettings } from '../../../src/bots/profile-panel/execution-settings.ts';
import { profileExecution, type ExecutionState } from '../../../src/bots/profile-panel/settings-port/profile-execution.mjs';
import { BotRepository } from '../../../src/bots/repository.ts';
import { FakeAccounts, makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

const owner = 'runner-owner';
const a = { accountId: 'claude-3', provider: 'claude', model: 'model-a' } as const;
const b = { ...a, model: 'model-b' };
const fingerprint = 'a'.repeat(64);

function setup() {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, owner);
  const accounts = new FakeAccounts([a.accountId, 'other-login'].map(id => ({ id, provider: 'claude' as const,
    title: id, configDir: join(home, id), defaultModel: a.model, models: [a, b].map(({ model }) => ({ id: model, model, title: model })) })));
  const h = makeHarness(home, { defaults: { accountId: a.accountId, cwd: home } }, {
    accounts, botContext: () => '',
    resolveBotExecution: rec => {
      const link = rec.botLink;
      const active = link && new BotRepository(root, owner).executionSettingsStateForConversation(link.botId, link.conversationId, rec.id);
      if (active === 'wait') return active;
      return active && { ...link!, operationId: active.operationId, ...active.binding };
    },
  });
  const service = new BotConversations(h.runner, repo, root);
  const initial = service.createWithConversation(randomUUID(), fingerprint, () => ({ name: 'Writer' }));
  const botId = initial.bot.id;
  const accept = (binding: typeof a | typeof b, operationId: string = randomUUID()) => repo.setModelBindingWithReceipt({
    botId, expectedRevision: repo.get(botId).revision, operationId, owner: repo.workspaceIdentity(), generation: fingerprint,
  }, () => binding, () => {});
  const command = (operationId: string = randomUUID()) => ({ botId, conversationId: initial.conversation.id,
    threadId: initial.thread.id, operationId, epoch: repo.workspaceIdentity().epoch, revision: repo.get(botId).revision, fingerprint });
  return { h, root, repo, accounts, service, botId, initial, accept, command };
}

test('R02 invalidates the R04 UUID atomically; replay does not reactivate it or qualify a gap-born chat', () => {
  const { root, repo, service, botId, accept, command } = setup();
  const accepted = accept(a);
  const chat = service.create(botId, randomUUID());
  const selection = (reopened: BotRepository, { id, threadId } = chat) => reopened.executionSettingsForConversation(botId, id, threadId);
  assert.deepEqual(selection(repo), { binding: a, operationId: accepted.operationId });
  const request = command();
  service.chooseInitialModel(request, () => b);
  const reopened = new BotRepository(root, owner);
  assert.deepEqual(reopened.get(botId).modelBinding, b);
  assert.equal(reopened.get(botId).executionSettingsRevision, undefined);
  assert.equal(selection(reopened), undefined);
  const gap = service.create(botId, randomUUID());
  const newer = accept(b);
  assert.equal(service.chooseInitialModel(request, () => assert.fail('exact replay must not resolve again')).operationId, request.operationId);
  assert.equal(selection(repo)?.operationId, newer.operationId);
  assert.equal(selection(repo, gap), undefined);
});

test('an already mismatched format-20 row does not join R02 and R04 identities', () => {
  const { root, repo, service, botId, accept, command } = setup();
  const accepted = accept(a);
  const chat = service.create(botId, randomUUID());
  service.chooseInitialModel(command(), () => b);
  const file = join(root, 'state.json');
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { bots: Array<{ id: string; executionSettingsRevision?: number }> };
  raw.bots.find(bot => bot.id === botId)!.executionSettingsRevision = accepted.revision;
  writeFileSync(file, JSON.stringify(raw));
  const reopened = new BotRepository(root, owner);
  assert.equal(reopened.executionSettingsForConversation(botId, chat.id, chat.threadId), undefined);
  assert.deepEqual(reopened.get(botId).modelBinding, b);
  assert.deepEqual(reopened.setModelBindingWithReceipt({ botId, expectedRevision: accepted.revision - 1, operationId: accepted.operationId,
    owner: repo.workspaceIdentity(), generation: fingerprint }, () => a, () => assert.fail('historical replay wrote')), accepted);
});

test('a protected binding digest cannot be joined to a different execution-settings receipt', () => {
  const { root, service, botId, accept } = setup();
  const first = accept(a);
  const chat = service.create(botId, randomUUID());
  const second = accept(b);
  const file = join(root, 'state.json');
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { executionSettingsReceipts: Array<{ revision: number; operationId: string }> };
  raw.executionSettingsReceipts.find(row => row.revision === second.revision)!.operationId = first.operationId;
  writeFileSync(file, JSON.stringify(raw));
  assert.equal(new BotRepository(root, owner).executionSettingsForConversation(botId, chat.id, chat.threadId), undefined);
});

test('losing a protected receipt holds the input, while an explicit settings clear retires it', () => {
  const { h, root, repo, service, botId, initial, accept } = setup();
  const accepted = accept(a);
  const chat = service.create(botId, randomUUID());
  const file = join(root, 'state.json');
  const saved = readFileSync(file, 'utf8');
  const incomplete = JSON.parse(saved) as { executionSettingsReceipts: unknown[] };
  incomplete.executionSettingsReceipts = [];
  writeFileSync(file, JSON.stringify(incomplete));

  const reopened = new BotRepository(root, owner);
  assert.equal(reopened.executionSettingsStateForConversation(botId, chat.id, chat.threadId), 'wait');
  assert.equal(reopened.executionSettingsStateForConversation(botId, initial.conversation.id, initial.thread.id), undefined);
  assert.throws(() => reopened.reserveConversation(botId, randomUUID()), /settings.*recover/i);
  assert.throws(() => h.runner.send(chat.threadId, 'Hold for the selected model', [], {
    botSource: { kind: 'owner' },
  }), /settings.*recover/i);
  assert.deepEqual(h.store.load(chat.threadId)?.queue, []);
  assert.equal(h.adapter.sessions.length, 0);

  writeFileSync(file, saved);
  repo.setModelBinding(botId, accepted.revision, undefined);
  assert.equal(new BotRepository(root, owner).executionSettingsStateForConversation(botId, chat.id, chat.threadId), undefined);
});

test('R02 and R04 cannot mint different bindings with the same UUID in either order', () => {
  const { repo, service, botId, accept, command } = setup();
  const accepted = accept(a);
  assert.throws(() => service.chooseInitialModel(command(accepted.operationId.toUpperCase()), () => b), /operation.*different/i);
  const initial = command();
  service.chooseInitialModel(initial, () => b);
  assert.throws(() => accept(a, initial.operationId), /operation.*different/i);
  assert.deepEqual(repo.get(botId).modelBinding, b);
});

test('waiting protected input refuses clear, copy, and R02 across restart without losing the input or revision', async () => {
  const { h, root, service, botId, accept, command } = setup();
  const accepted = accept(a);
  const chat = service.create(botId, randomUUID());
  const thread = h.runner.mustGet(chat.threadId);
  h.runner.send(chat.threadId, 'First');
  await tick();
  const session = h.adapter.last;
  session.init(thread.rec.nativeSessionId, a.model);
  const head = h.runner.send(chat.threadId, 'Waiting input', [], { messageId: randomUUID(), botSource: { kind: 'owner' } }).turnId;
  assert.equal(h.store.load(chat.threadId)?.queue[0]?.botExecution, true);
  const before = readFileSync(join(root, 'state.json'), 'utf8');
  const pending = /queued Bot messages/i;
  assert.throws(() => service.conversationModel(botId, accepted.revision, null), pending);
  assert.throws(() => service.conversationModel(botId, accepted.revision, chat.threadId), pending);
  assert.throws(() => service.chooseInitialModel(command(), () => b), pending);
  assert.equal(readFileSync(join(root, 'state.json'), 'utf8'), before);
  await h.runner.shutdown();

  const next = h.restart();
  const current = new BotRepository(root, owner);
  const resumed = new BotConversations(next.runner, current, root);
  assert.throws(() => resumed.conversationModel(botId, accepted.revision, null), pending);
  assert.equal(next.store.load(chat.threadId)?.queue[0]?.turnId, head);
  assert.deepEqual(current.executionSettingsForConversation(botId, chat.id, chat.threadId), { binding: a, operationId: accepted.operationId });
  next.runner.resumeBotExecution(chat.threadId);
  await tick();
  assert.deepEqual(next.adapter.last.sent.map(input => input.id), [head]);
  assert.deepEqual(next.store.load(chat.threadId)?.queue, []);
  const cleared = resumed.conversationModel(botId, accepted.revision, null);
  assert.equal(cleared.revision, accepted.revision + 1);
  assert.equal(cleared.executionSettingsRevision, undefined);
  assert.equal(cleared.modelBinding, undefined);
});

test('profile rejects a run-mode or login switch even when confirmed and preserves same-route saves', () => {
  const { h, repo, botId, accept } = setup();
  const accepted = accept(a);
  const catalog = new BotCreationCatalog(h.runner, true);
  let protectedWrites = 0;
  const port = bindProfileExecutionSettings({ botId, repo, owner: repo.workspaceIdentity(), catalog,
    available: () => true, protect: () => { protectedWrites++; } });
  const view = port.view()!;
  const current = view.roster.models.find(row => row.ref === view.bot.model)!;
  const same = view.roster.models.find(row => row.provider === current.provider && row.id === b.model)!;
  const other = view.roster.models.find(row => row.provider !== current.provider && row.id === b.model && !row.ref.startsWith('local-'))!;
  const local = view.roster.models.find(row => row.ref.startsWith('local-'))!;
  const command = { generation: view.roster.generation, expectedRevision: accepted.revision, operationId: randomUUID() };
  for (const row of [other, local]) {
    assert.throws(() => port.save({ ...command, model: row.ref, changeEngine: true }), /cannot change.*route/i);
  }
  assert.equal(protectedWrites, 0);
  assert.equal(port.save({ ...command, model: same.ref }).operationId, command.operationId);
  assert.equal(protectedWrites, 1);
  assert.deepEqual(repo.get(botId).modelBinding, b);
});

test('the browser adapter never submits a route switch or rebases a same-route draft across login drift', async () => {
  let read = 0;
  let writes = 0;
  const bot = { id: 'bot', name: 'Writer', model: 'one/a', revision: 1 };
  const roster = { generation: 'one', models: ['one/a', 'one/b', 'two/b', 'local-acp-one/default'].map(ref => ({ ref, name: ref })) };
  const state: { current?: ExecutionState } = {};
  const client = profileExecution({ botId: bot.id, request: async (_path, method) => {
    if (method === 'GET') return { bot: read++ ? { ...bot, model: 'two/b', revision: 2 } : bot, roster };
    writes++;
    throw Object.assign(new Error('conflict'), { status: 409 });
  }, reloadProfile: async () => {}, publish: next => { state.current = next; } });
  await client.read();
  const base = { expectedRevision: 1, generation: 'one' };
  assert.equal(await client.save({ ...base, model: 'two/b' }), false);
  assert.equal(await client.save({ ...base, model: 'local-acp-one/default', changeEngine: true }), false);
  assert.equal(writes, 0);
  assert.equal(await client.save({ ...base, model: 'one/b' }), false);
  assert.equal(state.current?.canSaveDraft, false);
  await client.retry();
  assert.equal(writes, 1);
});

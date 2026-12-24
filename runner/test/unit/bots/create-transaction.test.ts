import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRepository, completeBotWorkspaceConversations } from '../../../src/bots/repository.ts';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { activeBotInput } from '../../../src/bots/turn-proof.ts';
import { ThreadStore } from '../../../src/store.ts';
import { ACCOUNTS, FakeAccounts, makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';
import { patiently } from '../../helpers/patience.ts';

const digest = 'a'.repeat(64);
const request = {
  name: '編集者',
  role: '編集',
  instructions: 'Keep the title short.',
  color: 'blue',
  avatar: { shape: 'star' },
  modelBinding: { accountId: 'claude-3', provider: 'claude' as const, model: 'claude-sonnet-4-6', useModelDefaultEffort: true as const },
};

function accountsWithInitialDefault() {
  const fallback = 'claude-haiku-5-5';
  return new FakeAccounts(ACCOUNTS.map(account => ({ ...account, defaultModel: fallback,
    models: [{ id: fallback, model: fallback, title: 'Fixture Haiku' },
      { id: request.modelBinding.model, model: request.modelBinding.model, title: 'Fixture Sonnet' }] })));
}

test('a Bot model selection survives the Thread write failing and is applied once on restart', () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts: accountsWithInitialDefault() });
  const root = join(h.home, 'bots');
  let repo = new BotRepository(root, 'owner');
  const service = new BotConversations(h.runner, repo, root);
  const { thread, bot, conversation } = service.createWithConversation('create', digest, () => ({ name: 'Editor' }));
  const target = { botId: bot.id, conversationId: conversation.id, threadId: thread.id };
  const selection = { ...target, epoch: 1, revision: bot.revision, operationId: crypto.randomUUID(), fingerprint: digest };
  const save = h.store.save.bind(h.store);
  h.store.save = rec => {
    if (rec.botInitialModelOperationId) throw new Error('disk full during selection');
    save(rec);
  };
  assert.throws(() => service.chooseInitialModel(selection, () => request.modelBinding), /disk full/);
  assert.equal(repo.get(bot.id).modelBinding?.model, request.modelBinding.model);
  assert.throws(() => completeBotWorkspaceConversations(readFileSync(join(root, 'state.json'), 'utf8'), repo.workspaceIdentity()), /reserved Bot/);

  const restarted = h.restart();
  repo = new BotRepository(root, 'owner');
  const reopened = new BotConversations(restarted.runner, repo, root);
  reopened.recoverInitialModels(error => { throw error; });
  const original = reopened.chooseInitialModel(selection, () => assert.fail('retry must not resolve a different catalog'));
  assert.equal(restarted.store.load(thread.id)?.botInitialModelOperationId, selection.operationId);
  assert.equal(restarted.runner.get(thread.id).model, request.modelBinding.model);
  restarted.runner.update({ threadId: thread.id, model: 'claude-haiku-5-5' });
  restarted.runner.flush();
  assert.deepEqual(reopened.chooseInitialModel(selection, () => assert.fail('receipt is final')), original);
  assert.equal(restarted.runner.get(thread.id).model, 'claude-haiku-5-5');
  assert.throws(() => reopened.chooseInitialModel({ ...selection, fingerprint: 'b'.repeat(64) }, () => assert.fail('conflict')), /different selection/);
  assert.throws(() => reopened.chooseInitialModel({ ...selection, epoch: 2 }, () => assert.fail('stale owner')), /identity/);
  assert.throws(() => reopened.chooseInitialModel({ ...selection, conversationId: crypto.randomUUID() }, () => assert.fail('wrong conversation')), /initial conversation/);
});

test('a crash after saving the initial model stamp only finishes the existing model receipt', () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts: accountsWithInitialDefault() });
  const root = join(h.home, 'bots');
  let threadApplied = false;
  const repo = new BotRepository(root, 'owner', () => {
    if (threadApplied) throw new Error('stopped before confirming');
  });
  const service = new BotConversations(h.runner, repo, root);
  const { thread, bot, conversation } = service.createWithConversation('create', digest, () => ({ name: 'Editor' }));
  const selection = { botId: bot.id, conversationId: conversation.id, threadId: thread.id,
    epoch: 1, revision: bot.revision, operationId: crypto.randomUUID(), fingerprint: digest };
  const save = h.store.save.bind(h.store);
  h.store.save = rec => {
    save(rec);
    if (rec.botInitialModelOperationId === selection.operationId) threadApplied = true;
  };
  assert.throws(() => service.chooseInitialModel(selection, () => request.modelBinding), /stopped before confirming/);
  assert.equal(h.store.load(thread.id)?.botInitialModelOperationId, selection.operationId);

  const restarted = h.restart();
  const reopenedRepo = new BotRepository(root, 'owner');
  const reopened = new BotConversations(restarted.runner, reopenedRepo, root);
  const apply = restarted.runner.applyInitialBotModel;
  restarted.runner.applyInitialBotModel = () => assert.fail('the applied stamp must prevent a second update');
  assert.throws(() => reopened.resumeInitialModel({ ...selection, epoch: 2 }), /no longer available/);
  assert.deepEqual(reopened.resumeInitialModel(selection), { threadId: thread.id, operationId: selection.operationId });
  restarted.runner.applyInitialBotModel = apply;
  assert.deepEqual(reopenedRepo.pendingInitialModels(), []);
  assert.equal(reopenedRepo.get(bot.id).revision, bot.revision + 1);
  assert.deepEqual(reopened.chooseInitialModel(selection, () => assert.fail('reuse receipt')), { threadId: thread.id, operationId: selection.operationId });
});

test('a saved Bot choice on a vanished login recovers without dispatch and can be replaced', async () => {
  const accounts = accountsWithInitialDefault();
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread, bot, conversation } = service.createWithConversation('create', digest, () => ({ name: 'Editor', kickoffLanguage: 'en' }));
  const selection = { botId: bot.id, conversationId: conversation.id, threadId: thread.id,
    epoch: 1, revision: bot.revision, operationId: crypto.randomUUID(), fingerprint: digest };
  h.store.save = () => { throw new Error('stopped before Thread save'); };
  assert.throws(() => service.chooseInitialModel(selection, () => request.modelBinding), /stopped before/);
  accounts.base = accounts.base.filter(account => account.id !== request.modelBinding.accountId);
  const restarted = h.restart();
  const repo = new BotRepository(root, 'owner');
  const reopened = new BotConversations(restarted.runner, repo, root);
  reopened.recoverInitialModels(error => { throw error; });
  assert.deepEqual(repo.pendingInitialModels(), []);
  assert.equal(restarted.store.load(thread.id)?.accountId, request.modelBinding.accountId);
  await tick();
  assert.equal(restarted.adapter.sessions.length, 0);
  const replacement = { ...selection, operationId: crypto.randomUUID(), revision: repo.get(bot.id).revision, fingerprint: 'b'.repeat(64) };
  reopened.chooseInitialModel(replacement, () => ({ ...request.modelBinding, accountId: 'claude-main' }));
  await patiently(() => restarted.adapter.sessions.length === 1 && restarted.adapter.last.sent.length === 1);
  assert.equal(restarted.adapter.sessions.length, 1);
  assert.equal(restarted.store.load(thread.id)?.accountId, 'claude-main');
  assert.equal(repo.get(bot.id).modelBinding?.accountId, 'claude-main');
});

test('recovery does not reinterpret a saved picker ID as another model’s full ID', async () => {
  const accounts = accountsWithInitialDefault();
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread, bot, conversation } = service.createWithConversation('create', digest, () => ({ name: 'Editor', kickoffLanguage: 'en' }));
  const selection = { botId: bot.id, conversationId: conversation.id, threadId: thread.id,
    epoch: 1, revision: bot.revision, operationId: crypto.randomUUID(), fingerprint: digest };
  h.store.save = () => { throw new Error('stopped before Thread save'); };
  assert.throws(() => service.chooseInitialModel(selection, () => request.modelBinding), /stopped before/);
  accounts.base = accounts.base.map(account => ({ ...account, models: [
    { id: 'different-picker', model: request.modelBinding.model, title: 'Different picker' },
  ] }));
  const restarted = h.restart();
  const repo = new BotRepository(root, 'owner');
  const reopened = new BotConversations(restarted.runner, repo, root);
  assert.deepEqual(reopened.resumeInitialModel(selection), { threadId: thread.id, operationId: selection.operationId });
  assert.equal(restarted.store.load(thread.id)?.explicitModel, 'pickerId');
  assert.deepEqual(repo.pendingInitialModels(), []);
  await tick();
  assert.equal(restarted.adapter.sessions.length, 0);
});

test('a Bot can replace a vanished login without duplicating its saved, undispatched greeting', async () => {
  const accounts = accountsWithInitialDefault();
  accounts.base = accounts.base.map(account => account.id === request.modelBinding.accountId ? { ...account, signedOut: true } : account);
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread, bot, conversation } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  h.runner.threads.get(thread.id)!.rt.editing = true;
  accounts.base = accounts.base.map(account => ({ ...account, signedOut: false }));
  h.runner.releaseHeldBotKickoffs();
  const queued = h.store.load(thread.id)?.queue[0];
  assert.ok(queued?.botInput?.kickoff);
  accounts.base = accounts.base.filter(account => account.id !== request.modelBinding.accountId);
  const restarted = h.restart();
  const reopened = new BotConversations(restarted.runner, new BotRepository(root, 'owner'), root);
  assert.equal(restarted.adapter.sessions.length, 0);
  reopened.chooseInitialModel({ botId: bot.id, conversationId: conversation.id, threadId: thread.id, epoch: 1, revision: bot.revision,
    operationId: crypto.randomUUID(), fingerprint: digest }, () => ({ ...request.modelBinding, accountId: 'claude-main' }));
  await patiently(() => restarted.adapter.sessions.length === 1 && restarted.adapter.last.sent.length === 1);
  assert.equal(restarted.adapter.last.sent.length, 1);
  const log = restarted.store.log(thread.id);
  const admitted = log.read(1, log.lastSeq).filter(event => event.type === 'user.message' && event.botInput?.kickoff);
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0].turnId, queued.turnId);
});

test('an unfinished Bot creation reserves the name and identities without publishing anything', () => {
  const root = tmpDir();
  let repo = new BotRepository(root, 'owner');
  let protections = 0;
  const reserved = repo.reserveCreation('original-create', digest, request, () => { protections++; });
  assert.equal(protections, 1);
  assert.equal(reserved.bot.id, reserved.conversation.botId);
  assert.notEqual(reserved.bot.id, reserved.conversation.threadId);
  assert.notEqual(reserved.conversation.id, reserved.conversation.threadId);
  assert.notEqual(reserved.conversation.threadId, reserved.conversation.sessionId);
  assert.deepEqual(repo.list(), []);
  assert.throws(() => repo.get(reserved.bot.id), /Unknown Bot/);
  assert.throws(() => repo.create({ name: ' 編集者 ' }), /already exists/);
  assert.throws(() => completeBotWorkspaceConversations(readFileSync(join(root, 'state.json'), 'utf8'), repo.workspaceIdentity()), /Finish the reserved Bot/);

  repo = new BotRepository(root, 'owner');
  assert.deepEqual(repo.reserveCreation('original-create', digest, request, () => assert.fail('a retry must not reserve again')), reserved);
  assert.throws(() => repo.reserveCreation('original-create', 'b'.repeat(64), { ...request, color: 'red' }, () => {}), /different Bot creation/);
  assert.throws(() => repo.commitCreation('original-create', reserved.conversation.id), /does not match/);
  assert.deepEqual(repo.list(), []);
});

test('publication commits the selected appearance, model, conversation and receipt together', () => {
  const root = tmpDir();
  let failWrite = false;
  let repo = new BotRepository(root, 'owner', () => {
    if (failWrite) throw new Error('state write failed');
  });
  const reserved = repo.reserveCreation('create', digest, request, () => {});
  failWrite = true;
  assert.throws(() => repo.commitCreation('create', reserved.conversation.threadId), /state write failed/);
  assert.deepEqual(repo.list(), []);
  assert.deepEqual(repo.creation('create', digest), reserved);

  repo = new BotRepository(root, 'owner');
  const receipt = repo.commitCreation('create', reserved.conversation.threadId);
  assert.deepEqual(receipt, { fingerprint: digest, botId: reserved.bot.id, conversationId: reserved.conversation.id, threadId: reserved.conversation.threadId });
  const bot = repo.get(receipt.botId);
  assert.equal(bot.name, request.name);
  assert.equal(bot.revision, 1);
  assert.equal(bot.color, 'blue');
  assert.deepEqual(bot.avatar, { shape: 'star' });
  assert.deepEqual(bot.modelBinding, request.modelBinding);
  assert.equal(repo.matchesConversation(bot.id, receipt.conversationId, receipt.threadId), true);

  repo = new BotRepository(root, 'owner');
  assert.deepEqual(repo.creation('create', digest), receipt);
  assert.deepEqual(repo.commitCreation('create', receipt.threadId), receipt);
  assert.throws(() => repo.creation('create', 'c'.repeat(64)), /different Bot creation/);
  assert.equal(completeBotWorkspaceConversations(readFileSync(join(root, 'state.json'), 'utf8'), repo.workspaceIdentity())[0]?.threadId, receipt.threadId);
});

test('an unsupported supervisor is rejected before reserving a name or writing Bot state', () => {
  const repo = new BotRepository(tmpDir(), 'owner');
  assert.throws(() => repo.reserveCreation('create', digest, request, () => { throw new Error('updated Bot supervisor'); }), /updated Bot supervisor/);
  assert.equal(repo.creation('create', digest), undefined);
  assert.deepEqual(repo.list(), []);
  assert.throws(() => repo.reserveCreation('create', digest, { ...request, avatar: { image: 'data:image/png;base64,AA' } }, () => {}), /photo|image/i);
  assert.equal(repo.creation('create', digest), undefined);
});

test('ThreadStore on either side of a restart hides a staged first conversation until the roster commits', () => {
  const home = tmpDir();
  const h = makeHarness(home);
  const root = join(home, 'bots');
  let repo = new BotRepository(root, 'owner');
  const workspaceId = repo.workspaceId();
  const staged = repo.reserveCreation('create', digest, request, () => {});
  const link = staged.conversation;
  const { rec } = h.runner.draftRecord({ text: '', title: request.name }, {
    id: link.threadId, sessionId: link.sessionId, botLink: { botId: staged.bot.id, conversationId: link.id },
  });
  h.store.stageBotCreation(rec, { workspaceId, operationId: 'create' });
  for (const store of [h.store, new ThreadStore(home)]) {
    assert.equal(store.load(rec.id), undefined);
    assert.deepEqual(store.ids(), []);
    assert.deepEqual(store.loadAll(), { records: [], broken: [], unread: [] });
  }
  const restarted = h.restart();
  assert.equal(restarted.runner.threads.has(rec.id), false);
  assert.deepEqual(restarted.runner.list(), []);
  repo = new BotRepository(root, 'owner');
  assert.equal(restarted.store.stagedBotCreation(rec.id, { workspaceId, operationId: 'other' }), undefined);
  assert.equal(restarted.store.stagedBotCreation(rec.id, { workspaceId, operationId: 'create' })?.nativeSessionId, link.sessionId);
  repo.commitCreation('create', rec.id);
  assert.equal(restarted.store.load(rec.id)?.nativeSessionId, link.sessionId);
  assert.deepEqual(restarted.store.ids(), [rec.id]);
  assert.equal(restarted.restart().runner.threads.has(rec.id), true);
});

test('a retry publishes an initial conversation from disk after the roster write failed', () => {
  const h = makeHarness(tmpDir());
  const root = join(h.home, 'bots');
  let writes = 0;
  let repo = new BotRepository(root, 'owner', () => { if (++writes === 2) throw new Error('state write failed'); });
  const service = new BotConversations(h.runner, repo, root);
  assert.throws(() => service.createWithConversation('create', digest, () => request), /state write failed/);
  const [reserved] = repo.reservedCreations();
  assert.ok(reserved);
  assert.equal(h.runner.threads.has(reserved.conversation.threadId), false);
  assert.equal(h.store.load(reserved.conversation.threadId), undefined);

  const restarted = h.restart();
  repo = new BotRepository(root, 'owner');
  const reopened = new BotConversations(restarted.runner, repo, root);
  const result = reopened.createWithConversation('create', digest, () => assert.fail('a saved reservation supplies its own choices'));
  assert.equal(result.bot.id, reserved.bot.id);
  assert.equal(result.conversation.id, reserved.conversation.id);
  assert.equal(result.thread.id, reserved.conversation.threadId);
  assert.equal(restarted.store.load(result.thread.id)?.nativeSessionId, reserved.conversation.sessionId);
  assert.equal(restarted.store.load(result.thread.id)?.model, request.modelBinding.model);
  assert.equal(restarted.store.load(result.thread.id)?.accountId, request.modelBinding.accountId);
  assert.equal(restarted.store.log(result.thread.id).lastSeq, 0);
  restarted.runner.checkSettings = () => assert.fail('a receipt must not revalidate the model');
  assert.deepEqual(reopened.createWithConversation('create', digest, () => assert.fail('a receipt must not revalidate the form')), result);
  assert.equal(repo.list().length, 1);
  assert.equal(restarted.runner.threads.size, 1);
});

test('the saved reservation can be recovered even if the catalog changes before the first Thread write', () => {
  const h = makeHarness(tmpDir());
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'owner');
  const stage = new BotConversations(h.runner, repo, root);
  h.store.stageBotCreation = () => { throw new Error('disk full after reservation'); };
  assert.throws(() => stage.createWithConversation('create', digest, () => request), /disk full/);
  assert.deepEqual(repo.list(), []);
  const [reservation] = repo.reservedCreations();
  const reopened = h.restart();
  reopened.runner.checkSettings = () => assert.fail('the selected model was resolved before the reservation');
  const recovered = new BotConversations(reopened.runner, new BotRepository(root, 'owner'), root);
  const result = recovered.createWithConversation('create', digest, () => assert.fail('use the saved draft'));
  assert.equal(result.bot.id, reservation.bot.id);
  assert.equal(reopened.store.load(result.thread.id)?.model, request.modelBinding.model);
});

test('the original creation receipt can be reopened after the local view and Runner both restart', () => {
  const h = makeHarness(tmpDir());
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'owner');
  const first = new BotConversations(h.runner, repo, root).createWithConversation('original-view', digest,
    () => ({ ...request, awaitPanelAcknowledgement: true }));
  assert.deepEqual(repo.unacknowledgedCreation(), { operationId: 'original-view', name: first.bot.name, fingerprint: digest });
  assert.throws(() => repo.reserveCreation('another-view', 'b'.repeat(64), { name: 'Another', awaitPanelAcknowledgement: true }, () => {}), /previous Bot creation/);

  const restarted = h.restart();
  const reopened = new BotRepository(root, 'owner');
  const pending = reopened.unacknowledgedCreation();
  assert.ok(pending);
  const same = new BotConversations(restarted.runner, reopened, root).createWithConversation(pending.operationId, pending.fingerprint,
    () => assert.fail('a new view does not need the earlier catalog'));
  assert.deepEqual(same, first);
  reopened.acknowledgeCreation('another-view');
  assert.deepEqual(reopened.unacknowledgedCreation(), pending);
  reopened.acknowledgeCreation(pending.operationId);
  reopened.acknowledgeCreation(pending.operationId);
  const final = new BotRepository(root, 'owner');
  assert.equal(final.unacknowledgedCreation(), undefined);
  assert.equal(final.creation('original-view', digest)?.fingerprint, digest);
});

test('the original kickoff takes the initial brief after publication and an acknowledged turn is not sent twice', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '' });
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'owner');
  const conversations = new BotConversations(h.runner, repo, root);
  const { thread } = conversations.createWithConversation('create', digest,
    () => ({ ...request, kickoffLanguage: 'ja', brief: 'この見出しを編集してください。' }));
  await patiently(() => h.adapter.sessions.length > 0);
  assert.equal(h.adapter.sessions.length, 1);
  const expected = 'The user just created you and sent this first message:\n\nこの見出しを編集してください。\n\nIntroduce yourself in one short line, then help with it.\nWhere your instructions say otherwise, follow them.\nWrite in Japanese.';
  const messages = () => h.store.log(thread.id).read(1, h.store.log(thread.id).lastSeq).filter(e => e.type === 'user.message');
  assert.deepEqual(messages().map(event => event.text), [expected]);
  const visible = h.runner.events(thread.id).events[0];
  assert.equal(visible.type, 'bot.kickoff');
  assert.equal(visible.seq, messages()[0].seq);
  assert.equal('text' in visible, false);
  assert.deepEqual(h.runner.backlog(thread.id).events[0], visible);
  h.adapter.last.init();
  h.adapter.last.result();
  await tick();
  h.runner.flush();
  const next = h.restart();
  new BotConversations(next.runner, new BotRepository(root, 'owner'), root).createWithConversation('create', digest,
    () => assert.fail('the saved Bot owns the original kickoff'));
  await tick();
  assert.equal(next.adapter.sessions.length, 0);
  assert.deepEqual(messages().map(event => event.text), [expected]);
});

test('a model-less Bot holds its greeting and the user can write before it runs', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts: accountsWithInitialDefault() });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ name: 'Editor', kickoffLanguage: 'en' }));
  await tick();
  assert.equal(h.adapter.sessions.length, 0);
  assert.equal(h.store.log(thread.id).lastSeq, 0);
  h.runner.send(thread.id, 'User first.');
  await patiently(() => h.adapter.sessions.length > 0);
  assert.equal(h.adapter.last.opts.model, 'claude-haiku-5-5');
  assert.equal(h.runner.get(thread.id).model, undefined);
  h.adapter.last.init();
  h.adapter.last.result();
  await tick();
  h.runner.flush();
  const restarted = h.restart();
  restarted.runner.update({ threadId: thread.id, model: request.modelBinding.model });
  assert.equal(restarted.runner.get(thread.id).model, request.modelBinding.model);
  await tick();
  assert.equal(restarted.adapter.sessions.length, 0);
  const log = restarted.store.log(thread.id);
  assert.deepEqual(log.read(1, log.lastSeq).filter(e => e.type === 'user.message').map(e => e.text), ['User first.']);
});

test('a retired Bot model uses the last served model for a user send without replacing the saved choice', async () => {
  const accounts = accountsWithInitialDefault();
  accounts.base = accounts.base.map(account => ({ ...account, models: account.models?.map(model =>
    model.id === request.modelBinding.model ? { ...model, effortLevels: ['high'] } : model) }));
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts });
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'owner');
  const service = new BotConversations(h.runner, repo, root);
  const { thread, bot } = service.createWithConversation('create', digest, () => ({
    ...request, modelBinding: { accountId: request.modelBinding.accountId, provider: 'claude', model: request.modelBinding.model, effort: 'high' },
  }));
  const last = 'claude-opus-4-6';
  h.runner.send(thread.id, 'First');
  await patiently(() => h.adapter.sessions.length === 1 && h.adapter.last.sent.length === 1);
  assert.equal(h.adapter.last.opts.effort, 'high');
  h.adapter.last.init(undefined, last);
  h.adapter.last.result();
  await tick();
  accounts.base = accounts.base.map(account => ({ ...account, models: [
    { id: 'claude-haiku-5-5', model: 'claude-haiku-5-5', title: 'Default' },
    { id: last, model: last, title: 'Last used' },
    { id: 'claude-alias', model: request.modelBinding.model, title: 'Different picker' },
  ] }));
  h.runner.send(thread.id, 'Keep working');
  await patiently(() => h.adapter.last.sent.length === 2);
  assert.deepEqual(h.adapter.last.models, [last]);
  assert.deepEqual(h.adapter.last.efforts, [undefined]);
  assert.equal(h.runner.get(thread.id).model, request.modelBinding.model);
  assert.equal(h.runner.get(thread.id).effort, 'high');
  assert.equal(repo.get(bot.id).modelBinding?.model, request.modelBinding.model);
  h.adapter.last.result();
  await tick();
  accounts.base = accounts.base.map(account => ({ ...account, models: [] }));
  assert.throws(() => h.runner.send(thread.id, 'Keep this as my draft'), /Choose a model/);
  assert.equal(h.adapter.last.sent.length, 2);
});

test('a local CLI Bot does not switch to its login default when its selected model is retired', () => {
  const accounts = accountsWithInitialDefault();
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts });
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'owner');
  const service = new BotConversations(h.runner, repo, root);
  const { thread, bot } = service.createWithConversation('create', digest, () => ({
    ...request, modelBinding: { ...request.modelBinding, local: true },
  }));
  accounts.base = accounts.base.map(account => ({ ...account, models: account.models?.filter(model => model.id !== request.modelBinding.model) }));
  assert.throws(() => h.runner.send(thread.id, 'Keep this as my draft'), /Choose a model/);
  assert.equal(repo.get(bot.id).modelBinding?.local, true);
  assert.equal(h.runner.get(thread.id).model, request.modelBinding.model);
  assert.equal(h.store.log(thread.id).lastSeq, 0);
  assert.equal(h.adapter.sessions.length, 0);
});

test('a successful live CLI fallback remains the last model after the default changes and Runner restarts', async () => {
  const accounts = accountsWithInitialDefault();
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => request);
  const selected = request.modelBinding.model;
  h.runner.send(thread.id, 'Before retirement');
  await patiently(() => h.adapter.sessions.length === 1 && h.adapter.last.sent.length === 1);
  h.adapter.last.init(undefined, selected);
  h.adapter.last.result();
  await tick();
  const model = 'claude-haiku-5-5';
  const replacementDefault = 'claude-opus-4-6';
  const models = [model, replacementDefault].map(value => ({ model: value, id: value, title: value }));
  accounts.base = accounts.base.map(account => ({ ...account, models }));
  h.runner.send(thread.id, 'Temporary default');
  await patiently(() => h.adapter.last.sent.length === 2);
  assert.deepEqual(h.adapter.last.models, [model]);
  h.adapter.last.result();
  await tick();
  accounts.base = accounts.base.map(account => ({ ...account, defaultModel: replacementDefault }));
  h.runner.flush();
  const restarted = h.restart();
  restarted.runner.send(thread.id, 'After restart');
  await patiently(() => restarted.adapter.sessions.length === 1 && restarted.adapter.last.sent.length === 1);
  assert.equal(restarted.adapter.last.opts.model, model);
  assert.equal(restarted.runner.get(thread.id).model, selected);
});

test('an unverified CLI default cannot admit the user draft in a new Bot conversation', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '' });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ name: 'Editor', kickoffLanguage: 'en' }));
  assert.throws(() => h.runner.send(thread.id, 'Keep this draft.'), /choose a model/i);
  await tick();
  assert.equal(h.adapter.sessions.length, 0);
  assert.equal(h.store.log(thread.id).lastSeq, 0);
  assert.deepEqual(h.runner.threads.get(thread.id)?.rec.queue, []);
});

test('an unselected Bot uses the newly verified default for its next explicit send', async () => {
  const accounts = accountsWithInitialDefault();
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ name: 'Editor', kickoffLanguage: 'en' }));
  h.runner.send(thread.id, 'First.');
  await patiently(() => h.adapter.sessions.length === 1 && h.adapter.last.sent.length === 1);
  h.adapter.last.init();
  h.adapter.last.result();
  await tick();
  accounts.base = accounts.base.map(account => ({ ...account, defaultModel: request.modelBinding.model }));
  h.runner.send(thread.id, 'Second.');
  await patiently(() => h.adapter.last.sent.length === 2);
  assert.deepEqual(h.adapter.last.models, [request.modelBinding.model]);
  assert.equal(h.adapter.last.sent.length, 2);
  assert.equal(h.runner.get(thread.id).model, undefined);
});

test('a Bot greeting waits for the selected model, then starts when the user picks one', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '' });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ name: 'Editor', kickoffLanguage: 'en' }));
  assert.equal(h.adapter.sessions.length, 0);
  h.runner.update({ threadId: thread.id, model: request.modelBinding.model });
  await patiently(() => h.adapter.sessions.length === 1);
  const log = h.store.log(thread.id);
  const input = log.read(1, log.lastSeq).find(e => e.type === 'user.message');
  assert.equal(input?.text, 'The user just created you. Greet the user in one short message, then ask in one short question what you should focus on.\nWhere your instructions say otherwise, follow them.\nWrite in English.');
});

test('a held greeting releases only when the current Runner is allowed to start it', async () => {
  let owns = false;
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', botKickoffAllowed: () => owns });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  await tick();
  assert.equal(h.adapter.sessions.length, 0);
  owns = true;
  h.runner.releaseBotKickoff(thread.id);
  await patiently(() => h.adapter.sessions.length === 1);
  assert.equal(h.adapter.sessions.length, 1);
});

test('a Bot greeting keeps its selected login while sign-in or usage is blocked', async () => {
  const base = ACCOUNTS.find(account => account.id === request.modelBinding.accountId)!;
  const exhausted = { ...base, usage: { windows: [], readAt: new Date(0).toISOString(), source: 'live' as const, blocked: true } };
  const accounts = new FakeAccounts([ACCOUNTS[0], { ...exhausted, signedOut: true }]);
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  assert.equal(h.adapter.sessions.length, 0);
  accounts.base = [ACCOUNTS[0], { ...exhausted, signedOut: false }];
  h.runner.sendAccounts();
  await tick();
  assert.equal(h.adapter.sessions.length, 0);
  accounts.base = [ACCOUNTS[0], { ...base, signedOut: false }];
  h.runner.sendAccounts();
  await patiently(() => h.adapter.sessions.length === 1);
  assert.equal(h.adapter.last.opts.account.id, base.id);
  assert.equal(h.runner.threads.get(thread.id)?.rec.accountId, base.id);
});

test('restart reuses a logged greeting if the Runner stopped before writing turn.started', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '' });
  const root = join(h.home, 'bots');
  const save = h.store.log.bind(h.store);
  h.store.log = id => {
    const log = save(id);
    const append = log.append.bind(log);
    log.append = event => {
      if (event.type === 'turn.started') throw new Error('Stopped before recording the start');
      append(event);
    };
    return log;
  };
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  await patiently(() => save(thread.id).lastSeq === 1);
  assert.equal(h.adapter.sessions.length, 0);
  h.runner.flush();
  const next = h.restart();
  await patiently(() => next.adapter.sessions.length === 1);
  const log = next.store.log(thread.id);
  assert.deepEqual(log.read(1, log.lastSeq).filter(e => e.type === 'user.message').map(e => e.seq), [1]);
  assert.equal(log.read(1, log.lastSeq).filter(e => e.type === 'turn.started').length, 1);
  assert.equal(JSON.stringify(next.runner.events(thread.id)).includes('The user just created you'), false);
});

test('a refused greeting keeps one input across a restart and only retries after the login returns', async () => {
  const base = ACCOUNTS.find(account => account.id === request.modelBinding.accountId)!;
  const accounts = new FakeAccounts([ACCOUNTS[0], base]);
  let confirmed = false;
  const signIn = { noteRefused: () => false, noteWorked: () => {}, onChange: () => () => {},
    confirmedAfter: (account: typeof base) => account.id === base.id && confirmed };
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts, signIn });
  const root = join(h.home, 'bots');
  const conversations = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = conversations.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  await patiently(() => h.adapter.sessions.length === 1);
  h.adapter.last.init();
  accounts.base = [ACCOUNTS[0], { ...base, signedOut: true }];
  h.adapter.last.result('failed', undefined, 'Sign in again', { errorKind: 'auth' });
  h.runner.flush();

  const after = h.restart();
  assert.equal(after.adapter.sessions.length, 0);
  accounts.base = [ACCOUNTS[0], base];
  after.runner.sendAccounts();
  await tick();
  assert.equal(after.adapter.sessions.length, 0);
  confirmed = true;
  after.runner.releaseHeldBotKickoffs();
  await patiently(() => after.adapter.sessions.length === 1);
  const log = after.store.log(thread.id);
  const events = log.read(1, log.lastSeq);
  const messages = events.filter(e => e.type === 'user.message');
  const starts = events.filter(e => e.type === 'turn.started');
  assert.equal(messages.length, 1);
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0].turnId, starts[1].turnId);
  assert.equal(after.runner.threads.get(thread.id)?.rt.turn?.inputs?.get(starts[1].turnId), messages[0].seq);
  assert.deepEqual(activeBotInput(log, starts[1].turnId), messages[0]);
});

test('a crash after a greeting turn starts but before dispatch keeps its original input', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '' });
  h.runner.deliver = async () => {};
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  const before = h.store.log(thread.id);
  await patiently(() => before.read(1, before.lastSeq).some(e => e.type === 'turn.started'));
  assert.equal(before.read(1, before.lastSeq).some(e => e.type === 'bot.kickoff'), false);
  h.runner.flush();

  const after = h.restart();
  await patiently(() => after.adapter.sessions.length === 1);
  const log = after.store.log(thread.id);
  const events = log.read(1, log.lastSeq);
  assert.equal(events.filter(e => e.type === 'user.message').length, 1);
  assert.equal(events.filter(e => e.type === 'turn.started').length, 2);
  assert.equal(events.filter(e => e.type === 'bot.kickoff' && e.stage === 'dispatch').length, 1);
});

test('a damaged first conversation is never rebuilt as an ordinary Thread from its private input', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '' });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  await patiently(() => h.adapter.sessions.length === 1);
  h.runner.flush();
  const file = join(h.store.threadDir(thread.id), 'thread.json');
  writeFileSync(file, '{ broken');
  const after = h.restart();
  assert.equal(after.runner.threads.has(thread.id), false);
  assert.equal(after.runner.rebuild(thread.id), undefined);
  assert.equal(readFileSync(file, 'utf8'), '{ broken');
});

test('a first conversation damaged after a user wrote first does not lose its Bot ownership', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts: accountsWithInitialDefault() });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ name: 'Editor', kickoffLanguage: 'en' }));
  h.runner.send(thread.id, 'First message from the owner.');
  await patiently(() => h.adapter.sessions.length === 1);
  h.runner.flush();
  const log = h.store.log(thread.id);
  assert.equal(log.read(1, log.lastSeq).some(e => e.type === 'user.message' && e.botInput?.kickoff), false);
  writeFileSync(join(h.store.threadDir(thread.id), 'thread.json'), '{ broken');
  const after = h.restart();
  assert.equal(after.runner.threads.has(thread.id), false);
  assert.equal(after.runner.rebuild(thread.id), undefined);
});

test('a crash beyond the dispatch boundary does not send the greeting again', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '' });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread, bot, conversation } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  await patiently(() => h.adapter.sessions.length === 1 && h.adapter.last.sent.length === 1);
  h.runner.flush();
  const after = h.restart();
  await tick();
  assert.equal(after.adapter.sessions.length, 0);
  assert.equal(after.runner.threads.get(thread.id)?.rec.stoppedMidTurn, undefined);
  const starts = after.runner.events(thread.id).events.filter(e => e.type === 'turn.started');
  assert.equal(starts.length, 1);
  assert.throws(() => after.runner.retryBotKickoff({ threadId: thread.id, botId: bot.id,
    conversationId: conversation.id, failedTurnId: starts[0].turnId }), /no longer available to retry/);
});

test('authentication rejection while starting the CLI keeps the greeting available for recovery', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '' });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  await patiently(() => h.adapter.sessions.length === 1 && h.adapter.last.sent.length === 1);
  h.adapter.last.sink.exited(Object.assign(new Error('The local agent needs a sign-in'), { errorKind: 'auth' }));
  const completed = h.runner.events(thread.id).events.find(e => e.type === 'turn.completed');
  assert.equal(completed?.botKickoffBlocked, 'auth');
  h.runner.releaseBotKickoff(thread.id);
  assert.equal(h.adapter.sessions.length, 1);
  h.runner.releaseBotKickoff(thread.id, true);
  await patiently(() => h.adapter.sessions.length === 2);
  assert.equal(h.runner.events(thread.id).events.filter(e => e.type === 'turn.started').length, 2);
});

test('explicit greeting repair resumes one input and returns the same receipt after a restart', async () => {
  let owns = true;
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', botKickoffAllowed: () => owns });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread, bot, conversation } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  await patiently(() => h.adapter.sessions.length === 1 && h.adapter.last.sent.length === 1);
  h.adapter.last.sink.exited(Object.assign(new Error('The local agent needs a sign-in'), { errorKind: 'auth' }));
  const finished = h.runner.events(thread.id).events.find(event => event.type === 'turn.completed');
  assert.ok(finished?.turnId);
  const action = { threadId: thread.id, botId: bot.id, conversationId: conversation.id, failedTurnId: finished.turnId };
  assert.throws(() => h.runner.retryBotKickoff({ ...action, conversationId: crypto.randomUUID() }), /conversation/i);
  assert.throws(() => h.runner.retryBotKickoff({ ...action, failedTurnId: crypto.randomUUID() }), /retry/i);
  h.runner.flush();
  const after = h.restart();
  owns = false;
  assert.throws(() => after.runner.retryBotKickoff(action), /cannot be repaired here/);
  owns = true;
  const receipt = after.runner.retryBotKickoff(action);
  assert.notEqual(receipt.turnId, action.failedTurnId);
  assert.deepEqual(after.runner.retryBotKickoff(action), receipt);
  await patiently(() => after.adapter.sessions.length === 1);
  after.adapter.last.init();
  await patiently(() => after.adapter.last.sent.length === 1);
  after.adapter.last.result('completed');
  after.runner.flush();
  const restarted = after.restart();
  assert.deepEqual(restarted.runner.retryBotKickoff(action), receipt);
  const log = restarted.store.log(thread.id);
  const events = log.read(1, log.lastSeq);
  assert.equal(events.filter(event => event.type === 'user.message').length, 1);
  assert.equal(events.filter(event => event.type === 'turn.started').length, 2);
});

test('a user writing before an accepted retry starts keeps its receipt without sending it', async () => {
  const h = makeHarness(tmpDir(), {}, { botContext: () => '' });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread, bot, conversation } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  await patiently(() => h.adapter.sessions.length === 1 && h.adapter.last.sent.length === 1);
  h.adapter.last.sink.exited(Object.assign(new Error('Sign in again'), { errorKind: 'auth' }));
  const finished = h.runner.events(thread.id).events.find(event => event.type === 'turn.completed');
  assert.ok(finished?.turnId);
  const action = { threadId: thread.id, botId: bot.id, conversationId: conversation.id, failedTurnId: finished.turnId };
  const state = h.runner.threads.get(thread.id)!;
  state.rt.editing = true;
  const receipt = h.runner.retryBotKickoff(action);
  h.runner.send(thread.id, 'I will write the first message.', [], { queue: true });
  state.rt.editing = false;
  assert.equal(h.runner.kickQueue(state), true);
  await patiently(() => h.adapter.sessions.length === 2);
  h.adapter.last.init();
  await patiently(() => h.adapter.last.sent.length === 1);
  h.adapter.last.result('completed');
  h.runner.flush();
  const restarted = h.restart();
  assert.deepEqual(restarted.runner.retryBotKickoff(action), receipt);
  const log = restarted.store.log(thread.id);
  const events = log.read(1, log.lastSeq);
  assert.ok(events.some(event => event.type === 'bot.kickoff' && event.turnId === receipt.turnId && event.stage === 'cancelled'));
  assert.ok(!events.some(event => event.type === 'turn.started' && event.turnId === receipt.turnId));
  assert.ok(events.some(event => event.type === 'user.message' && event.text === 'I will write the first message.'));
});

for (const window of ['before recording cancellation', 'after recording cancellation'] as const) {
  test(`a restart ${window} keeps the same retry receipt without dispatching`, async () => {
    const h = makeHarness(tmpDir(), {}, { botContext: () => '' });
    const root = join(h.home, 'bots');
    const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
    const { thread, bot, conversation } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
    await patiently(() => h.adapter.sessions.length === 1 && h.adapter.last.sent.length === 1);
    h.adapter.last.sink.exited(Object.assign(new Error('Sign in again'), { errorKind: 'auth' }));
    const finished = h.runner.events(thread.id).events.find(event => event.type === 'turn.completed');
    assert.ok(finished?.turnId);
    const action = { threadId: thread.id, botId: bot.id, conversationId: conversation.id, failedTurnId: finished.turnId };
    const state = h.runner.threads.get(thread.id)!;
    state.rt.editing = true;
    const receipt = h.runner.retryBotKickoff(action);
    if (window === 'before recording cancellation') {
      h.runner.send(thread.id, 'I will write the first message.', [], { queue: true });
      h.runner.flush();
    } else {
      h.runner.flush();
      h.runner.emit(state, { type: 'bot.kickoff', stage: 'cancelled' }, receipt.turnId);
    }
    const restarted = h.restart();
    assert.deepEqual(restarted.runner.retryBotKickoff(action), receipt);
    await tick();
    assert.equal(restarted.adapter.sessions.length, 0);
    const log = restarted.store.log(thread.id);
    const events = log.read(1, log.lastSeq);
    assert.equal(events.filter(event => event.type === 'bot.kickoff' && event.stage === 'cancelled' && event.turnId === receipt.turnId).length, 1);
    assert.ok(!events.some(event => event.type === 'turn.started' && event.turnId === receipt.turnId));
  });
}

test('an account update does not release a greeting stopped by its usage limit', async () => {
  const base = ACCOUNTS.find(account => account.id === request.modelBinding.accountId)!;
  const accounts = new FakeAccounts([ACCOUNTS[0], base]);
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  await patiently(() => h.adapter.sessions.length === 1);
  h.adapter.last.init();
  h.adapter.last.result('failed', undefined, 'Usage limit', { errorKind: 'usageLimit' });
  accounts.base = [ACCOUNTS[0], { ...base, signedOut: false }];
  h.runner.sendAccounts();
  await tick();
  const log = h.store.log(thread.id);
  assert.equal(log.read(1, log.lastSeq).filter(e => e.type === 'turn.started').length, 1);
  h.runner.update({ threadId: thread.id, accountId: ACCOUNTS[0].id, model: request.modelBinding.model });
  await patiently(() => log.read(1, log.lastSeq).filter(e => e.type === 'turn.started').length === 2);
  assert.equal(log.read(1, log.lastSeq).filter(e => e.type === 'user.message').length, 1);
});

test('a greeting with recorded model output is never retried as a rejected login', async () => {
  const base = ACCOUNTS.find(account => account.id === request.modelBinding.accountId)!;
  const accounts = new FakeAccounts([ACCOUNTS[0], base]);
  const h = makeHarness(tmpDir(), {}, { botContext: () => '', accounts });
  const root = join(h.home, 'bots');
  const service = new BotConversations(h.runner, new BotRepository(root, 'owner'), root);
  const { thread } = service.createWithConversation('create', digest, () => ({ ...request, kickoffLanguage: 'en' }));
  await patiently(() => h.adapter.sessions.length === 1);
  h.adapter.last.init();
  await patiently(() => h.adapter.last.sent.length === 1);
  h.adapter.last.text('first-reply', 'I started working on it.');
  h.adapter.last.result('failed', undefined, 'Sign in again', { errorKind: 'auth' });
  accounts.base = [ACCOUNTS[0], { ...base, signedOut: false }];
  h.runner.sendAccounts();
  await tick();
  const log = h.store.log(thread.id);
  assert.equal(log.read(1, log.lastSeq).filter(e => e.type === 'turn.started').length, 1);
  assert.equal(h.runner.threads.get(thread.id)?.rec.botKickoff, undefined);
});

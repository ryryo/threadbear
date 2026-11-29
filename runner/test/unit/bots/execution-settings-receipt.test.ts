import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BotCreationCatalog } from '../../../src/bots/create-catalog.ts';
import { bindProfileExecutionSettings } from '../../../src/bots/profile-panel/execution-settings.ts';
import { BotRepository, rehomeBotWorkspaceState } from '../../../src/bots/repository.ts';
import type { EffortLevel, ModelChoice } from '../../../src/protocol.ts';
import { FakeAccounts, makeHarness } from '../../helpers/fakes.ts';

const model: ModelChoice = {
  id: 'claude-sonnet-4-6', model: 'claude-sonnet-4-6', title: 'Sonnet', effortLevels: ['low', 'high'], defaultEffort: 'high',
};
const ownerRunnerId = 'secret-owner-id';
const accountIds = ['secret-first-account', 'secret-second-account'];
const noWrite = (): never => { throw new Error('unexpected protection callback'); };

test('a Bot with no existing conversation can select its first model in Settings', t => {
  const { repo, first, catalog } = fixture(t);
  let available = true;
  const panel = bindProfileExecutionSettings({ botId: first.id, owner: repo.workspaceIdentity(), repo, catalog,
    available: () => true, canChooseFirstModel: () => available, protect: () => {} });
  const view = panel.view()!;
  assert.equal(view.bot.canChooseFirstModel, true);
  const command = { operationId: randomUUID(), expectedRevision: first.revision, generation: view.roster.generation, model: view.roster.models[0].ref };
  available = false;
  assert.throws(() => panel.save(command), /Choose a model in a Bot conversation first/);
  available = true;
  const accepted = panel.save(command);
  assert.equal(accepted.bot.model, command.model);
  assert.equal(accepted.bot.canChooseFirstModel, undefined);
});

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), 'tb-execution-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = join(root, 'state.json');
  const repo = new BotRepository(root, ownerRunnerId);
  const first = repo.create({ name: 'First' });
  const second = repo.create({ name: 'Second' });
  const accounts = new FakeAccounts(accountIds.map(id => ({
    id, provider: 'claude' as const, title: `${id}@example.test`, configDir: `/secret/${id}`, models: [model],
  })));
  const { runner } = makeHarness(undefined, { defaults: { accountId: accountIds[0], cwd: root } }, { accounts });
  const catalog = new BotCreationCatalog(runner, true);
  const view = catalog.settingsView(undefined);
  const request = {
    owner: repo.workspaceIdentity(), botId: first.id, expectedRevision: first.revision, operationId: randomUUID(),
    generation: view.generation, modelRef: view.models[1].ref, effort: 'low' as EffortLevel | null | undefined,
  };
  const restart = () => new BotRepository(root, ownerRunnerId);
  const bytes = () => fs.readFileSync(file, 'utf8');
  return { root, file, bytes, repo, first, second, accounts, runner, catalog, view, request, restart };
}

test('write failure before the atomic rename leaves no setting or receipt after reopen', t => {
  const { file, bytes, repo, first, catalog, request, restart } = fixture(t);
  const before = bytes();
  const order: string[] = [];
  const rename = fs.renameSync;
  const fail = t.mock.method(fs, 'renameSync', (...args: Parameters<typeof rename>) => {
    if (args[1] !== file) return rename(...args);
    order.push('write');
    throw new Error('simulated disk failure');
  });
  assert.throws(() => catalog.acceptExecutionSettings(repo, request, () => order.push('protect')), /disk failure/);
  assert.deepEqual(order, ['protect', 'write']);
  assert.equal(bytes(), before);
  assert.deepEqual(repo.get(first.id), first);
  fail.mock.restore();
  const reopened = restart();
  assert.deepEqual(reopened.get(first.id), first);
  const receipt = catalog.acceptExecutionSettings(reopened, request, () => {});
  assert.equal(receipt.revision, first.revision + 1);
  assert.equal(restart().get(first.id).modelBinding?.accountId, accountIds[1]);
});

test('response loss replays the exact receipt across reopen and later edits without rewriting either setting', t => {
  const { bytes, repo, first, second, catalog, request, restart } = fixture(t);
  const original = catalog.acceptExecutionSettings(repo, request, () => {});
  assert.deepEqual(original, { botId: first.id, revision: first.revision + 1, operationId: request.operationId, modelRef: request.modelRef, effort: 'low' });
  const newer = repo.update(first.id, original.revision, { role: 'Editor' });
  const other = catalog.acceptExecutionSettings(repo, { ...request, expectedRevision: newer.revision, operationId: randomUUID(), effort: 'high' }, () => {});
  const reopened = restart();
  assert.equal(reopened.get(first.id).modelBinding?.effort, 'high');
  const before = bytes();
  assert.deepEqual(catalog.acceptExecutionSettings(reopened, request, noWrite), original);
  assert.throws(() => catalog.acceptExecutionSettings(reopened, { ...request, effort: 'high' }, noWrite), /operation.*different/i);
  assert.throws(() => catalog.acceptExecutionSettings(reopened, { ...request, botId: second.id }, noWrite), /operation.*different/i);
  const originalBinding = catalog.binding(request.generation, request.modelRef, request.effort);
  assert.ok(originalBinding);
  assert.throws(() => reopened.setModelBindingWithReceipt(request, () => ({ ...originalBinding, accountId: accountIds[0] }), noWrite), /operation.*different/i);
  assert.throws(() => catalog.acceptExecutionSettings(reopened, { ...request, expectedRevision: other.revision }, noWrite), /operation.*different/i);
  assert.throws(() => catalog.acceptExecutionSettings(reopened, { ...request, operationId: randomUUID() }, noWrite), /Reload/);
  assert.throws(() => catalog.acceptExecutionSettings(reopened, { ...request, operationId: 'not-a-uuid' }, noWrite), /uuid/i);
  assert.equal(bytes(), before);
  assert.deepEqual(reopened.get(second.id), second);
});

test('only the original catalog can recover a receipt after its model disappears', t => {
  const { root, file, bytes, repo, accounts, runner, catalog, request } = fixture(t);
  const accepted = catalog.acceptExecutionSettings(repo, request, () => {});
  const before = bytes();
  assert.throws(() => new BotCreationCatalog(runner, true).acceptExecutionSettings(repo, request, noWrite), /operation.*different/i);
  assert.throws(() => catalog.acceptExecutionSettings(repo, { ...request, modelRef: 'expired/ref' }, noWrite), /operation.*different/i);
  accounts.base = accounts.base.slice(0, 1);
  assert.deepEqual(catalog.acceptExecutionSettings(repo, request, noWrite), accepted);
  assert.throws(() => catalog.acceptExecutionSettings(repo, { ...request, operationId: randomUUID() }, noWrite), /Refresh/);
  assert.equal(bytes(), before);

  const nextOwner = 'new-owner';
  fs.writeFileSync(file, rehomeBotWorkspaceState(before, request.owner, nextOwner));
  const moved = new BotRepository(root, nextOwner);
  const current = catalog.settingsView(undefined);
  const next = { ...request, generation: current.generation, modelRef: current.models[0].ref };
  const movedBytes = bytes();
  assert.throws(() => catalog.acceptExecutionSettings(moved, next, noWrite), /ownership changed/);
  assert.throws(() => catalog.acceptExecutionSettings(moved, { ...next, owner: moved.workspaceIdentity() }, noWrite), /operation.*different/i);
  assert.equal(bytes(), movedBytes);
});

test('explicit model default clears an override without pinning the default, distinct from an omitted option', t => {
  const { repo, catalog, view, request, first, restart } = fixture(t);
  assert.throws(() => catalog.acceptExecutionSettings(repo, request, () => { throw new Error('format not protected'); }), /format not protected/);
  assert.deepEqual(repo.get(first.id), first);
  const low = catalog.acceptExecutionSettings(repo, request, () => {});
  const resetRequest = { ...request, expectedRevision: low.revision, operationId: randomUUID(), effort: null };
  const reset = catalog.acceptExecutionSettings(repo, resetRequest, () => {});
  assert.equal(reset.effort, null);
  assert.deepEqual(restart().get(first.id).modelBinding, { provider: 'claude', accountId: accountIds[1], model: model.id, useModelDefaultEffort: true });
  assert.equal(catalog.settingsView(repo.get(first.id).modelBinding).selection.effort, null);
  assert.throws(() => catalog.acceptExecutionSettings(repo, { ...resetRequest, effort: undefined }, noWrite), /operation.*different/i);
  assert.throws(() => catalog.acceptExecutionSettings(repo, { ...resetRequest, operationId: randomUUID(), modelRef: undefined }, noWrite), /Pick a model/);
  assert.throws(() => catalog.acceptExecutionSettings(repo, { ...resetRequest, operationId: randomUUID(), effort: 'medium' }, noWrite), /thinking level/);
  const omitted = catalog.acceptExecutionSettings(repo, { ...resetRequest, expectedRevision: reset.revision, operationId: randomUUID(), effort: undefined }, () => {});
  assert.equal(omitted.effort, undefined);
  const stored = restart().get(first.id).modelBinding;
  assert.deepEqual(stored, { provider: 'claude', accountId: accountIds[1], model: model.id });
  assert.equal(catalog.settingsView(stored).selection.effort, undefined);
  assert.equal(omitted.modelRef, view.models[1].ref);
});

test('settings expose opaque routes only and show effort only from the supplied execution observation', t => {
  const { catalog, view, accounts, repo, request } = fixture(t);
  assert.notEqual(view.models[0].providerName, view.models[1].providerName);
  assert.equal(new Set(view.agents.map(agent => agent.name)).size, 2);
  const receipt = catalog.acceptExecutionSettings(repo, request, () => {});
  const desired = repo.get(request.botId).modelBinding;
  assert.ok(desired);
  const unobserved = catalog.settingsView(desired).selection;
  assert.equal(unobserved.appliedModel, undefined);
  assert.equal(Object.hasOwn(unobserved, 'appliedEffort'), false);
  const observed = catalog.settingsView(desired, { ...desired, effort: 'high' });
  assert.equal(observed.selection.model, view.models[1].ref);
  assert.equal(observed.selection.appliedModel, view.models[1].ref);
  assert.equal(observed.selection.effort, 'low');
  assert.equal(observed.selection.appliedEffort, 'high');
  const modelOnly = catalog.settingsView(desired, { ...desired, effort: undefined }).selection;
  assert.equal(modelOnly.appliedModel, view.models[1].ref);
  assert.equal(modelOnly.appliedEffort, undefined);
  assert.doesNotMatch(JSON.stringify([observed, receipt]), /secret-|\/secret\/|@example\.test|accountId|ownerRunnerId|workspaceId/);
  // Old-account observations stay distinct from the still-available desired choice.
  accounts.base = accounts.base.slice(1);
  const different = catalog.settingsView(desired, { ...desired, accountId: accountIds[0], effort: 'high' });
  assert.equal(different.selection.appliedModel, view.models[0].ref);
  assert.equal(different.selection.modelAvailable, true);
});

test('an observed full CLI model ID maps back to a catalog alias on the same account', t => {
  const { catalog, accounts } = fixture(t);
  const alias = { ...model, id: 'sonnet' };
  accounts.base = accounts.base.map(account => ({ ...account, models: [model, alias] }));
  const saved = { provider: 'claude' as const, accountId: accountIds[0], model: alias.id, effort: 'low' as const };
  const actual = { ...saved, model: model.model, effort: undefined };
  const { generation, selection } = catalog.settingsView(saved, actual);
  assert.equal(selection.modelAvailable, true);
  assert.equal(selection.appliedModel, selection.model);
  assert.equal(selection.appliedEffort, undefined);

  accounts.base = accounts.base.map(account => ({ ...account, models: [alias] }));
  const fromConversation = catalog.settingsView(actual).selection;
  assert.equal(fromConversation.model, selection.model);
  assert.equal(fromConversation.modelAvailable, true);
  const before = catalog.settingsView(saved);
  accounts.base = accounts.base.map(account => ({ ...account, models: [{ ...alias, model: 'claude-sonnet-new' }] }));
  assert.notEqual(catalog.settingsView(saved).generation, before.generation);
  assert.notEqual(catalog.settingsView(saved).generation, generation);
});

test('the existing conversation-default setter keeps its revision and clear semantics without a receipt', t => {
  const { first, repo, bytes } = fixture(t);
  const updated = repo.setModelBinding(first.id, first.revision, { accountId: accountIds[0], provider: 'claude', model: model.id, effort: 'low' });
  assert.equal(updated.revision, first.revision + 1);
  assert.throws(() => repo.setModelBinding(first.id, first.revision, undefined), /Reload/);
  const cleared = repo.setModelBinding(first.id, updated.revision, undefined);
  assert.equal(cleared.revision, updated.revision + 1);
  assert.equal(Object.hasOwn(cleared, 'modelBinding'), false);
  assert.doesNotMatch(bytes(), /executionSettingsReceipts/);
});

test('a profile selection keeps supported effort, rejects route changes, and replays its original command', t => {
  const { repo, first, second, accounts, runner } = fixture(t);
  const nextModel = { ...model, id: 'claude-opus-fixture', model: 'claude-opus-fixture', title: 'Opus' };
  accounts.base = accounts.base.map(account => ({ ...account, models: [model, nextModel] }));
  const catalog = new BotCreationCatalog(runner, true);
  let open = true;
  let protectedWrites = 0;
  const binding = repo.setModelBinding(first.id, first.revision, { accountId: accountIds[0], model: model.id, provider: 'claude', effort: 'low' });
  const panel = bindProfileExecutionSettings({ botId: first.id, owner: repo.workspaceIdentity(), repo, catalog,
    available: () => open, protect: () => { protectedWrites++; } });
  const view = panel.view()!;
  const other = view.roster.models.find(choice => choice.id === nextModel.id && choice.provider === view.bot.model?.split('/')[0])!;
  const otherLogin = view.roster.models.find(choice => choice.id === nextModel.id && !choice.ref.startsWith('local-acp-') &&
    choice.provider !== other.provider)!;
  const local = view.roster.models.find(choice => choice.id === nextModel.id && choice.ref.startsWith('local-acp-'))!;
  const common = { operationId: randomUUID(), expectedRevision: binding.revision, generation: view.roster.generation };
  assert.throws(() => panel.save({ ...common, model: local.ref }), /cannot change.*route/i);
  assert.throws(() => panel.save({ ...common, model: otherLogin.ref }), /cannot change.*route/i);
  assert.throws(() => panel.save({ ...common, expectedModel: other.ref, effort: null }), /changed/i);
  assert.equal(protectedWrites, 0);
  const saved = panel.save({ ...common, model: other.ref });
  assert.equal(saved.bot.effort, 'low');
  assert.equal(saved.bot.appliedModel, undefined);
  const reset = panel.save({ operationId: randomUUID(), expectedRevision: saved.bot.revision, generation: saved.roster.generation,
    expectedModel: saved.bot.model!, effort: null });
  assert.equal(reset.bot.effort, null);
  assert.equal(panel.save({ ...common, model: other.ref }).bot.revision, reset.bot.revision);
  assert.equal(repo.get(first.id).executionSettingsRevision, reset.bot.revision);
  assert.deepEqual(repo.get(second.id), second);
  assert.equal(protectedWrites, 2);
  open = false;
  assert.equal(panel.view(), undefined);
  assert.throws(() => panel.save({ ...common, model: other.ref }), /Reopen/);
});

test('a failed current-view read after acceptance keeps the same settings receipt retryable', t => {
  const { repo, first, catalog, view } = fixture(t);
  const configured = repo.setModelBinding(first.id, first.revision, catalog.binding(view.generation, view.models[0].ref, undefined));
  let failRead = true;
  let writes = 0;
  const panel = bindProfileExecutionSettings({
    botId: first.id, owner: repo.workspaceIdentity(), repo, catalog, available: () => true, protect: () => { writes++; },
    observed: () => {
      if (failRead) throw new Error('simulated observation read failure');
      return undefined;
    },
  });
  const command = { operationId: randomUUID(), expectedRevision: configured.revision, generation: view.generation, model: view.models[0].ref };
  assert.throws(() => panel.save(command), { name: 'ProfileExecutionUnconfirmed' });
  assert.equal(repo.get(first.id).revision, configured.revision + 1);
  failRead = false;
  assert.equal(panel.save(command).operationId, command.operationId);
  assert.equal(writes, 1);
});

test('only a conversation created with a protected execution selection inherits later Bot settings', t => {
  const { repo, first, second, catalog, request, restart } = fixture(t);
  const reserve = (name: string) => {
    const row = repo.reserveConversation(first.id, name);
    return repo.confirmConversation(name, row.threadId);
  };
  const legacy = reserve('legacy');
  const accepted = catalog.acceptExecutionSettings(repo, request, () => {});
  const inherited = reserve('inherited');
  const attach = repo.reserveAttachment(first.id, accepted.revision, randomUUID(), randomUUID(), 'attached');
  const attached = repo.confirmConversation(attach.operationId, attach.threadId);
  const current = catalog.acceptExecutionSettings(repo, { ...request, operationId: randomUUID(), expectedRevision: accepted.revision, effort: null }, () => {});
  const reopened = restart();
  const selection = (conversation: typeof inherited, threadId = conversation.threadId, botId = first.id) =>
    reopened.executionSettingsForConversation(botId, conversation.id, threadId);
  assert.equal(selection(legacy), undefined);
  assert.equal(selection(attached), undefined);
  assert.equal(selection(inherited, randomUUID()), undefined);
  assert.equal(selection(inherited, inherited.threadId, second.id), undefined);
  assert.deepEqual(selection(inherited), {
    operationId: current.operationId,
    binding: { provider: 'claude', accountId: accountIds[1], model: model.id, useModelDefaultEffort: true },
  });
});

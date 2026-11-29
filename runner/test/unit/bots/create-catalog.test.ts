import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BotCreationCatalog } from '../../../src/bots/create-catalog.ts';
import { FakeAccounts, makeHarness } from '../../helpers/fakes.ts';

const model = { id: 'claude-sonnet-4-6', model: 'claude-sonnet-4-6', title: 'Sonnet', effortLevels: ['high' as const] };

test('the creation catalog binds the same model on two logins to separate choices', () => {
  const accounts = new FakeAccounts([
    { id: 'first', provider: 'claude', title: 'First login', configDir: '/secret/first', email: 'first@example.test', models: [model], defaultModel: model.id },
    { id: 'second', provider: 'claude', title: 'Second login', configDir: '/secret/second', email: 'second@example.test', models: [model] },
  ]);
  const { runner } = makeHarness(undefined, { defaults: { accountId: 'first', cwd: process.cwd() } }, { accounts });
  const catalog = new BotCreationCatalog(runner);
  const view = catalog.view();
  const [first, second] = view.models;
  assert.notEqual(first.ref, second.ref);
  assert.notEqual(view.agents[0].route, view.agents[1].route);
  assert.ok(view.agents.every(agent => /^local-acp-claude-code-[a-f0-9]{24}$/.test(agent.route)));
  assert.equal(view.defaultModel, first.ref);
  assert.deepEqual(second.reasoning?.efforts, [{ id: 'high', name: 'High' }]);
  assert.doesNotMatch(JSON.stringify(view), /configDir|\/secret\/|@example\.test|accountId/);
  assert.deepEqual(catalog.binding(view.generation, second.ref, null), {
    provider: 'claude', accountId: 'second', model: model.id, useModelDefaultEffort: true,
  });
  assert.deepEqual(catalog.binding(view.generation, second.ref, undefined), {
    provider: 'claude', accountId: 'second', model: model.id,
  });
  assert.equal(catalog.binding(view.generation, view.agents[1].route + '/default', undefined)?.accountId, 'second');
  assert.throws(() => catalog.binding(view.generation, second.ref, 'low'), /thinking level/);
  accounts.base = accounts.base.slice(0, 1);
  assert.throws(() => catalog.binding(view.generation, second.ref, 'high'), /Refresh/);
});

test('a saved selection from another creation lease cannot resolve on this lease', () => {
  const accounts = new FakeAccounts([
    { id: 'first', provider: 'claude', title: 'First login', configDir: '/secret/first', models: [model] },
  ]);
  const { runner } = makeHarness(undefined, {}, { accounts });
  const first = new BotCreationCatalog(runner);
  const view = first.view();
  assert.equal(first.binding(view.generation, undefined, undefined), undefined);
  assert.throws(() => first.binding(view.generation, undefined, 'high'), /Pick a model/);
  assert.throws(() => new BotCreationCatalog(runner).binding(view.generation, view.models[0].ref, 'high'), /Refresh/);
});

test('the first-model card only offers listed models and never revives a retired default', () => {
  const known = { id: 'first', provider: 'claude' as const, title: 'First login', configDir: '/secret/first', defaultModel: model.id };
  const accounts = new FakeAccounts([known]);
  const { runner } = makeHarness(undefined, {}, { accounts });
  const form = new BotCreationCatalog(runner);
  const card = new BotCreationCatalog(runner, true);
  assert.ok(form.view().models.length > 0);
  assert.deepEqual(card.view().models, []);
  accounts.base = [{ ...known, models: [model] }];
  const view = card.view();
  assert.ok(view.models.length > 0);
  accounts.base = [{ ...known, models: [] }];
  assert.deepEqual(form.view().models, []);
  assert.deepEqual(card.view().models, []);
  assert.throws(() => card.binding(view.generation, view.models[0].ref, undefined), /Refresh/);
});

test('the owner settings project the saved and applied route without disclosing login identity', () => {
  const local = { id: 'owner-local-login', provider: 'claude' as const, title: 'Local editor', configDir: '/secret/local', email: 'local@example.test', models: [model] };
  const hosted = { ...local, id: 'owner-second-login', title: 'Second editor' };
  const accounts = new FakeAccounts([local, hosted]);
  const { runner } = makeHarness(undefined, {}, { accounts });
  const catalog = new BotCreationCatalog(runner);
  const view = catalog.view();
  const engine = view.agents[0].route;
  const saved = catalog.binding(view.generation, engine + '/default', null);
  const applied = catalog.binding(view.generation, view.models[1].ref, 'high');
  const settings = catalog.settingsView(saved, applied);
  assert.equal(settings.selection.engine, engine);
  assert.equal(settings.selection.effort, null);
  assert.equal(settings.selection.modelAvailable, true);
  assert.equal(settings.selection.appliedModel, view.models[1].ref);
  assert.ok(settings.models.some(item => item.ref === settings.selection.model && item.id === model.id));
  assert.doesNotMatch(JSON.stringify(settings), /owner-(local|second)-login|\/secret|@example.test|accountId/);
  accounts.base = [hosted];
  const after = catalog.settingsView(saved, undefined);
  assert.equal(after.selection.model, settings.selection.model);
  assert.equal(after.selection.engine, engine);
  assert.equal(after.selection.modelAvailable, false);
  assert.equal(after.selection.appliedModel, undefined);
  assert.throws(() => catalog.binding(after.generation, after.selection.model, undefined), /Refresh/);
  assert.notEqual(new BotCreationCatalog(runner).settingsView(saved).selection.model, after.selection.model);
});

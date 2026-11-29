import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotCreationCatalog } from '../../../src/bots/create-catalog.ts';
import { bindProfileExecutionSettings } from '../../../src/bots/profile-panel/execution-settings.ts';
import { canPickExecutionModel } from '../../../src/bots/profile-panel/settings-port/profile-execution.mjs';
import { BotRepository } from '../../../src/bots/repository.ts';
import { FakeAccounts, makeHarness, tmpDir } from '../../helpers/fakes.ts';

test('a catalog default does not authorize a model write for a Bot with no known route', () => {
  const home = tmpDir();
  const repo = new BotRepository(join(home, 'bots'), 'owner');
  const bot = repo.create({ name: 'Unconfigured' });
  const { runner } = makeHarness(home, {}, { accounts: new FakeAccounts([{ id: 'claude-3', provider: 'claude', title: 'Default login',
    configDir: home, models: [{ id: 'model-a', model: 'model-a', title: 'Model A' }] }]) });
  const catalog = new BotCreationCatalog(runner, true);
  const panel = bindProfileExecutionSettings({ repo, botId: bot.id, owner: repo.workspaceIdentity(), catalog,
    available: () => true, protect: () => assert.fail('unbound route must not write') });
  const view = panel.view()!;
  const model = view.roster.defaultModel!;
  assert.ok(model);
  assert.throws(() => panel.save({ model, operationId: randomUUID(), expectedRevision: bot.revision, generation: view.roster.generation }),
    /choose.*conversation/i);
  assert.equal(canPickExecutionModel(view.bot, view.roster, model), false);
  assert.deepEqual(repo.get(bot.id), bot);
});

test('a pre-fix conversation born between an unreceipted clear and new protected save does not inherit', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'owner');
  const { id } = repo.create({ name: 'Writer' });
  const binding = { provider: 'claude', accountId: 'a', model: 'x' } as const;
  const save = () => repo.setModelBindingWithReceipt({ botId: id, owner: repo.workspaceIdentity(), expectedRevision: repo.get(id).revision,
    generation: 'a'.repeat(64), operationId: randomUUID() }, () => binding, () => {});
  const chat = (operation: string) => repo.confirmConversation(operation, repo.reserveConversation(id, operation).threadId);
  const first = save();
  const verified = chat('protected');
  repo.setModelBinding(id, first.revision, undefined);
  const gap = chat('gap');
  const current = save();
  const file = join(root, 'state.json');
  const raw = JSON.parse(readFileSync(file, 'utf8')) as { conversations: { executionSettingsAtCreation?: string | null }[] };
  for (const row of raw.conversations) delete row.executionSettingsAtCreation;
  writeFileSync(file, JSON.stringify(raw));
  const reopened = new BotRepository(root, 'owner');
  assert.equal(reopened.executionSettingsForConversation(id, verified.id, verified.threadId)?.operationId, current.operationId);
  assert.equal(reopened.executionSettingsForConversation(id, gap.id, gap.threadId), undefined);
});

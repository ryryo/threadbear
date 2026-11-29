import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRepository } from '../../../src/bots/repository.ts';
import { DeviceBotWorkspace } from '../../../src/bots/device-workspace.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';

test('a device sees only eligible Bot records with scrubbed text, and must name the current workspace and epoch', () => {
  const repo = new BotRepository(join(tmpDir(), 'bots'), 'owner');
  const bot = repo.create({ name: 'Editor', instructions: 'Avoid the SAMPLE_VALUE in outputs' });
  const privateBot = repo.create({ name: 'Hidden', instructions: 'Do not leave this Runner' });
  repo.setPrivate(privateBot.id, privateBot.revision, '/private-fixture', 'private', [], () => {});
  let isPrimary = true;
  const workspace = new DeviceBotWorkspace(repo, () => isPrimary, () => {});
  const view = workspace.snapshot(value => value.replaceAll('SAMPLE_VALUE', '[removed]'));
  assert.deepEqual(view.profiles.map(item => item.name), ['Editor']);
  assert.equal(view.profiles[0]?.instructions, 'Avoid the [removed] in outputs');
  const command = {
    workspaceId: view.workspaceId, epoch: view.epoch,
    botId: bot.id, expectedRevision: bot.revision, operationId: 'same', settings: { name: 'Copy Editor' },
  };
  assert.throws(() => workspace.edit({ ...command, epoch: view.epoch + 1 }), /workspace changed/);
  assert.throws(() => workspace.edit({ ...command, botId: privateBot.id }), /unavailable/);
  isPrimary = false;
  assert.throws(() => workspace.edit(command), /primary/);
  assert.equal(repo.get(bot.id).name, 'Editor');
});

test('a paired device gets the same title as other non-local views of a locally approved Task', async t => {
  const h = makeHarness();
  const home = realpathSync.native(h.home);
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'local');
  const writer = repo.create({ name: 'Editor' });
  const runtime = new BotRuntime({ home, runner: () => h.runner, owner: () => 'local',
    enabled: () => true, guarded: () => true, owns: () => true, canChangePrivacy: () => true });
  process.connected ??= false;
  t.mock.property(process, 'connected', true);
  process.send ??= () => false;
  t.mock.property(process, 'send', () => false);
  t.mock.property(process, 'env', { ...process.env, THREADBEAR_SUPERVISED: '1', THREADBEAR_BOT_FORMAT_GUARD: '1',
    THREADBEAR_BOT_FORMAT_HOME: home, THREADBEAR_BOT_FORMAT_GUARD_VERSION: '26' });
  t.after(() => h.runner.shutdown());
  const rows = [
    { title: 'Ordinary public Task' },
    { title: 'Local work folder title', localGroupFolder: true },
    { title: 'Owning desktop approval title', localGroupTask: true },
  ].map(row => ({ ...row, id: randomUUID(), threadId: randomUUID(), botId: writer.id, revision: 1,
    state: { status: 'completed', outcome: { summary: 'Done' } } }));
  writeFileSync(join(root, 'tasks.json'), JSON.stringify(rows));
  const snapshot = runtime.devices().snapshot(String);
  for (const [row, expected] of rows.map((row, index) => [row, index ? 'Group Task' : row.title] as const)) {
    assert.deepEqual(snapshot.tasks.find(task => task.id === row.id),
      { id: row.id, botId: writer.id, threadId: row.threadId, title: expected, status: 'completed', revision: 1 });
  }
});

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';

test('Group memory remains readable without a keeper after its listed admin changes team', async t => {
  const h = makeHarness(tmpDir());
  t.after(() => h.runner.shutdown());
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const admin = repo.create({ name: 'Editor' });
  const groups = new BotGroups({ runner: h.runner, owns: () => true, store: new GroupStore(root, repo, () => {}) });
  const group = groups.create({ title: 'Editorial', teamId: repo.workspaceId(), memberIds: [admin.id], adminId: admin.id });
  repo.createTeam('Another team', [admin.id], h.runner.isoNow());
  const runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'runner', enabled: () => true,
    guarded: () => true, owns: () => true });
  t.mock.method(runtime, 'groupsAvailable', () => true);
  t.mock.method(runtime, 'groups', () => groups);
  const control = runtime.profilePanelControl();
  const lease = await control.open({ groupId: group.id }, () => true, () => {});
  t.after(() => control.close({ id: lease.id }));
  const origin = new URL(lease.url).origin;
  const response = await fetch(origin + '/api/memory-view', {
    method: 'POST', body: JSON.stringify({ language: 'ja', summarize: false }),
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Threadbear-Profile': lease.id },
  });
  assert.equal(response.status, 200);
  const view = await response.json() as { canAsk: boolean };
  assert.equal(view.canAsk, false);
});

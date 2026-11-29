import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { groupMethods } from '../../../src/bots/group-rpc.ts';
import { GroupStore, type Group } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { makeHarness } from '../../helpers/fakes.ts';

test('an old Group view cannot clear or silently reassign the admin, and it can still list other Groups', async t => {
  const h = makeHarness();
  t.after(() => h.runner.shutdown());
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const a = repo.create({ name: 'Editor' });
  const b = repo.create({ name: 'Writer' });
  const groups = new BotGroups({ runner: h.runner, owns: () => true,
    store: new GroupStore(root, repo, () => {}, atomicWriteFileSync, () => true) });
  const create = (title: string) => groups.create({ title, teamId: repo.workspaceId(), memberIds: [a.id, b.id],
    adminId: a.id, mode: 'everyone', ceiling: 'plan' });
  const selected = create('Selected');
  const other = create('Other');
  const rpc = groupMethods(() => groups, () => {});
  const update = { groupId: selected.id, expectedRevision: selected.revision };
  assert.throws(() => rpc['bots.groups.update']({ ...update, changes: { adminId: null } }), /updated local desktop/i);
  assert.throws(() => rpc['bots.groups.update']({ ...update, changes: { memberIds: [b.id] } }), /updated local desktop/i);
  assert.equal(groups.read(selected.id).group.revision, selected.revision);
  const { group: cleared } = await rpc['bots.groups.update']({ ...update, optionalAdmin: true, changes: { adminId: null } }) as { group: Group };
  assert.equal(cleared.adminId, null);
  assert.equal(cleared.mode, 'everyone');
  assert.equal(cleared.ceiling, 'plan');
  assert.throws(() => rpc['bots.groups.read']({ groupId: selected.id }), /updated local desktop/i);
  const old = rpc['bots.groups.list']({}) as { groups: Group[]; requiresUpdate: boolean };
  assert.deepEqual(old.groups, [other]);
  assert.equal(old.requiresUpdate, true);
  const latest = rpc['bots.groups.list']({ optionalAdmin: true }) as { groups: Group[] };
  assert.equal(latest.groups.find(group => group.id === selected.id)?.adminId, null);
  const { group: reset } = await rpc['bots.groups.update']({ groupId: selected.id, expectedRevision: cleared.revision,
    optionalAdmin: true, changes: { adminId: b.id } }) as { group: Group };
  assert.equal(reset.adminId, b.id);
  assert.equal(reset.mode, cleared.mode);
  assert.equal(reset.ceiling, cleared.ceiling);
});

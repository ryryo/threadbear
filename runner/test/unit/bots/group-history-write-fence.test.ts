import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { GroupHistoryWriteFence } from '../../../src/bots/group-history-write-fence.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { botMethods } from '../../../src/bots/rpc.ts';
import type { BotConversations } from '../../../src/bots/conversations.ts';
import { ProfilePanelServer } from '../../../src/bots/profile-panel.ts';
import { teamMethods } from '../../../src/bots/team-rpc.ts';
import type { BotTeams } from '../../../src/bots/teams.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';

function fixture(t: TestContext) {
  const home = tmpDir(), root = join(home, 'bots');
  const runner = makeHarness(home).runner;
  t.after(() => runner.shutdown());
  const fence = new GroupHistoryWriteFence();
  const repo = new BotRepository(root, 'runner', undefined, fence);
  const one = repo.create({ name: '一人目' }).id, two = repo.create({ name: '二人目' }).id;
  const open = () => new GroupStore(root, repo, () => {}, atomicWriteFileSync, () => true, () => true, undefined, fence);
  const groups = new BotGroups({ runner, owns: () => true, store: open() });
  const group = groups.create({ title: '案内', teamId: repo.workspaceId(), memberIds: [one, two], adminId: one });
  const book = () => open().get(group.id);
  const binding = (current = () => true) => ({ owner: repo.workspaceIdentity(), assertCurrent: () => {
    if (!current()) throw new Error('The Group settings lease is no longer current.');
    return true as const;
  } });
  return { fence, groups, group, one, two, book, binding, repo, root };
}

test('Group removes a participant only after revoke acknowledgement, preserving a concurrent ledger append', async t => {
  const f = fixture(t);
  const ack = Promise.withResolvers<boolean>();
  let revocations = 0;
  const grant = { revoke: () => { revocations++; return ack.promise; } };
  assert.equal(f.fence.track(grant), true);
  assert.equal(f.fence.mayServe(grant), true);
  const remove = f.groups.update(f.group.id, f.group.revision, { memberIds: [f.one] });
  assert.equal(f.fence.mayServe(grant), false);
  assert.equal(f.fence.track({ revoke: async () => true }), false);
  assert.deepEqual(f.book().group.memberIds, [f.one, f.two]);
  const appended = f.groups.store.change(f.group.id, book =>
    f.groups.store.append(book, 'stopped', '2026-11-29T05:20:00.000Z', {}));
  ack.resolve(true);
  assert.deepEqual((await remove).group.memberIds, [f.one]);
  assert.equal(revocations, 1);
  assert.ok(f.book().events.some(row => row.id === appended.id));
  assert.equal(f.fence.mayServe(grant), false);
});

test('Group settings recheck selection and revision after sharing an outstanding revoke', async t => {
  const f = fixture(t);
  const ack = Promise.withResolvers<boolean>();
  const called = Promise.withResolvers<void>();
  let requests = 0, selected = true;
  f.fence.track({ revoke: () => { requests++; called.resolve(); return ack.promise; } });
  const input = { expectedRevision: f.group.revision, operationId: randomUUID(), changes: { notice: '更新' } };
  const expired = assert.rejects(f.groups.updateSettings(f.group.id, input, f.binding(() => selected)), /lease/);
  const rename = f.groups.update(f.group.id, f.group.revision, { title: '別名' });
  const stale = assert.rejects(f.groups.update(f.group.id, f.group.revision, { title: '遅い更新' }), /changed/);
  await called.promise;
  selected = false;
  assert.equal(f.book().group.notice, undefined);
  ack.resolve(true);
  await Promise.all([expired, rename, stale]);
  assert.equal(requests, 1);
  assert.equal(f.book().group.title, '別名');
  assert.equal(f.book().group.notice, undefined);
});

test('a lost revoke acknowledgement keeps metadata and the old generation blocked until a confirmed retry', async t => {
  const f = fixture(t);
  let requests = 0;
  const grant = { revoke: async () => { if (++requests === 1) throw new Error('lost'); return true; } };
  f.fence.track(grant);
  const settings = { expectedRevision: f.group.revision, operationId: randomUUID(), changes: { notice: '保留中' } };
  await assert.rejects(f.groups.updateSettings(f.group.id, settings, f.binding()), /Retry/);
  assert.equal(f.book().group.notice, undefined);
  assert.equal(f.fence.mayServe(grant), false);
  assert.equal(f.fence.track({ revoke: async () => true }), false);
  assert.equal((await f.groups.updateSettings(f.group.id, settings, f.binding())).status, 'saved');
  assert.equal(f.book().group.notice, '保留中');
  f.fence.track({ revoke: async () => { throw new Error('receipt replay must not revoke'); } });
  assert.equal((await f.groups.updateSettings(f.group.id, settings, f.binding())).status, 'saved');
  assert.equal(requests, 2);
});

test('pin and hide do not revoke Group history, while archival and direct visible writes cannot bypass the guard', async t => {
  const f = fixture(t);
  const grant = { revoke: async () => false };
  f.fence.track(grant);
  const pinned = await f.groups.updateSettings(f.group.id, {
    expectedRevision: f.group.revision, operationId: randomUUID(), changes: { pinned: true },
  }, f.binding());
  assert.equal(pinned.status, 'saved');
  assert.equal(f.fence.mayServe(grant), true);
  assert.throws(() => f.groups.store.update(f.group.id, pinned.group.revision, { title: '迂回' }), /history/i);
  await assert.rejects(f.groups.archive(f.group.id, pinned.group.revision), /Retry/);
  assert.equal(f.book().group.title, '案内');
  assert.equal(f.book().group.archivedAt, undefined);
  assert.equal(f.fence.mayServe(grant), false);
});

test('Team creation and reassignment wait before changing Group eligibility, outside the Group book', async t => {
  const f = fixture(t);
  const disk = () => new BotRepository(f.root, 'runner');
  const now = () => '2026-11-29T05:30:00.000Z';
  const methods = teamMethods(() => ({
    repo: f.repo,
    get teams(): BotTeams { throw new Error('Team creation does not use the agent tools'); },
    protect: () => {}, now, setCeiling: async () => {},
  }));
  const revoke = Promise.withResolvers<boolean>();
  let calls = 0;
  f.fence.track({ revoke: () => { calls++; return revoke.promise; } });
  const creating = methods['bots.teams.create']({ memberIds: [f.two], title: '追加のTeam' });
  assert.equal(disk().teamIdForBot(f.two), f.group.teamId);
  assert.throws(() => f.repo.createTeam('Unconfirmed', [f.one], now()), /history/i);
  revoke.resolve(true);
  const created = await creating as { team: { id: string; revision: number } };
  assert.equal(disk().teamIdForBot(f.two), created.team.id);
  assert.equal(calls, 1);
  assert.equal(f.groups.store.member(f.book().group, f.two), undefined);

  const revert = Promise.withResolvers<boolean>();
  f.fence.track({ revoke: () => { calls++; return revert.promise; } });
  const moved = methods['bots.teams.update']({ teamId: created.team.id, expectedRevision: created.team.revision, memberIds: [] });
  assert.equal(disk().teamIdForBot(f.two), created.team.id);
  revert.resolve(true);
  const restored = await moved as { team: { id: string; revision: number } };
  assert.equal(disk().teamIdForBot(f.two), f.group.teamId);
  assert.equal(f.groups.store.member(f.book().group, f.two)?.id, f.two);
  assert.equal(calls, 2);

  f.fence.track({ revoke: async () => { throw new Error('A name-only change must not revoke history'); } });
  await methods['bots.teams.update']({ teamId: restored.team.id, expectedRevision: restored.team.revision, title: '表示名のみ' });
  assert.equal(disk().team(restored.team.id).title, '表示名のみ');
});

test('owner Bot badge edits revoke history, while instructions do not affect Group display', async t => {
  const f = fixture(t);
  const disk = () => new BotRepository(f.root, 'runner').get(f.two);
  const methods = botMethods(() => ({
    repo: f.repo,
    get conversations(): BotConversations { throw new Error('This profile edit does not use a conversation'); },
  }));
  const revoke = Promise.withResolvers<boolean>();
  let calls = 0;
  f.fence.track({ revoke: () => { calls++; return revoke.promise; } });
  await methods['bots.update']({ botId: f.two, expectedRevision: disk().revision, instructions: '既存の指示欄' });
  assert.equal(calls, 0);
  assert.equal(disk().instructions, '既存の指示欄');
  const role = methods['bots.update']({ botId: f.two, expectedRevision: disk().revision, role: '新しい担当' });
  assert.equal(disk().role, '');
  revoke.resolve(true);
  await role;
  assert.equal(calls, 1);
  assert.equal(disk().role, '新しい担当');
});

test('closing the original profile panel during revocation cannot save a badge or disclose its response', async t => {
  const f = fixture(t);
  const disk = () => new BotRepository(f.root, 'runner').get(f.two);
  const panel = new ProfilePanelServer({
    read: id => f.repo.get(id), countMemory: () => 0,
    update: (id, revision, patch, current) => f.repo.writeAfterHistoryRevoked(() => {
      if (!current()) throw new Error('The selection expired.');
      return f.repo.update(id, revision, patch);
    }),
  });
  t.after(() => panel.dispose());
  const pane = await panel.open(f.two, () => true, () => {});
  const url = new URL('/api/profile', pane.url);
  const revoke = Promise.withResolvers<boolean>();
  const requested = Promise.withResolvers<void>();
  f.fence.track({ revoke: () => { requested.resolve(); return revoke.promise; } });
  const response = fetch(url, {
    method: 'PATCH', headers: { 'X-Threadbear-Profile': pane.id, 'Content-Type': 'application/json', Origin: url.origin },
    body: JSON.stringify({ role: '秘密ではない担当', expectedRevision: disk().revision }),
  });
  await requested.promise;
  panel.close(pane.id);
  revoke.resolve(true);
  assert.equal((await response).status, 403);
  assert.equal(disk().role, '');
});

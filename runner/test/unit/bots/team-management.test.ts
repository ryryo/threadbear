import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, renameSync, symlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { CodexTools, type ToolDefinition } from '../../../src/adapters/codex/tools.ts';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotTeams } from '../../../src/bots/teams.ts';
import { buildThreadbearTools } from '../../../src/threadbear-mcp.ts';
import { FakeAccounts, makeHarness, tick, tmpDir, withCodex } from '../../helpers/fakes.ts';

async function fixture() {
  const home = tmpDir();
  const root = join(home, 'bots');
  let conversations: BotConversations;
  let groupService: BotGroups;
  const h = makeHarness(home, {}, {
    accounts: new FakeAccounts(withCodex()),
    botContext: rec => {
      if (!rec.botLink?.groupId) return conversations.context(rec);
      groupService.threads.check(rec);
      return 'Group fixture instructions';
    },
    botGroupQueue: (id, ref) => groupService.queue(id, ref),
  });
  const repo = new BotRepository(root, 'owner');
  conversations = new BotConversations(h.runner, repo, root);
  const chief = repo.create({ name: 'Chief' });
  const writer = repo.create({ name: 'Writer' });
  const administrator = conversations.create(chief.id, 'chief');
  const worker = conversations.create(writer.id, 'writer');
  const now = () => h.runner.isoNow();
  const team = repo.createTeam('Editorial', [chief.id, writer.id], now());
  const assigned = repo.setChief(team.id, team.revision, chief.id, { main: true }, now());
  const groups = new GroupStore(root, repo, () => {});
  groupService = new BotGroups({ runner: h.runner, store: groups, owns: () => true });
  const service = new BotTeams({ repo, runner: h.runner, protect: () => {}, protectProfileGrants: () => {}, tasks: async () => {},
    chiefGroups: () => groupService, groupsForCatalog: () => groups.list() });
  for (const threadId of [administrator.threadId, worker.threadId]) {
    h.runner.update({ threadId, permissionMode: 'full' });
    h.runner.send(threadId, 'Work on the user’s request');
    await tick();
    h.adapter.last.init();
  }
  return { h, repo, chief, writer, administrator, worker, assigned, home, service, groups };
}

test('the Chief can list and filter the current team without exposing another team or granting access', async t => {
  const { h, repo, chief, writer, administrator, worker, assigned, service, groups } = await fixture();
  t.after(() => h.runner.shutdown());
  const coder = repo.create({ name: 'Coder', role: 'Code review' });
  const other = repo.create({ name: 'Other' });
  const team = repo.updateTeam(assigned.id, assigned.revision, { memberIds: [chief.id, writer.id, coder.id] }, h.runner.isoNow());
  const otherTeam = repo.createTeam('Other team', [other.id], h.runner.isoNow());
  const draft = groups.create({ title: 'Draft Desk', teamId: team.id, memberIds: [chief.id, writer.id], adminId: chief.id });
  const code = groups.create({ title: 'Code Desk', teamId: team.id, memberIds: [chief.id, coder.id], adminId: chief.id });
  const foreign = groups.create({ title: 'Outside', teamId: otherTeam.id, memberIds: [other.id], adminId: other.id });

  const approvals: string[] = [];
  const list = async (threadId: string, args: { bot?: string; group?: string } = {}) => {
    const tools = buildThreadbearTools(h.runner, threadId, Date.now, undefined, undefined, undefined,
      { provider: 'codex', bots: { teams: service } });
    const codex = new CodexTools(tools as ToolDefinition[], {
      requestApproval: async ({ name }) => {
        approvals.push(name);
        return { decision: 'allow' };
      },
      cwd: () => h.home, mode: () => 'ask', rules: () => [], addRules: () => {},
    });
    const response = await codex.call({ namespace: 'threadbear', tool: 'list_bots', threadId,
      turnId: 'current', callId: randomUUID(), arguments: args }, { fromChild: false, signal: new AbortController().signal });
    const [content] = response.contentItems;
    assert.ok(content?.type === 'inputText');
    return { success: response.success, text: content.text };
  };
  const all = await list(administrator.threadId);
  assert.equal(all.success, true);
  assert.deepEqual(approvals, ['mcp__threadbear__list_bots']);
  const catalog = JSON.parse(all.text);
  assert.deepEqual(catalog.team, { id: team.id, title: 'Editorial', revision: team.revision });
  assert.deepEqual(catalog.bots.map((bot: { id: string }) => bot.id), [chief.id, writer.id, coder.id]);
  assert.deepEqual(catalog.bots[1], { id: writer.id, name: 'Writer', role: writer.role, revision: writer.revision, working: true });
  assert.deepEqual(catalog.groups.map((group: { id: string }) => group.id).sort(), [draft.id, code.id].sort());

  const selected = JSON.parse((await list(administrator.threadId, { bot: 'writer', group: draft.id })).text);
  assert.deepEqual(selected.bots.map((bot: { id: string }) => bot.id), [writer.id]);
  assert.deepEqual(selected.groups.map((group: { id: string }) => group.id), [draft.id]);
  const myGroups = JSON.parse((await list(worker.threadId)).text);
  assert.deepEqual(myGroups.groups.map((group: { id: string }) => group.id), [draft.id]);
  for (const [caller, input] of [
    [administrator.threadId, { group: foreign.id }],
    [administrator.threadId, { bot: 'Other' }],
    [administrator.threadId, { bot: 'Writer', group: 'Code Desk' }],
    [worker.threadId, { group: code.id }],
  ] as const) assert.equal((await list(caller, input)).success, false);
  await assert.rejects(() => service.editBot(administrator.threadId, team.revision, writer.id, writer.revision, { role: 'Editor' }), /has not allowed/);

  repo.updateTeam(team.id, team.revision, { memberIds: [chief.id, writer.id] }, h.runner.isoNow());
  const current = JSON.parse((await list(administrator.threadId)).text);
  assert.deepEqual(current.groups.map((group: { id: string }) => group.id), [draft.id]);
  assert.deepEqual(current.bots.map((bot: { id: string }) => bot.id), [chief.id, writer.id]);
});

test('a Full general Bot and a Chief without a grant cannot update other Bot settings', async () => {
  const { chief, writer, administrator, worker, assigned, service } = await fixture();
  await assert.rejects(() => service.editBot(worker.threadId, assigned.revision, chief.id, chief.revision, { role: 'Intruder' }), /Only a Chief/);
  await assert.rejects(() => service.editBot(administrator.threadId, assigned.revision, writer.id, writer.revision, { role: 'Editor' }), /has not allowed/);
});

test('a Chief updates only the granted fields and confirms the exact work folder', async t => {
  const { h, home, repo, chief, writer, administrator, assigned, service } = await fixture();
  t.after(() => h.runner.shutdown());
  const account = h.runner.usableAccounts().find(row => row.provider === 'codex');
  assert.ok(account?.models && account.models.length >= 2);
  const [oldModel, newModel] = account.models;
  const configured = repo.setModelBinding(writer.id, writer.revision, {
    provider: account.provider, accountId: account.id, model: oldModel.id,
  });
  const folder = join(realpathSync.native(home), 'editorial');
  mkdirSync(folder);

  const limited = service.ownerSetGrants(assigned.id, assigned.revision, chief.id, {
    updateOtherBot: { botIds: [writer.id], fields: ['model'] },
  });
  await assert.rejects(() => service.editBot(administrator.threadId, limited.revision, writer.id, configured.revision,
    { model: newModel.id, workFolder: folder }), /cannot update those settings/);
  assert.deepEqual(repo.get(writer.id), configured);
  const granted = service.ownerSetGrants(assigned.id, limited.revision, chief.id, {
    updateOtherBot: { botIds: [writer.id], fields: ['model', 'effort', 'workFolder', 'color', 'avatar'] },
  });
  const approvals: (string | null)[] = [];
  await assert.rejects(() => service.editBot(administrator.threadId, granted.revision, writer.id, configured.revision,
    { workFolder: folder }), /confirm/i);
  const saved = await service.editBot(administrator.threadId, granted.revision, writer.id, configured.revision,
    { model: newModel.id, effort: null, workFolder: folder, color: 'aurora', avatar: { shape: 'star' } },
    async (_, chosen) => { approvals.push(chosen); });
  assert.deepEqual(approvals, [folder]);
  assert.equal(saved.bot.workFolder, folder);
  assert.deepEqual(saved.bot.modelBinding, { provider: account.provider, accountId: account.id, model: newModel.id, useModelDefaultEffort: true });
  assert.deepEqual(saved.bot.avatar, { shape: 'star' });
  assert.equal(saved.team.revision, granted.revision + 1);
  assert.equal(saved.bot.revision, configured.revision + 1);
  await assert.rejects(() => service.editBot(administrator.threadId, saved.team.revision, writer.id, saved.bot.revision,
    { model: 'claude-not-on-this-login' }), /model/i);
  assert.deepEqual(repo.get(writer.id), saved.bot);
});

test('a Chief updates a granted Group and the owner confirms the affected members and folder', async t => {
  const { h, home, repo, chief, writer, administrator, worker, assigned, service, groups } = await fixture();
  t.after(() => h.runner.shutdown());
  const coder = repo.create({ name: 'Coder' });
  const team = repo.updateTeam(assigned.id, assigned.revision, { memberIds: [chief.id, writer.id, coder.id] }, h.runner.isoNow());
  const draft = groups.create({ title: 'Draft Desk', teamId: team.id, memberIds: [chief.id, writer.id], adminId: chief.id });
  const other = groups.create({ title: 'Other Desk', teamId: team.id, memberIds: [chief.id], adminId: chief.id });
  const outsider = repo.create({ name: 'Outside' });
  const otherTeam = repo.createTeam('Other team', [outsider.id], h.runner.isoNow());
  const foreign = groups.create({ title: 'Outside Desk', teamId: otherTeam.id, memberIds: [outsider.id], adminId: outsider.id });
  const scoped = service.ownerSetGrants(team.id, team.revision, chief.id, { updateGroup: { groupIds: [draft.id, foreign.id] } });
  const folder = join(realpathSync.native(home), 'draft-work');
  mkdirSync(folder);
  const proposal = { title: 'Editorial Desk', notice: 'Keep each draft short.', mode: 'everyone' as const,
    adminId: writer.id, memberIds: [chief.id, writer.id, coder.id], workFolder: folder };
  await assert.rejects(() => service.editGroup(worker.threadId, scoped.revision, draft.id, draft.revision, proposal), /Only a Chief/);
  await assert.rejects(() => service.editGroup(administrator.threadId, scoped.revision, other.id, other.revision, proposal), /not allowed/);
  await assert.rejects(() => service.editGroup(administrator.threadId, scoped.revision, foreign.id, foreign.revision, proposal), /on this team/);
  await assert.rejects(() => service.editGroup(administrator.threadId, scoped.revision, draft.id, draft.revision, proposal), /confirm/);
  assert.deepEqual(groups.get(draft.id).group, draft);

  const changes = await service.editGroup(administrator.threadId, scoped.revision, draft.id, draft.revision, proposal,
    async approval => {
      assert.equal(approval.title, 'Draft Desk');
      assert.deepEqual(approval.workFolders, [chief, writer, coder].map(bot => ({ botId: bot.id, botName: bot.name, folder })));
    });
  assert.deepEqual(changes.group, { ...draft, ...proposal, revision: draft.revision + 1 });
  assert.deepEqual(groups.get(draft.id).group, changes.group);
  assert.deepEqual(groups.get(other.id).group, other);
  assert.deepEqual(groups.get(foreign.id).group, foreign);
  const routine = await service.editGroup(administrator.threadId, scoped.revision, draft.id, changes.group.revision, { notice: 'Keep examples.' });
  assert.equal(routine.group.notice, 'Keep examples.');
  assert.equal(routine.group.workFolder, folder);
});

test('a Chief posts as itself and archives only an approved, idle Group', async t => {
  const { h, chief, writer, administrator, worker, assigned, service, groups } = await fixture();
  t.after(() => h.runner.shutdown());
  const draft = groups.create({ title: 'Draft Desk', teamId: assigned.id, memberIds: [chief.id, writer.id], adminId: chief.id });
  const idle = groups.create({ title: 'Edited Drafts', teamId: assigned.id, memberIds: [writer.id], adminId: writer.id });
  const other = groups.create({ title: 'Other Desk', teamId: assigned.id, memberIds: [writer.id], adminId: writer.id });
  const scoped = service.ownerSetGrants(assigned.id, assigned.revision, chief.id, { updateGroup: { groupIds: [draft.id, idle.id] } });
  const postId = randomUUID();
  const text = 'Please check the first draft.';
  const requested: string[] = [];
  const allow = async (title: string) => { requested.push(title); };
  await assert.rejects(() => service.postToGroup(worker.threadId, scoped.revision, draft.id, draft.revision, postId, text, allow), /Only a Chief/);
  await assert.rejects(() => service.archiveGroup(administrator.threadId, scoped.revision, other.id, other.revision, allow), /not allowed/);
  await assert.rejects(() => service.postToGroup(administrator.threadId, scoped.revision, draft.id, draft.revision, postId, text,
    async () => { throw new Error('Owner denied'); }), /Owner denied/);
  assert.equal(groups.get(draft.id).events.length, 0);

  const post = await service.postToGroup(administrator.threadId, scoped.revision, draft.id, draft.revision, postId, text, allow);
  assert.deepEqual(post.calleeIds, [writer.id]);
  const saved = groups.get(draft.id).events.find(row => row.id === post.eventId);
  assert.equal(saved?.memberId, chief.id);
  assert.equal(saved?.authorName, chief.name);
  assert.equal(saved?.text, text);
  const working = groups.get(draft.id).round;
  assert.ok(working);
  assert.equal(working.slots[0]?.id, writer.id);
  await assert.rejects(() => service.archiveGroup(administrator.threadId, scoped.revision, draft.id, draft.revision, allow), /still working/);
  assert.equal(groups.get(draft.id).group.archivedAt, undefined);

  groups.change(idle.id, book => { groups.append(book, 'notice', h.runner.isoNow(), { text: 'Prior history stays here.' }); });
  const archived = await service.archiveGroup(administrator.threadId, scoped.revision, idle.id, idle.revision, allow);
  assert.ok(archived.group.archivedAt);
  assert.ok(groups.get(idle.id).events.some(row => row.text === 'Prior history stays here.'));
  assert.equal(groups.get(other.id).group.archivedAt, undefined);
  assert.deepEqual(requested, [draft.title, idle.title]);
});

test('a Chief maintains the granted Group checklist and keeps its history separate from posts', async t => {
  const { h, chief, writer, administrator, assigned, service, groups, repo } = await fixture();
  t.after(() => h.runner.shutdown());
  const draft = groups.create({ title: 'Draft Desk', teamId: assigned.id, memberIds: [chief.id, writer.id], adminId: writer.id });
  const scoped = service.ownerSetGrants(assigned.id, assigned.revision, chief.id, { updateGroup: { groupIds: [draft.id] } });
  const change = (action: Parameters<BotTeams['groupTodo']>[4], approve = async () => {}) =>
    service.groupTodo(administrator.threadId, scoped.revision, draft.id, draft.revision, action, approve);
  await assert.rejects(() => change({ action: 'add', text: 'Refused item' }, async () => { throw new Error('Owner denied'); }), /Owner denied/);
  assert.deepEqual(await change({ action: 'list' }), []);
  const [first] = await change({ action: 'add', text: 'Check   the heading.' });
  assert.equal(first.text, 'Check the heading.');
  const [,second] = await change({ action: 'add', text: 'Check the captions.' });
  await change({ action: 'check', id: first.id });
  assert.deepEqual(await change({ action: 'clear' }), [second]);
  assert.deepEqual(await change({ action: 'list' }), [second]);
  const reopened = new GroupStore(join(h.home, 'bots'), repo, () => {});
  assert.deepEqual(reopened.todos(draft.id), [second]);
  assert.equal(reopened.get(draft.id).events.some(row => row.kind === 'post'), false);
});

test('a Chief uses only the saved model, login, folder and permission in an allowed template', { skip: process.platform === 'win32' }, async () => {
  const { h, repo, chief, administrator, assigned, home, service } = await fixture();
  const folder = join(realpathSync.native(home), 'workspace');
  mkdirSync(folder);
  const text = { id: 'copy-editor', role: 'Copy editor', instructions: 'Check titles', accountId: 'claude-3',
    model: 'claude-sonnet-4-6', folder, permissionCeiling: 'ask' as const };
  const granted = service.ownerSetGrants(assigned.id, assigned.revision, chief.id, { createBot: { maxCreated: 2, templates: [text] } });
  assert.throws(() => service.createBot(administrator.threadId, granted.revision, 'other-model', 'Unexpected'), /permitted Bot template/);
  const made = service.createBot(administrator.threadId, granted.revision, text.id, 'Copy editor');
  assert.deepEqual(made.bot.modelBinding, { provider: 'claude', accountId: text.accountId, model: text.model });
  assert.equal(made.bot.workFolder, folder);
  assert.equal(made.bot.permissionCeiling, 'ask');
  assert.equal(repo.teamIdForBot(made.bot.id), assigned.id);
  assert.throws(() => service.createBot(administrator.threadId, granted.revision, text.id, 'Late'), /team changed/);
  const changedFolder = join(home, 'new-workspace');
  renameSync(folder, changedFolder);
  symlinkSync(changedFolder, folder);
  assert.throws(() => service.createBot(administrator.threadId, made.team.revision, text.id, 'Different folder'), /folder changed/);
  h.runner.update({ threadId: administrator.threadId, permissionMode: 'ask' });
  const wide = service.ownerSetGrants(assigned.id, made.team.revision, chief.id, {
    createBot: { maxCreated: 2, templates: [{ ...text, folder: realpathSync.native(changedFolder), permissionCeiling: 'full' }] },
  });
  assert.throws(() => service.createBot(administrator.threadId, wide.revision, text.id, 'Wide capability'), /current permission/);
});

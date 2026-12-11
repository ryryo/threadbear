import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotGroups } from '../../../src/bots/groups.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { buildThreadbearTools } from '../../../src/threadbear-mcp.ts';
import { CodexTools, type ToolDefinition } from '../../../src/adapters/codex/tools.ts';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotTeams } from '../../../src/bots/teams.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { BOT_CHIEF_CREATION_FORMAT } from '../../../src/bots/format.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';
import { teamGrant } from '../../../src/bots/team-state.ts';

const template = { id: 'writer', role: 'Writer', instructions: 'Edit prose', accountId: 'test-owner',
  model: 'test-model', folder: '/synthetic', permissionCeiling: 'ask' as const };

test('a Chief can include only the exact templates the owner named in both grants', () => {
  const draft = { createBot: { maxCreated: 2, templates: [template] },
    createGroup: { maxCreated: 1, memberBotIds: [randomUUID()], sameRequestTemplateIds: ['writer'] } };
  assert.deepEqual(teamGrant.parse(draft), draft);
  for (const invalid of [['Writer'], ['*'], ['writer', 'writer']]) {
    assert.equal(teamGrant.safeParse({ ...draft, createGroup: { ...draft.createGroup, sameRequestTemplateIds: invalid } }).success, false);
  }
  assert.equal(teamGrant.safeParse({ createGroup: draft.createGroup }).success, false);
});

test('the legacy exact-ID-only Group grant keeps its original shape', () => {
  const draft = { createGroup: { maxCreated: 1, memberBotIds: [randomUUID()] } };
  assert.deepEqual(teamGrant.parse(draft), draft);
});

test('an active direct Chief request creates and saves one Bot, including its transcript result', { skip: process.platform === 'win32' }, async t => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'owner');
  let conversations: BotConversations;
  let teams: BotTeams;
  const h = makeHarness(home, {}, {
    botContext: rec => conversations.context(rec),
    admitChiefCreation: rec => teams.admitCreation(rec),
    bindChiefCreation: (threadId, tool, input) => teams.bindCreationCall(threadId, tool, input),
  });
  t.after(() => h.runner.shutdown());
  conversations = new BotConversations(h.runner, repo, root);
  const chief = repo.create({ name: 'Chief' });
  const conversation = conversations.create(chief.id, 'owner-chief');
  const team = repo.createTeam('Editorial', [chief.id], h.runner.isoNow());
  const assigned = repo.setChief(team.id, team.revision, chief.id, { main: true }, h.runner.isoNow());
  let protects = 0;
  teams = new BotTeams({ repo, runner: h.runner, protect: () => {}, protectChiefCreation: () => { protects++; }, tasks: async () => {} });
  const selected = { ...template, accountId: 'claude-3', model: 'claude-sonnet-4-6', folder: realpathSync.native(home) };
  const grant = { createBot: { maxCreated: 2, templates: [selected] },
    createGroup: { maxCreated: 1, memberBotIds: [chief.id], sameRequestTemplateIds: [selected.id] } };
  const granted = teams.ownerSetGrants(team.id, assigned.revision, chief.id, grant);
  const { threadId } = conversation;
  h.runner.update({ threadId, permissionMode: 'ask' });
  h.runner.send(threadId, 'Create a Writer from its template', [], { botSource: { kind: 'owner' }, localChiefRequest: true });
  await tick();
  h.adapter.last.init();
  await tick();
  const body = { teamRevision: granted.revision, template: selected.id, name: 'Writer', operationId: randomUUID() };
  const create = () => teams.createBotForRequest(threadId, body.teamRevision, body.template, body.name, body.operationId);
  assert.throws(create, /not selected/);
  assert.deepEqual(repo.list().map(bot => bot.name), ['Chief']);
  const bind = h.adapter.last.opts.bindChiefCreation!;
  bind('create_bot', body);
  assert.throws(() => teams.createBotForRequest(threadId, body.teamRevision, body.template, 'Different', body.operationId), /not selected/);
  const result = create();
  assert.equal(repo.get(result.botId).name, 'Writer');
  assert.equal(new BotRepository(root, 'owner').team(team.id).audit.at(-1)?.chiefCreation?.receiptId, result.receiptId);
  bind('create_bot', body);
  assert.deepEqual(create(), result);
  assert.equal(protects, 2, 'the owner grant and the first creation require protection');
  const logged = h.store.log(threadId);
  const event = logged.read(1, logged.lastSeq).filter(row => row.type === 'bot.creation.result');
  assert.equal(event.length, 1);
  assert.equal(event[0].targetId, result.botId);
  assert.equal(logged.read(1, logged.lastSeq).find(row => row.seq === event[0].inputSeq)?.type, 'user.message');
  const lost = { ...body, name: 'Editor', teamRevision: result.teamRevision, operationId: randomUUID() };
  bind('create_bot', lost);
  const append = logged.append.bind(logged);
  t.mock.method(logged, 'append', (row: Parameters<typeof logged.append>[0]) => {
    if (row.type === 'bot.creation.result' && row.receiptId === lost.operationId) throw new Error('append failed');
    append(row);
  });
  assert.throws(() => teams.createBotForRequest(threadId, lost.teamRevision, lost.template, lost.name, lost.operationId), /append failed/);
  t.mock.restoreAll();
  const savedRepo = new BotRepository(root, 'owner');
  const saved = savedRepo.team(team.id);
  assert.equal(saved.audit.at(-1)?.chiefCreation?.receiptId, lost.operationId);
  const reopened = new BotTeams({ repo: savedRepo, runner: h.runner, protect: () => {}, tasks: async () => {} });
  reopened.recoverCreationResults();
  reopened.recoverCreationResults();
  const recovered = logged.read(1, logged.lastSeq).filter(row => row.type === 'bot.creation.result' && row.receiptId === lost.operationId);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].type === 'bot.creation.result' && recovered[0].targetId, saved.audit.at(-1)?.botId);
  const later = { ...body, name: 'Late', teamRevision: saved.revision, operationId: randomUUID() };
  bind('create_bot', later);
  teams.ownerSetGrants(team.id, saved.revision, chief.id, grant);
  assert.throws(() => teams.createBotForRequest(threadId, later.teamRevision, selected.id, later.name, later.operationId), /owner policy changed/);
  assert.deepEqual(repo.list().map(bot => bot.name), ['Chief', 'Writer', 'Editor']);
});

for (const [name, allowCoder, lostResult] of [
  ['one ordinary Chief request commits two Bots and a Group', true, false],
  ['a denied template leaves both Bots saved without a Group and old create_bot still works', false, false],
  ['a missing Chief Group result is repaired on the owning Runner before a move can start', true, true],
] as const) {
  test(name,
    { skip: process.platform === 'win32' }, async t => {
      const home = tmpDir();
      const root = join(home, 'bots');
      const repo = new BotRepository(root, 'owner');
      let conversations: BotConversations;
      let teams: BotTeams;
      const h = makeHarness(home, {}, {
        botContext: rec => conversations.context(rec),
        admitChiefCreation: rec => teams.admitCreation(rec),
        bindChiefCreation: (threadId, tool, input) => teams.bindCreationCall(threadId, tool, input),
      });
      t.after(() => h.runner.shutdown());
      conversations = new BotConversations(h.runner, repo, root);
      const groups = new BotGroups({ runner: h.runner, store: new GroupStore(root, repo, () => {}), owns: () => true });
      teams = new BotTeams({ repo, runner: h.runner, protect: () => {}, protectChiefCreation: () => {}, chiefGroups: () => groups, tasks: async () => {} });
      const chief = repo.create({ name: 'Chief' });
      const { threadId } = conversations.create(chief.id, 'chief-request-test');
      const team = repo.createTeam('Editorial', [chief.id], h.runner.isoNow());
      const assigned = repo.setChief(team.id, team.revision, chief.id, { main: true }, h.runner.isoNow());
      const selected = { ...template, accountId: 'claude-3', model: 'claude-sonnet-4-6', folder: realpathSync.native(home) };
      const granted = teams.ownerSetGrants(team.id, assigned.revision, chief.id, {
        createBot: { maxCreated: allowCoder ? 2 : 3, templates: [selected, { ...selected, id: 'coder', role: 'Coder' }] },
        createGroup: { maxCreated: 1, memberBotIds: [chief.id], sameRequestTemplateIds: allowCoder ? ['writer', 'coder'] : ['writer'] },
      });
      assert.equal(repo.list().length, 1);
      assert.deepEqual(groups.store.list(), []);
      h.runner.update({ threadId, permissionMode: 'ask' });
      const { turnId } = h.runner.send(threadId, 'Create Writer and Coder, then Draft Desk.', [], { botSource: { kind: 'owner' }, localChiefRequest: true });
      await tick();
      h.adapter.last.init();
      await tick();
      // The normal request also uses the real app-server tool definitions and
      // Runner gate. The adapter's turn binding is covered in codex-adapter.test.
      const codex = allowCoder && !lostResult;
      const tools = buildThreadbearTools(h.runner, threadId, Date.now, undefined, undefined, undefined,
        { bots: { teams }, ...(codex && { provider: 'codex' }) });
      const codexGate = new CodexTools(tools as ToolDefinition[], {
        requestApproval: async () => ({ decision: 'allow' }),
        cwd: () => home, mode: () => 'ask', rules: () => [], addRules: () => {},
        bindChiefCreation: (_call, name, input) => h.adapter.last.opts.bindChiefCreation!(name, input),
      });
      async function call(name: 'create_bot' | 'create_group', input: Record<string, unknown>) {
        if (codex) {
          const result = await codexGate.call({ namespace: 'threadbear', threadId, turnId, tool: name,
            callId: randomUUID(), arguments: input }, { fromChild: false, signal: new AbortController().signal });
          return { content: result.contentItems.flatMap(item => 'text' in item ? [{ text: item.text }] : []),
            ...(result.success ? {} : { isError: true }) };
        }
        h.adapter.last.opts.bindChiefCreation!(name, input);
        const tool = tools.find(tool => tool.name === name);
        assert.ok(tool);
        return await tool.handler(input as never, {}) as { content: { text: string }[]; isError?: boolean };
      }
      const writer = await call('create_bot', { teamRevision: granted.revision, template: 'writer', name: 'Writer', operationId: randomUUID() });
      assert.equal(writer.isError, undefined);
      const first = JSON.parse(writer.content[0].text) as { botId: string; teamRevision: number };
      const coder = await call('create_bot', { teamRevision: first.teamRevision, template: 'coder', name: 'Coder', operationId: randomUUID() });
      assert.equal(coder.isError, undefined);
      const second = JSON.parse(coder.content[0].text) as typeof first;
      const input = { teamRevision: second.teamRevision, title: 'Draft Desk', memberBotIds: [chief.id, first.botId, second.botId], operationId: randomUUID() };
      const log = h.store.log(threadId);
      if (lostResult) {
        const append = log.append.bind(log);
        t.mock.method(log, 'append', (row: Parameters<typeof log.append>[0]) => {
          if (row.type === 'bot.creation.result' && row.receiptId === input.operationId) throw new Error('append failed');
          append(row);
        });
      }
      const group = await call('create_group', input);
      if (lostResult) {
        assert.equal(group.isError, true);
        assert.match(group.content[0].text, /append failed/);
        assert.ok(groups.store.findChiefGroupCreation(input.operationId));
        assert.ok(!log.read(1, log.lastSeq).some(row => row.type === 'bot.creation.result' && row.receiptId === input.operationId));
        h.adapter.last.result();
        await tick();
        const runtime = new BotRuntime({ home, runner: () => h.runner, owner: () => 'owner',
          guarded: () => true, owns: () => true, canChangePrivacy: () => true });
        writeFileSync(join(home, 'bots-format.json'), `${BOT_CHIEF_CREATION_FORMAT}\n`);
        t.mock.method(runtime, 'chiefCreationAvailable', () => true);
        t.mock.method(runtime, 'teams', () => teams);
        assert.throws(() => runtime.recoverChiefCreationResults(error => { throw error; }), /append failed/);
        t.mock.restoreAll();
        t.mock.method(runtime, 'chiefCreationAvailable', () => true);
        t.mock.method(runtime, 'teams', () => teams);
        assert.doesNotThrow(() => runtime.recoverChiefCreationResults(error => { throw error; }));
        assert.doesNotThrow(() => runtime.recoverChiefCreationResults(error => { throw error; }));
      } else {
        const replay = await call('create_group', input);
        assert.deepEqual(replay, group);
      }
      const roster = new BotRepository(root, 'owner');
      assert.deepEqual(roster.team(team.id).memberIds, input.memberBotIds);
      const books = new GroupStore(root, roster, () => {}).list();
      assert.equal(books.length, allowCoder ? 1 : 0);
      if (allowCoder) {
        if (!lostResult) assert.equal(group.isError, undefined);
        assert.equal(books[0].title, 'Draft Desk');
        assert.equal(books[0].adminId, chief.id);
        assert.deepEqual(books[0].memberIds, input.memberBotIds);
      } else {
        assert.equal(group.isError, true);
        assert.match(group.content[0].text, /outside this Chief/);
      }
      const results = log.read(1, log.lastSeq).filter(event => event.type === 'bot.creation.result');
      assert.deepEqual(results.map(event => event.targetId), [first.botId, second.botId, ...books.map(book => book.id)]);
      assert.ok(results.every(result => result.turnId === turnId && result.inputSeq === results[0].inputSeq));
      if (!allowCoder) {
        const tool = tools.find(tool => tool.name === 'create_bot');
        assert.ok(tool);
        const legacy = await tool.handler({ teamRevision: input.teamRevision, template: 'writer', name: 'Legacy Editor' } as never, {}) as
          { content: { text: string }[]; isError?: boolean };
        assert.equal(legacy.isError, undefined);
        assert.match(legacy.content[0].text, /^Created Legacy Editor \(/);
        assert.equal(repo.list().length, 4);
      }
    });
}

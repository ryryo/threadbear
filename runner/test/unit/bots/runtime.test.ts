import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotWorkspaceTransfer } from '../../../src/bots/workspace-transfer.ts';
import { FakeClock } from '../../../src/clock.ts';
import { neutraliseCopied } from '../../../src/real-copy.ts';
import { FakeAccounts, makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

test('settings use the selected model, effort and working folder on a new Bot conversation', async t => {
  const accounts = new FakeAccounts();
  accounts.base = accounts.base.map(account => ({ ...account, models: [
    { id: 'settings-test', title: 'Settings Test', model: 'settings-test', effortLevels: ['low', 'high'] },
  ] }));
  let runtime: BotRuntime;
  const h = makeHarness(tmpDir(), {}, { accounts, botContext: rec => runtime.context(rec) });
  runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'local',
    guarded: () => true, owns: () => true });
  const { bot } = runtime.methods['bots.create']({ name: 'Writer' }) as { bot: { id: string; revision: number } };
  const panel = runtime.profilePanelControl();
  const opened = await panel.open({ botId: bot.id }, () => true, () => {});
  t.after(() => panel.close({ id: opened.id }));
  const url = new URL('/api/execution', opened.url);
  const headers = { 'X-Threadbear-Profile': opened.id };
  const execution = await fetch(url, { headers });
  assert.equal(execution.status, 200);
  const { generation, models } = await execution.json() as { generation: string; models: { ref: string; name: string }[] };
  const model = models.find(row => row.name === 'Settings Test' && !row.ref.startsWith('local-acp-'))?.ref;
  assert.ok(model);
  const saved = await fetch(url, { method: 'PATCH', headers: { ...headers, Origin: url.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedRevision: bot.revision, generation, model, effort: 'high' }) });
  assert.equal(saved.status, 200);
  const result = await saved.json() as { bot: { revision: number }; execution: { model: string; effort: string } };
  assert.equal(result.execution.model, model);
  assert.equal(result.execution.effort, 'high');

  const folder = realpathSync.native(tmpDir());
  runtime.methods['bots.settings.workFolder']({ botId: bot.id, expectedRevision: result.bot.revision, folder });
  const { conversation } = runtime.methods['bots.conversations.create']({ botId: bot.id, operationId: 'after-settings' }) as { conversation: { threadId: string } };
  const thread = h.store.load(conversation.threadId);
  assert.equal(thread?.model, 'settings-test');
  assert.equal(thread?.effort, 'high');
  assert.equal(thread?.cwd, folder);
  h.runner.send(conversation.threadId, 'Write a short headline.');
  await tick();
  assert.equal(h.adapter.last.opts.cwd, folder);
  assert.equal(h.adapter.last.opts.model, 'settings-test');
  assert.equal(h.adapter.last.opts.effort, 'high');
});

test('an unguarded Runner cannot create Bot data, and ownership gates Bot controls', () => {
  const h = makeHarness(tmpDir());
  let guarded = false;
  let owns = true;
  const runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'local', guarded: () => guarded, owns: () => owns });
  const marker = join(h.home, 'bots-format.json');
  const state = join(h.home, 'bots', 'state.json');
  assert.equal(runtime.methods['bots.status']({}).enabled, true);
  assert.equal(runtime.methods['bots.status']({}).available, false);
  assert.throws(() => runtime.methods['bots.create']({ name: 'Editor' }), /supervisor/);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(state), false);
  guarded = true;
  assert.equal(runtime.methods['bots.status']({}).available, true);
  assert.deepEqual(runtime.methods['bots.list']({}), { bots: [] });
  assert.equal(existsSync(marker), false);
  runtime.methods['bots.create']({ name: 'Editor' });
  assert.equal(readFileSync(marker, 'utf8').trim(), '1');
  assert.equal(existsSync(state), true);
  owns = false;
  assert.equal(runtime.methods['bots.status']({}).enabled, false);
  assert.throws(() => runtime.methods['bots.list']({}), /owning Runner/);
});

test('an active Bot can recall its own and Team notes and remove one own note', async () => {
  let runtime: BotRuntime;
  const h = makeHarness(tmpDir(), {}, { botContext: rec => runtime.context(rec) });
  runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'local',
    guarded: () => true, owns: () => true });
  const { bot } = runtime.methods['bots.create']({ name: 'Writer' }) as { bot: { id: string } };
  const { thread } = runtime.methods['bots.conversations.create']({ botId: bot.id, operationId: 'source' }) as { thread: { id: string } };
  const { scopes } = runtime.methods['bots.memory.scopes']({}) as { scopes: { id: string; kind: string }[] };
  const team = scopes.find(scope => scope.kind === 'team')!;
  runtime.methods['bots.memory.scope.add']({
    scope: team, text: 'Headlines use sentence case.', operationId: 'team-case', expectedRevision: 'empty',
  });
  h.runner.send(thread.id, 'Check the headline preferences.');
  await tick();
  h.adapter.last.init();
  const turnId = h.runner.threads.get(thread.id)!.rt.turn!.turnId;
  runtime.rememberFromTurn(thread.id, turnId, { text: 'Headlines stay under 60 characters.', operationId: 'own-length', pin: false });
  const notes = runtime.recallFromTurn(thread.id, turnId, { query: 'headlines' });
  assert.match(notes, /Headlines use sentence case/);
  assert.match(notes, /Headlines stay under 60 characters/);
  runtime.forgetFromTurn(thread.id, turnId, { entry: 'under 60 characters', operationId: 'remove-length' });
  assert.doesNotMatch(runtime.recallFromTurn(thread.id, turnId, { query: 'headlines' }), /under 60 characters/);
  const { rows } = runtime.methods['bots.memory.history']({ botId: bot.id, threadId: thread.id }) as { rows: { op: string; before?: string }[] };
  assert.equal(rows[0]?.op, 'remove');
  assert.match(rows[0]?.before ?? '', /under 60 characters/);
});

test('bot_remember creates a linked topic and replaces a saved fact without changing its id', async () => {
  let runtime: BotRuntime;
  const h = makeHarness(tmpDir(), {}, { botContext: rec => runtime.context(rec) });
  runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'local',
    enabled: () => true, guarded: () => true, owns: () => true });
  const { bot } = runtime.methods['bots.create']({ name: 'Writer' }) as { bot: { id: string } };
  const { thread } = runtime.methods['bots.conversations.create']({ botId: bot.id, operationId: 'test-writer' }) as { thread: { id: string } };
  h.runner.send(thread.id, 'Remember where the travel documents are.');
  await tick();
  h.adapter.last.init();
  const turnId = h.runner.threads.get(thread.id)!.rt.turn!.turnId;
  const original = runtime.rememberFromTurn(thread.id, turnId, {
    text: 'Travel documents are in the desk.', topic: 'travel', scope: 'own', pin: true, operationId: 'save-travel',
  });
  assert.equal(original.note?.topic, 'travel');
  const input = {
    text: 'Travel documents are in the safe.', replace: 'in the desk', topic: 'travel', scope: 'own',
    pin: false, operationId: 'edit-travel',
  };
  const updated = runtime.rememberFromTurn(thread.id, turnId, input);
  assert.equal(updated.note?.id, original.note?.id);
  assert.equal(updated.note?.pinned, true);
  assert.equal(updated.note?.topic, 'travel');
  assert.deepEqual(runtime.rememberFromTurn(thread.id, turnId, input), updated);
  const recalled = runtime.recallFromTurn(thread.id, turnId, { topic: 'travel' });
  assert.match(recalled, /in the safe/);
  assert.doesNotMatch(recalled, /in the desk/);
});

test('a Team Chief remembers shared and resident notes while an ordinary Team member cannot write either', async () => {
  let runtime: BotRuntime;
  const h = makeHarness(tmpDir(), {}, { botContext: rec => runtime.context(rec) });
  const repo = new BotRepository(join(h.home, 'bots'), 'local');
  const chief = repo.create({ name: 'Chief' });
  const member = repo.create({ name: 'Writer' });
  const team = repo.createTeam('Editorial', [chief.id, member.id], h.runner.isoNow());
  repo.setChief(team.id, team.revision, chief.id, { main: true }, h.runner.isoNow());
  runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'local',
    enabled: () => true, guarded: () => true, owns: () => true });
  const active = async (id: string) => {
    const { thread } = runtime.methods['bots.conversations.create']({ botId: id, operationId: id }) as { thread: { id: string } };
    h.runner.send(thread.id, 'Remember the editorial guidance.');
    await tick();
    h.adapter.last.init();
    return [thread.id, h.runner.threads.get(thread.id)!.rt.turn!.turnId] as const;
  };
  const chiefTurn = await active(chief.id);
  const shared = runtime.rememberFromTurn(...chiefTurn, {
    scope: 'team', text: 'Ask about the archive when needed.', pin: false, operationId: 'shared-note',
  });
  const resident = runtime.rememberFromTurn(...chiefTurn, {
    scope: 'team', always: true, text: 'Use sentence case.', pin: false, operationId: 'resident-note',
  });
  assert.equal(shared.note?.topic, 'shared');
  assert.equal(resident.note?.topic, undefined);
  const notes = runtime.recallFromTurn(...chiefTurn, { scope: 'team', query: 'sentence case' });
  assert.match(notes, /Use sentence case/);
  const memberTurn = await active(member.id);
  assert.throws(() => runtime.rememberFromTurn(...memberTurn, {
    scope: 'team', always: true, text: 'Unapproved team note.', pin: false, operationId: 'member-note',
  }), /cannot use that memory scope/);
});

test('a kept turn stores one Bot note on the primary with the authenticated source', async () => {
  const home = tmpDir();
  let old: BotRuntime;
  let oldOwns = true;
  const h = makeHarness(home, {}, { botContext: rec => old.context(rec) });
  old = new BotRuntime({ home, runner: () => h.runner, owner: () => 'local', guarded: () => true, owns: () => oldOwns });
  const { bot } = old.methods['bots.create']({ name: 'Editor' }) as { bot: { id: string } };
  const { thread } = old.methods['bots.conversations.create']({ botId: bot.id, operationId: 'source' }) as { thread: { id: string } };
  h.runner.send(thread.id, 'Keep the headline short');
  await tick();
  const cli = h.adapter.last;
  cli.init();
  const turnId = h.runner.threads.get(thread.id)!.rt.turn!.turnId;
  oldOwns = false;
  const next = makeHarness(home, {}, {}, { skip: new Set([thread.id]) });
  const primary = new BotRuntime({ home, runner: () => next.runner, owner: () => 'local', guarded: () => true, owns: () => true, peerOwns: id => id === thread.id });
  const input = { operationId: 'headlines', text: '見出しは短くする', pin: false };
  assert.throws(() => old.rememberFromTurn(thread.id, turnId, input), /owning Runner/);
  assert.throws(() => primary.rememberFromTurn(thread.id, 'old-turn', input, true), /active turn/);
  const saved = primary.rememberFromTurn(thread.id, turnId, input, true);
  assert.deepEqual(primary.rememberFromTurn(thread.id, turnId, input, true), saved);
  assert.throws(() => primary.rememberFromTurn(thread.id, turnId, { ...input, text: 'Different note' }, true), /different change/);
  assert.equal(saved.note?.pinned, false);
  const { rows } = primary.methods['bots.memory.history']({ botId: bot.id, threadId: thread.id }) as {
    rows: { actor: string; sourceThreadId: string; sourceTurnId: string; sourceSeq: number }[];
  };
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.actor, bot.id);
  assert.equal(rows[0]!.sourceThreadId, thread.id);
  assert.equal(rows[0]!.sourceTurnId, turnId);
  assert.ok(rows[0]!.sourceSeq > 0);
  cli.result();
  await tick();
  assert.throws(() => primary.rememberFromTurn(thread.id, turnId, input, true), /active turn/);
});

test('Bot Threads cannot be packed for moving, and a copy retains its read-only link', async () => {
  const home = tmpDir();
  let runtime: BotRuntime;
  const h = makeHarness(home, {}, { botContext: rec => runtime.context(rec) });
  runtime = new BotRuntime({ home, runner: () => h.runner, owner: () => 'local', guarded: () => true, owns: () => true });
  const { bot } = runtime.methods['bots.create']({ name: 'Editor' }) as { bot: { id: string } };
  const { conversation } = runtime.methods['bots.conversations.create']({ botId: bot.id, operationId: 'a' }) as { conversation: { threadId: string } };
  const id = conversation.threadId;
  await assert.rejects(h.runner.describeForMove(id, 0), /owning Runner/);
  await assert.rejects(h.runner.packForMove(id, {} as never), /owning Runner/);
  const rec = h.store.load(id)!;
  rec.botContextTold = 'old-snapshot';
  const copied = neutraliseCopied(rec, tmpDir());
  assert.equal(copied.copied, true);
  assert.equal(copied.botLink?.botId, bot.id);
  assert.equal(copied.botContextTold, undefined);
  assert.throws(() => runtime.context(copied), /copy/i);
});

test('the workspace move fence keeps owner edits and sends from changing either saved or reloaded Bot Threads', async () => {
  const home = tmpDir();
  const open = () => {
    const runtime = new BotRuntime({
      home, runner: () => h.runner, owner: () => 'local',
      guarded: () => true, owns: () => true,
    });
    const h = makeHarness(home, {}, {
      botContext: rec => runtime.context(rec),
      botPermissionCeiling: rec => runtime.permissionCeiling(rec),
      botWorkspaceBlocked: rec => runtime.blocksWorkspaceThread(rec),
    });
    return { runtime, ...h };
  };
  const original = open();
  const { bot } = original.runtime.methods['bots.create']({ name: 'Editor' }) as { bot: { id: string } };
  const { conversation } = original.runtime.methods['bots.conversations.create']({
    botId: bot.id, operationId: 'move-source',
  }) as { conversation: { threadId: string } };
  const id = conversation.threadId;
  const before = original.store.load(id);
  const transfer = new BotWorkspaceTransfer(home, 'local', () => {});
  const identity = new BotRepository(join(home, 'bots'), 'local').workspaceIdentity();
  transfer.prepare({ moveId: 'owner-move', target: 'next', identity, idle: () => true });

  const reopened = open();
  for (const h of [original, reopened]) {
    assert.throws(() => h.runner.update({ threadId: id, title: 'A late change' }), /frozen for a move/);
    assert.throws(() => h.runner.send(id, 'A late message'), /frozen for a move/);
    assert.throws(() => h.runner.delete(id), /frozen for a move/);
    assert.deepEqual(h.store.load(id), before);
    assert.equal(h.adapter.sessions.length, 0);
  }
  const ordinary = reopened.runner.makeThread({ text: '', title: 'Unrelated' }).st.rec;
  assert.equal(reopened.runner.update({ threadId: ordinary.id, title: 'Still editable' }).thread.title, 'Still editable');
  transfer.abandonPreparation('owner-move');
  reopened.runner.send(id, 'Continue from the old workspace.');
  await tick();
  assert.equal(reopened.adapter.last.opts.threadId, id);
});

test('Private is guarded before the first conversation and children keep the dedicated folder', async () => {
  const home = tmpDir();
  const folder = realpathSync.native(tmpDir());
  const marker = join(home, 'bots-format.json');
  let runtime: BotRuntime;
  let canChangePrivacy = false;
  const h = makeHarness(home, {}, { botContext: rec => runtime.context(rec), botFolderRefusal: (cwd, id) => runtime.folderRefusal(cwd, id) });
  runtime = new BotRuntime({
    home, runner: () => h.runner, owner: () => 'local', guarded: () => true, owns: () => true,
    canChangePrivacy: () => canChangePrivacy,
    protectPrivacy: () => { writeFileSync(marker, '2\n'); },
  });
  const { bot } = runtime.methods['bots.create']({ name: 'Private Writer' }) as { bot: { id: string; revision: number } };
  const params = { botId: bot.id, expectedRevision: bot.revision, folder, operationId: randomUUID() };
  await assert.rejects(Promise.resolve(runtime.methods['bots.settings.privacy'](params)), /finish handing over/);
  assert.equal(readFileSync(marker, 'utf8').trim(), '1');
  canChangePrivacy = true;
  await assert.rejects(Promise.resolve(runtime.methods['bots.settings.privacy']({ ...params, folder: h.runner.cfg.defaults.cwd })), /dedicated Bot folder/);
  const changed = await runtime.methods['bots.settings.privacy'](params);
  assert.equal(readFileSync(marker, 'utf8').trim(), '2');
  const { thread } = runtime.methods['bots.conversations.create']({ botId: bot.id, operationId: 'p' }) as { thread: { id: string; privateBotId: string; cwd: string } };
  assert.equal(thread.privateBotId, bot.id);
  assert.equal(thread.cwd, folder);
  assert.deepEqual(await runtime.methods['bots.settings.privacy'](params), changed);
  const child = h.runner.makeThread({ text: '', startedBy: { kind: 'thread', label: 'Agent', threadId: thread.id } }).st.rec;
  assert.equal(child.privateBotId, bot.id);
  assert.equal(child.cwd, folder);
  assert.throws(() => h.runner.makeThread({ text: '', cwd: folder }), /overlaps a private Bot/);
  assert.throws(() => h.runner.update({ threadId: child.id, cwd: h.runner.cfg.defaults.cwd }), /dedicated work folder/);
  assert.deepEqual(h.runner.threadRecords(), []);
  h.runner.update({ threadId: thread.id, archived: true });
  assert.equal(h.store.load(thread.id)?.privateBotId, bot.id);
  assert.throws(() => h.runner.makeThread({ text: '', cwd: folder }), /overlaps a private Bot/);
});

test('existing Bot conversations stay locally protected across failure and resume withdrawal after restart', async () => {
  const home = tmpDir();
  const folder = realpathSync.native(tmpDir());
  let runtime: BotRuntime;
  let fail = true;
  let masked: string[] = [];
  const make = () => makeHarness(home, {}, {
    botContext: rec => runtime.context(rec), botFolderRefusal: (cwd, id) => runtime.folderRefusal(cwd, id),
    pendingBotPrivacy: id => runtime.pendingPrivateThread(id),
  });
  const open = (runner: ReturnType<typeof make>['runner']) => new BotRuntime({
    home, runner: () => runner, owner: () => 'local', guarded: () => true, owns: () => true,
    canChangePrivacy: () => true,
    protectPrivacy: () => { writeFileSync(join(home, 'bots-format.json'), '2\n'); },
    withdrawShared: async ids => {
      masked = [...ids];
      assert.ok(ids.every(id => runner.privateBotOf(id)));
      if (fail) throw new Error('The sync fixture is offline');
    },
  });
  const h = make();
  runtime = open(h.runner);
  const { bot } = runtime.methods['bots.create']({ name: 'Writer' }) as { bot: { id: string; revision: number } };
  const { thread } = runtime.methods['bots.conversations.create']({ botId: bot.id, operationId: 'old-chat' }) as { thread: { id: string } };
  h.runner.share(thread.id, { access: 'link' });
  const child = h.runner.makeThread({ text: '', startedBy: { kind: 'thread', label: 'Agent', threadId: thread.id } }).st.rec;
  const params = { botId: bot.id, expectedRevision: bot.revision, folder, operationId: randomUUID() };
  await assert.rejects(Promise.resolve(runtime.methods['bots.settings.privacy'](params)), /fixture is offline/);
  assert.deepEqual(new Set(masked), new Set([thread.id, child.id]));
  assert.equal(h.store.load(thread.id)?.share, undefined);
  assert.throws(() => h.runner.send(thread.id, 'Wait for the move'), /Finish moving/);
  assert.throws(() => runtime.methods['bots.conversations.create']({ botId: bot.id, operationId: 'new-chat' }), /Finish moving/);
  const restarted = h.restart();
  runtime = open(restarted.runner);
  fail = false;
  const complete = await runtime.methods['bots.settings.privacy'](params) as { bot: { privacy: { folder: string; moving?: string[] } } };
  assert.equal(complete.bot.privacy.moving, undefined);
  assert.equal(complete.bot.privacy.folder, folder);
  assert.equal(restarted.store.load(thread.id)?.privateBotId, bot.id);
  assert.equal(restarted.store.load(child.id)?.cwd, folder);
});

test('a restarted Runner cannot create or use a Bot workspace already frozen for a move', () => {
  const home = tmpDir();
  let runtime: BotRuntime;
  const h = makeHarness(home, {}, {
    botContext: rec => runtime.context(rec),
    botPermissionCeiling: rec => runtime.permissionCeiling(rec),
  });
  const options = { home, runner: () => h.runner, owner: () => 'source', guarded: () => true, owns: () => true };
  const original = runtime = new BotRuntime(options);
  const { bot } = original.methods['bots.create']({ name: 'Editor' }) as { bot: { id: string } };
  const { thread } = original.methods['bots.conversations.create']({ botId: bot.id, operationId: 'chat' }) as { thread: { id: string } };
  const state = JSON.parse(readFileSync(join(home, 'bots', 'state.json'), 'utf8'));
  writeFileSync(join(home, 'bots-transfer.json'), JSON.stringify({
    moveId: 'm1', target: 'other', identity: { workspaceId: state.workspaceId, ownerRunnerId: 'source', epoch: 1 },
    checksum: '1'.repeat(64), state: 'frozen',
  }));
  const reopened = runtime = new BotRuntime(options);
  assert.equal(reopened.methods['bots.status']({}).available, false);
  assert.throws(() => reopened.methods['bots.create']({ name: 'Reviewer' }), /move/);
  assert.throws(() => reopened.context(h.store.load(thread.id)!), /move/);
  assert.throws(() => h.runner.send(thread.id, 'Do work on the old owner'), /move/);
  assert.equal(h.adapter.sessions.length, 0);
});

test('a malformed bots-transfer.json fails closed for Bots without blocking startup or ordinary threads', t => {
  const home = tmpDir();
  process.connected ??= false;
  process.send ??= () => false;
  t.mock.property(process, 'connected', true);
  t.mock.property(process, 'send', () => false);
  t.mock.property(process, 'env', {
    ...process.env,
    THREADBEAR_SUPERVISED: '1',
    THREADBEAR_BOT_FORMAT_GUARD: '1',
    THREADBEAR_BOT_FORMAT_HOME: home,
    THREADBEAR_BOT_FORMAT_GUARD_VERSION: '9',
  });
  let runtime: BotRuntime;
  const h = makeHarness(home, {}, {
    botContext: rec => runtime.context(rec),
    botPermissionCeiling: rec => runtime.permissionCeiling(rec),
    botWorkspaceBlocked: rec => runtime.blocksWorkspaceThread(rec),
  });
  const options = {
    home, runner: () => h.runner, owner: () => 'source',
    guarded: () => true, owns: () => true, canChangePrivacy: () => true,
  };
  const original = runtime = new BotRuntime(options);
  const { bot } = original.methods['bots.create']({ name: 'Editor' }) as { bot: { id: string } };
  const { thread } = original.methods['bots.conversations.create']({ botId: bot.id, operationId: 'chat' }) as { thread: { id: string } };
  assert.equal(original.workspaceMovesAvailable(), true);
  const state = JSON.parse(readFileSync(join(home, 'bots', 'state.json'), 'utf8'));
  writeFileSync(join(home, 'bots-transfer.json'), JSON.stringify({
    moveId: 'm1', target: 'other', identity: { workspaceId: state.workspaceId, ownerRunnerId: 'source', epoch: 1 },
    checksum: '1'.repeat(64), state: 'frozen',
  }));
  assert.equal(new BotRuntime(options).workspaceMovesAvailable(), true);
  writeFileSync(join(home, 'bots-transfer.json'), '{"moveId":"broken"');

  const reopened = runtime = new BotRuntime(options);
  assert.doesNotThrow(() => reopened.startRequests());
  assert.doesNotThrow(() => reopened.startReviews({
    clock: new FakeClock(),
    redact: text => text,
    privateFolder: () => false,
    askers: {
      claude: async () => { throw new Error('unused'); },
      codex: async () => { throw new Error('unused'); },
    },
    onError: () => {},
  }));
  const status = reopened.methods['bots.status']({});
  assert.equal(status.enabled, true);
  assert.equal(status.available, false);
  assert.match(status.reason ?? '', /transfer record/);
  assert.equal(reopened.workspaceIsMoving(), true);
  assert.equal(reopened.workspaceMovesAvailable(), false);
  assert.throws(() => reopened.workspaceMoveStore(), /transfer record/);
  assert.throws(() => reopened.methods['bots.create']({ name: 'Reviewer' }), /transfer record/);
  assert.throws(() => h.runner.send(thread.id, 'Do work with corrupt transfer'), /move/);

  const ordinary = h.runner.makeThread({ text: '', title: 'Ordinary thread' }).st.rec;
  assert.equal(h.runner.update({ threadId: ordinary.id, title: 'Still works' }).thread.title, 'Still works');
  reopened.stopRequests();
  reopened.stopReviews();
});


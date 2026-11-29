import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { Scrubber } from '../../../src/scrub.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotWorkspaceTransfer } from '../../../src/bots/workspace-transfer.ts';
import { applyGroupReviewChange } from '../../../src/bots/group-review-apply.ts';
import { ReviewCheckpoints } from '../../../src/bots/review-checkpoints.ts';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
import { neutraliseCopied } from '../../../src/real-copy.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

test('the feature defaults off, and an unguarded Runner cannot create Bot data', () => {
  const h = makeHarness(tmpDir());
  let enabled = false;
  let guarded = false;
  let owns = true;
  const runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'local', enabled: () => enabled, guarded: () => guarded, owns: () => owns });
  const marker = join(h.home, 'bots-format.json');
  const state = join(h.home, 'bots', 'state.json');
  assert.equal(runtime.methods['bots.status']({}).available, false);
  assert.throws(() => runtime.methods['bots.create']({ name: 'Editor' }), /turned off/);
  enabled = true;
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
  assert.throws(() => runtime.methods['bots.list']({}), /owning Runner/);
});

test('a kept turn stores one Bot note on the primary with the authenticated source', async () => {
  const home = tmpDir();
  let old: BotRuntime;
  let oldOwns = true;
  const h = makeHarness(home, {}, { botContext: rec => old.context(rec) });
  old = new BotRuntime({ home, runner: () => h.runner, owner: () => 'local', enabled: () => true, guarded: () => true, owns: () => oldOwns });
  const { bot } = old.methods['bots.create']({ name: 'Editor' }) as { bot: { id: string } };
  const { thread } = old.methods['bots.conversations.create']({ botId: bot.id, operationId: 'source' }) as { thread: { id: string } };
  h.runner.send(thread.id, 'Keep the headline short');
  await tick();
  const cli = h.adapter.last;
  cli.init();
  const turnId = h.runner.threads.get(thread.id)!.rt.turn!.turnId;
  oldOwns = false;
  const next = makeHarness(home, {}, {}, { skip: new Set([thread.id]) });
  const primary = new BotRuntime({ home, runner: () => next.runner, owner: () => 'local', enabled: () => true, guarded: () => true, owns: () => true, peerOwns: id => id === thread.id });
  const input = { operationId: 'headlines', text: '見出しは短くする', pin: false };
  assert.throws(() => old.rememberFromTurn(thread.id, turnId, input), /owning Runner/);
  assert.throws(() => primary.rememberFromTurn(thread.id, 'old-turn', input, true), /active turn/);
  const saved = primary.rememberFromTurn(thread.id, turnId, input, true);
  assert.deepEqual(primary.rememberFromTurn(thread.id, turnId, input, true), saved);
  assert.throws(() => primary.rememberFromTurn(thread.id, turnId, { ...input, text: 'Different note' }, true), /different change/);
  assert.equal(saved.note?.pinned, false);
  assert.match(primary.recallFromTurn(thread.id, turnId, { query: '見出し' }, true), /\[yours · MEMORY\.md\] 見出しは短くする/);
  assert.throws(() => primary.recallFromTurn(thread.id, turnId, { scope: 'group' }, true), /cannot use that memory scope/);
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
  assert.throws(() => primary.recallFromTurn(thread.id, turnId, {}, true), /active turn/);
});

test('Bot Threads cannot be packed for moving, and a copy retains its read-only link', async () => {
  const home = tmpDir();
  let runtime: BotRuntime;
  const h = makeHarness(home, {}, { botContext: rec => runtime.context(rec) });
  runtime = new BotRuntime({ home, runner: () => h.runner, owner: () => 'local', enabled: () => true, guarded: () => true, owns: () => true });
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
      enabled: () => true, guarded: () => true, owns: () => true,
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
  let enabled = true;
  const h = makeHarness(home, {}, { botContext: rec => runtime.context(rec), botFolderRefusal: (cwd, id) => runtime.folderRefusal(cwd, id) });
  runtime = new BotRuntime({
    home, runner: () => h.runner, owner: () => 'local', enabled: () => enabled, guarded: () => true, owns: () => true,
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
  enabled = false;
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
    home, runner: () => runner, owner: () => 'local', enabled: () => true, guarded: () => true, owns: () => true,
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
  const options = { home, runner: () => h.runner, owner: () => 'source', enabled: () => true, guarded: () => true, owns: () => true };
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

test('a pending memory review cannot commit after the workspace restarts with the same review options', async t => {
  const home = tmpDir();
  let runtime: BotRuntime;
  const h = makeHarness(home, {}, { botContext: rec => runtime.context(rec) });
  runtime = new BotRuntime({ home, runner: () => h.runner, owner: () => 'local',
    enabled: () => true, guarded: () => true, owns: () => true });
  t.after(async () => { runtime.stopReviews(); await h.runner.shutdown(); });
  const repo = new BotRepository(join(home, 'bots'), 'local');
  const bot = repo.create({ name: 'Reviewer' });
  const bound = repo.setModelBinding(bot.id, bot.revision, { provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  repo.setAutomation(bot.id, bound.revision, 'reviewEnabled', true, randomUUID());
  const { conversation } = runtime.methods['bots.conversations.create']({ botId: bot.id, operationId: 'review-source' }) as {
    conversation: { id: string; threadId: string };
  };
  h.runner.send(conversation.threadId, 'Write concise quarterly reports.', [], { botSource: { kind: 'owner' } });
  await tick();
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();
  assert.equal(h.runner.threads.get(conversation.threadId)?.rec.status, 'idle');
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  runtime.startReviews({
    clock: h.clock, redact: String, onError: () => assert.fail('Review unexpectedly failed'),
    askers: { claude: async () => {
      const first = ++calls === 1;
      if (first) { entered.resolve(); await release.promise; }
      return { ok: true, text: JSON.stringify({ changes: [{ op: 'add', text: first ? 'Old review result' : 'New review result' }] }) };
    } },
  });
  h.clock.advance(2_000);
  await tick();
  assert.equal(calls, 1);
  await entered.promise;

  runtime.workspaceAdopted();
  release.resolve();
  await tick();
  const checkpoint = join(home, 'bots', 'reviews', conversation.id + '.json');
  assert.equal(existsSync(checkpoint), false, 'the old session must neither write a candidate nor advance the cursor');
  h.clock.advance(2_000);
  await tick();
  assert.equal(calls, 2);
  assert.match(readFileSync(checkpoint, 'utf8'), /New review result/);
});

for (const situation of ['after reopen', 'without another post', 'while a later post is active', 'after a newer post has settled'] as const) test(`replacing the Group keeper retries the same owner post ${situation}`, async t => {
  const home = realpathSync.native(tmpDir());
  process.connected ??= false;
  process.send ??= () => false;
  t.mock.property(process, 'connected', true);
  t.mock.property(process, 'send', () => false);
  t.mock.property(process, 'env', { ...process.env, THREADBEAR_SUPERVISED: '1', THREADBEAR_BOT_FORMAT_GUARD: '1',
    THREADBEAR_BOT_FORMAT_HOME: home, THREADBEAR_BOT_FORMAT_GUARD_VERSION: '27' });
  let runtime: BotRuntime;
  const h = makeHarness(home, {}, {
    botContext: rec => runtime.context(rec), botGroupQueue: (id, ref) => runtime.groupQueue(id, ref),
    botGroupWorkFolder: rec => runtime.groupWorkFolder(rec),
  });
  const createRuntime = () => new BotRuntime({ home, runner: () => h.runner, owner: () => 'local',
    enabled: () => true, guarded: () => true, owns: () => true, canChangePrivacy: () => true });
  runtime = createRuntime();
  t.after(async () => { runtime.stopRequests(); runtime.stopReviews(); await h.runner.shutdown(); });
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'local');
  const bot = (name: string) => {
    const row = repo.create({ name });
    repo.setModelBinding(row.id, row.revision, { provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6' });
    return row;
  };
  const first = bot('Old keeper');
  const second = bot('New keeper');
  const groups = runtime.groups();
  const group = groups.create({ title: 'Desk', teamId: repo.workspaceId(), adminId: first.id, memberIds: [first.id, second.id] });
  const review = new ReviewCheckpoints(join(root, 'reviews'));
  const memory = new PersonalMemory(join(root, 'memory', 'group-' + group.id), { scope: 'group' });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const deps = {
    clock: h.clock, redact: String, onError: () => assert.fail('Group review unexpectedly failed'),
    groupApply: applyGroupReviewChange,
    askers: { claude: async ({ prompt }: { prompt: string }) => {
      const firstCall = ++calls === 1;
      assert.match(prompt, /User: Remember the one-page rule/);
      if (firstCall) {
        assert.match(prompt, /Old keeper: I noted the rule/);
        started.resolve();
        await release.promise;
      } else {
        assert.doesNotMatch(prompt, /I noted the rule/);
        assert.doesNotMatch(prompt, /later owner post/, 'the keeper change proves only the original page');
      }
      return { ok: true as const, text: JSON.stringify({ changes: [{ op: 'add', text: firstCall ? 'Old answer' : 'Keep documents to one page' }] }) };
    } },
  };
  runtime.startRequests();
  runtime.startReviews(deps);
  const post = groups.post(group.id, randomUUID(), 'Remember the one-page rule.');
  await tick();
  h.adapter.last.init();
  h.adapter.last.text('answer', 'I noted the rule');
  h.adapter.last.result('completed');
  await tick();
  groups.recover();
  h.clock.advance(2_000);
  await tick();
  await started.promise;
  assert.ok(review.groupCheckpoint(group.id).firstWindow);
  if (situation === 'while a later post is active') {
    groups.post(group.id, randomUUID(), 'There is a later owner post too.');
    await tick();
    h.adapter.last.init();
    assert.equal(groups.read(group.id).round?.status, 'running');
  }
  await groups.update(group.id, group.revision, { adminId: second.id, memberIds: [second.id] });
  if (situation === 'after a newer post has settled') {
    groups.post(group.id, randomUUID(), 'There is a later owner post too.');
    await tick();
    h.adapter.last.init();
    h.adapter.last.text('later', 'Reply outside the old proof');
    h.adapter.last.result('completed');
    await tick();
    groups.recover();
    assert.equal(groups.read(group.id).round?.status, 'done');
  }
  assert.equal(readFileSync(join(home, 'bots-format.json'), 'utf8').trim(), '27');
  assert.match(readFileSync(join(root, 'groups', group.id + '.jsonl'), 'utf8'), /"reviewKeeperChange"/);
  if (situation === 'after reopen') {
    runtime.stopReviews();
    runtime.stopRequests();
    runtime = createRuntime();
    runtime.startRequests();
    runtime.startReviews(deps);
  }
  release.resolve();
  await tick();
  assert.deepEqual(memory.history(), []);
  h.clock.advance(2_000);
  await tick();
  assert.equal(calls, 2, 'the durable Group change schedules the existing unread post');
  assert.equal(review.groupCheckpoint(group.id).firstWindow, undefined);
  if (situation !== 'while a later post is active') {
    assert.deepEqual(review.groupCheckpoint(group.id).batches[0].source.post, { id: post.eventId, seq: post.seq });
  }
  assert.deepEqual(memory.list(h.runner.isoNow().slice(0, 10)).map(note => note.text), ['Keep documents to one page']);
});

test('an owner recovery retries the committed Group journal after a lost write response without another model call', async t => {
  const home = realpathSync.native(tmpDir());
  process.connected ??= false;
  process.send ??= () => false;
  t.mock.property(process, 'connected', true);
  t.mock.property(process, 'send', () => false);
  t.mock.property(process, 'env', { ...process.env, THREADBEAR_SUPERVISED: '1', THREADBEAR_BOT_FORMAT_GUARD: '1',
    THREADBEAR_BOT_FORMAT_HOME: home, THREADBEAR_BOT_FORMAT_GUARD_VERSION: '27' });
  let runtime: BotRuntime;
  const h = makeHarness(home, {}, {
    botContext: rec => runtime.context(rec), botGroupQueue: (id, ref) => runtime.groupQueue(id, ref),
  });
  runtime = new BotRuntime({ home, runner: () => h.runner, owner: () => 'local',
    enabled: () => true, guarded: () => true, owns: () => true, canChangePrivacy: () => true });
  const panel = runtime.profilePanelControl();
  t.after(async () => { runtime.stopRequests(); runtime.stopReviews(); await h.runner.shutdown(); });
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'local');
  const keeper = repo.create({ name: 'Keeper' });
  repo.setModelBinding(keeper.id, keeper.revision, { provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const groups = runtime.groups();
  const group = groups.create({ title: 'Desk', teamId: repo.workspaceId(), adminId: keeper.id, memberIds: [keeper.id] });
  const review = new ReviewCheckpoints(join(root, 'reviews'));
  const memory = new PersonalMemory(join(root, 'memory', 'group-' + group.id), { scope: 'group' });
  const errors: string[] = [];
  let asks = 0;
  let writes = 0;
  runtime.startRequests();
  runtime.startReviews({
    clock: h.clock, redact: String, onError: key => errors.push(key),
    groupApply: (...args) => {
      const result = applyGroupReviewChange(...args);
      if (++writes === 1) throw new Error('Fixture lost the saved journal response.');
      return result;
    },
    askers: { claude: async () => {
      if (++asks === 1) throw new Error('Fixture lost the first model response.');
      return { ok: true, text: '{"changes":[{"op":"add","text":"Keep the source note."}]}' };
    } },
  });
  const original = groups.post(group.id, randomUUID(), 'Keep the source note.');
  await tick();
  const cli = h.adapter.last;
  cli.init();
  cli.text('answer', 'The old reply.');
  cli.result('completed');
  await tick();
  groups.recover();
  h.clock.advance(2_000);
  await tick();
  assert.ok(review.groupCheckpoint(group.id).firstWindow);
  const threadId = groups.read(group.id).threads[keeper.id].threadId;
  const modelReply = h.events(threadId).find(event => event.type === 'assistant.text' && event.text === 'The old reply.')!;
  const state = h.runner.threads.get(threadId)!;
  state.rec.withheldSeqs = [modelReply.seq];
  h.runner.store.save(state.rec);
  const lease = await panel.open({ groupId: group.id }, () => true, () => {});
  t.after(() => { panel.close({ id: lease.id }); });
  const origin = new URL(lease.url).origin;
  const headers = { 'X-Threadbear-Profile': lease.id };
  const info = await fetch(origin + '/api/group-memory', { headers });
  const { reviewRetry } = await info.json() as { reviewRetry: string };
  assert.match(reviewRetry, /^[a-f0-9]{64}$/);
  const response = await fetch(origin + '/api/group-memory/retry-review', {
    method: 'POST', headers: { ...headers, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: reviewRetry }),
  });
  assert.notEqual(response.status, 200);
  const committed = review.groupCheckpoint(group.id).batches[0];
  assert.equal(committed.application?.state, 'applying');
  assert.deepEqual(committed.source.post, { id: original.eventId, seq: original.seq });
  assert.equal(memory.history().length, 1);
  h.clock.advance(2_000);
  await tick();
  assert.equal(asks, 2, 'writing the existing batch never invokes the model again');
  assert.equal(review.groupCheckpoint(group.id).batches[0].application?.state, 'settled');
  assert.equal(memory.history().length, 1);
  assert.deepEqual(errors, ['group:' + group.id]);
});

for (const [firstPageSize, eraseBeforeReread] of [[1, false], [8, false], [8, true]] as const) test(
  `ordinary Group posting saves ${firstPageSize} changes${eraseBeforeReread ? ' and does not undo erasure' : ' after settlement'}`, async t => {
  const home = realpathSync.native(tmpDir());
  process.connected ??= false;
  t.mock.property(process, 'connected', true);
  process.send ??= () => false;
  t.mock.property(process, 'send', () => false);
  t.mock.property(process, 'env', { ...process.env, THREADBEAR_SUPERVISED: '1', THREADBEAR_BOT_FORMAT_GUARD: '1',
    THREADBEAR_BOT_FORMAT_HOME: home, THREADBEAR_BOT_FORMAT_GUARD_VERSION: '26' });
  let runtime: BotRuntime;
  const h = makeHarness(home, {}, {
    botContext: rec => runtime.context(rec), botGroupQueue: (id, ref) => runtime.groupQueue(id, ref),
    botGroupWorkFolder: rec => runtime.groupWorkFolder(rec),
  });
  let writable = true;
  runtime = new BotRuntime({ home, runner: () => h.runner, owner: () => 'local',
    enabled: () => true, guarded: () => true, owns: () => true, canChangePrivacy: () => writable,
    eraseNoteFromMirror: async () => ({ done: true }) });
  t.after(async () => { runtime.stopRequests(); runtime.stopReviews(); await h.runner.shutdown(); });
  const repo = new BotRepository(join(home, 'bots'), 'local');
  const bot = repo.create({ name: 'Reviewer' });
  repo.setModelBinding(bot.id, bot.revision, { provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const groups = runtime.groups();
  const desk = groups.create({ title: 'Desk', teamId: repo.workspaceId(), adminId: bot.id, memberIds: [bot.id] });
  const another = groups.create({ title: 'Another desk', teamId: repo.workspaceId(), adminId: bot.id, memberIds: [bot.id] });
  const read = (id: string) => new PersonalMemory(join(home, 'bots', 'memory', 'group-' + id), { scope: 'group' });
  const notices: object[] = [];
  const unlisten = h.runner.onNotification(note => {
    if (note.method === 'bots.groups.memoryUpdated') {
      assert.equal(read(note.params.groupId).history().length, firstPageSize);
      notices.push(note.params);
    }
  });
  t.after(unlisten);
  runtime.startRequests();
  let modelCalls = 0;
  runtime.startReviews({
    clock: h.clock, redact: String, onError: () => assert.fail('Review unexpectedly failed'),
    groupApply: applyGroupReviewChange,
    askers: { claude: async req => {
      modelCalls++;
      assert.equal(req.account.id, 'claude-3');
      assert.match(req.prompt, /日本語/);
      assert.match(req.prompt, /保存方針確定/);
      if (modelCalls === 1) {
        assert.match(req.prompt, /MEMORY\.md has 0 of 12000 characters \(group\) and 0 of 4000 \(team\)/);
      } else {
        assert.match(req.prompt, /確定した覚書 1/);
      }
      const changes = Array.from({ length: firstPageSize }, (_, i) =>
        ({ op: 'add', text: '確定した覚書 ' + (i + 1), team: true, topic: 'Editorial' }));
      return { ok: true, text: JSON.stringify({ changes }) };
    } },
  });
  const firstPost = runtime.methods['bots.groups.post']({ groupId: desk.id, operationId: 'first-owner', text: '保存方針確定', reviewLanguage: 'ja' });
  assert.deepEqual(runtime.methods['bots.groups.post']({
    groupId: desk.id, operationId: 'first-owner', text: '保存方針確定', reviewLanguage: 'en',
  }), firstPost, 'an acknowledgement retry keeps the language first accepted');
  await tick();
  h.adapter.last.init();
  h.clock.advance(2_000);
  await tick();
  assert.equal(modelCalls, 0);
  h.adapter.last.text('answer', 'I noted the policy.');
  h.adapter.last.result('completed');
  await tick();
  groups.recover();
  h.clock.advance(1_999);
  groups.recover();
  await tick();
  assert.equal(modelCalls, 0);
  h.clock.advance(1);
  await tick();
  assert.equal(modelCalls, 1, 'unchanged recovery must not reschedule the timer');
  const saved = read(desk.id).list(h.runner.isoNow().slice(0, 10)).map(note => [note.text, note.topic, note.pinned]);
  assert.equal(saved.length, firstPageSize);
  assert.ok(saved.every(([text, topic, pinned]) => String(text).startsWith('確定した覚書 ') && topic === 'editorial' && pinned === false));
  assert.match(readFileSync(join(home, 'bots', 'memory', 'group-' + desk.id, 'editorial.md'), 'utf8'), /source: group "Desk" #\d+/);
  assert.equal(read(another.id).history().length, 0);
  assert.deepEqual(notices, [{ groupId: desk.id, changed: firstPageSize }]);
  assert.doesNotMatch(readFileSync(join(home, 'bots', 'reviews', 'group-' + desk.id + '.json'), 'utf8'), /確定した覚書/);
  if (eraseBeforeReread) {
    const memory = read(desk.id);
    const removed = memory.list(h.runner.isoNow().slice(0, 10)).find(note => note.text === '確定した覚書 1');
    assert.ok(removed);
    runtime.beginNoteErasure({ ...repo.workspaceIdentity(), scope: { kind: 'group', id: desk.id },
      entryId: removed.id, operationId: randomUUID(), expectedRevision: memory.revision(), time: h.runner.isoNow() });
    h.clock.advance(2_000);
    await tick();
    assert.equal(modelCalls, 1, 'the offline erasure suspended the already scheduled second read');
    await runtime.resumeNoteErasures();
    await tick();
    h.clock.advance(2_000);
    await tick();
    assert.equal(modelCalls, 1, 'finishing erasure does not re-read its old post');
    assert.equal(memory.list(h.runner.isoNow().slice(0, 10)).some(note => note.text === removed.text), false);
    return;
  }
  h.clock.advance(2_000);
  await tick();
  const expectedCalls = firstPageSize === 8 ? 2 : 1;
  assert.equal(modelCalls, expectedCalls, 'only a full batch with real changes needs a reread');
  assert.equal(read(desk.id).history().length, firstPageSize, 'a duplicate answer did not add a second copy');
  assert.deepEqual(notices, [{ groupId: desk.id, changed: firstPageSize }]);
  const usage = readFileSync(join(home, 'models', 'usage.ndjson'), 'utf8');
  assert.equal(usage.match(/"job":"group-review"/g)?.length, expectedCalls);
  assert.doesNotMatch(usage, /保存方針確定|確定した覚書/);
  writable = false;
  groups.recover();
  h.clock.advance(10_000);
  await tick();
  assert.equal(modelCalls, expectedCalls);
});

test('a paired Group post reconciles the actual owner ledger receipt, even with another identical message', async t => {
  const home = realpathSync.native(tmpDir());
  process.connected ??= false;
  process.send ??= () => false;
  t.mock.property(process, 'connected', true);
  t.mock.property(process, 'send', () => false);
  t.mock.property(process, 'env', { ...process.env, THREADBEAR_SUPERVISED: '1', THREADBEAR_BOT_FORMAT_GUARD: '1',
    THREADBEAR_BOT_FORMAT_HOME: home, THREADBEAR_BOT_FORMAT_GUARD_VERSION: '27' });
  let runtime: BotRuntime;
  let owns = true;
  const h = makeHarness(home, {}, {
    botContext: rec => runtime.context(rec), botGroupQueue: (id, ref) => runtime.groupQueue(id, ref),
    botGroupWorkFolder: rec => runtime.groupWorkFolder(rec),
  });
  const open = () => new BotRuntime({ home, runner: () => h.runner, owner: () => 'local',
    enabled: () => true, guarded: () => true, owns: () => owns, canChangePrivacy: () => owns });
  runtime = open();
  t.after(() => h.runner.shutdown());
  const repo = new BotRepository(join(home, 'bots'), 'local');
  const keeper = repo.create({ name: 'Keeper' });
  repo.setModelBinding(keeper.id, keeper.revision, { provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const identity = repo.workspaceIdentity();
  const group = runtime.groups().create({ title: 'Example', teamId: identity.workspaceId, adminId: keeper.id, memberIds: [keeper.id] });
  const text = '同じ投稿';
  const op = randomUUID();
  const action = { kind: 'group.post', groupId: group.id, text };
  const call = (operationId: string, epoch = identity.epoch, sent = action) =>
    runtime.applyDeviceAction({ workspaceId: identity.workspaceId, epoch, operationId, action: sent }, String);

  const earlier = await call(randomUUID());
  const later = await call(op); // The transport loses this response.
  assert.equal(earlier.outcome, 'saved');
  assert.equal(later.outcome, 'saved');
  assert.ok('eventId' in earlier && 'eventId' in later && earlier.eventId !== later.eventId);
  runtime = open(); // Reopen the actual Group file, not its in-memory instance.
  assert.deepEqual(await call(op), later);
  await assert.rejects(call(op, identity.epoch, { ...action, text: '別の本文' }), /different post/);
  await assert.rejects(call(op, identity.epoch + 1), /workspace changed/);
  const posts = runtime.groups().store.get(group.id).events.filter(event => event.kind === 'post');
  assert.deepEqual(posts.map(({ id, text }) => ({ id, text })), [{ id: earlier.eventId, text }, { id: later.eventId, text }]);
  const selection = { runnerId: identity.ownerRunnerId, workspaceId: identity.workspaceId, epoch: identity.epoch, groupId: group.id };
  const scrubber = new Scrubber({ env: {}, folders: false });
  const scope = scrubber.stableText();
  assert.ok(scope);
  const history = (locator = selection, excluded = new Set<string>()) => runtime.readPairedGroup(locator, scope, excluded);
  const detachedBook = t.mock.method(runtime.groups().store, 'get', () => { throw new Error('paired paging cloned the whole book'); });
  assert.deepEqual(history()?.events.map(row => row.id), [earlier.eventId, later.eventId]);
  assert.equal(detachedBook.mock.callCount(), 0);
  detachedBook.mock.restore();
  assert.equal(history({ ...selection, runnerId: 'old-runner' }), undefined);
  assert.equal(history({ ...selection, workspaceId: randomUUID() }), undefined);
  assert.equal(history({ ...selection, epoch: selection.epoch + 1 }), undefined);
  assert.equal(history({ ...selection, groupId: randomUUID() }), undefined);
  assert.equal(history(selection, new Set([keeper.id])), undefined, 'withdrawing the current member hides the Group before privacy is saved');
  scrubber.known.add('group-fixture-protected-marker');
  assert.equal(history(), undefined, 'a policy change withdraws the prepared local read');
  const refreshed = scrubber.stableText();
  assert.ok(refreshed);
  assert.deepEqual(runtime.readPairedGroup(selection, refreshed, new Set())?.events.map(row => row.id), [earlier.eventId, later.eventId]);
  owns = false;
  assert.equal(runtime.readPairedGroup(selection, refreshed, new Set()), undefined);
  await assert.rejects(call(op), /workspace|updated Runner/);
});

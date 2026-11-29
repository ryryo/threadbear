// DS-Bot group-work.test.js parallel batch, partial result, restart and
// finalizing cases, adapted to the native CLI and approval fixture.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import type { UserInput } from '../../../src/adapters/types.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { groupMethods } from '../../../src/bots/group-rpc.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { TaskJournal } from '../../../src/bots/task-journal.ts';
import { BotTaskThreads } from '../../../src/bots/task-threads.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { newRuntime } from '../../../src/runner/runtime.ts';
import { TrustOffThread } from '../../../src/trust-off-thread.ts';
import { FakeSession, makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

function fixture(deps: Parameters<typeof makeHarness>[2] = {}, onReviewState?: (id: string, watermark?: number) => void) {
  const home = tmpDir();
  const root = join(home, 'bots');
  let service: BotGroups;
  let tasks: BotTaskThreads;
  let handingOver = false;
  const h = makeHarness(home, {}, {
    botContext: rec => {
      if (rec.botLink?.taskId) tasks.active(rec);
      else service.threads.check(rec);
      return 'Group fixture instructions';
    },
    botGroupQueue: (id, ref) => service.queue(id, ref),
    botGroupWorkFolder: rec => service.threads.workFolder(rec),
    botTaskQueue: (id, ref) => tasks.queue(id, ref),
    ...deps,
  });
  const repo = new BotRepository(root, 'runner');
  const chief = repo.create({ name: 'Chief' });
  const writer = repo.create({ name: 'Writer' });
  const tester = repo.create({ name: 'Tester' });
  const journal = new TaskJournal(root, atomicWriteFileSync, () => {}, () => service?.activeCount() ?? 0);
  tasks = new BotTaskThreads({
    runner: h.runner, repo, journal,
    owns: () => true, parent: () => undefined, groupOrigin: rec => service.taskOrigin(rec),
    groupActive: task => service.taskActive(task), groupReply: task => service.taskReply(task),
  });
  const restore = () => service = new BotGroups({
    runner: h.runner, owns: () => true, store: new GroupStore(root, repo, kept => {
      if (handingOver && !kept) throw new Error('Wait for the Runner to finish handing over.');
    }, atomicWriteFileSync, () => true, () => true), otherActive: () => journal.activeCount(),
    tasks: (id, roundId) => tasks.groupTasks(id, roundId), stopTasks: (id, threadIds) => tasks.stopGroup(id, threadIds),
    onReviewState,
  });
  const groups = restore();
  const draft = { teamId: repo.workspaceId(), adminId: chief.id, memberIds: [chief.id, writer.id, tester.id] };
  const group = groups.create({ ...draft, title: 'Desk' });
  return { h, repo, chief, writer, tester, group, draft, restore, tasks, journal, service: () => service,
    handover: (waiting: boolean) => { handingOver = waiting; } };
}

test('a Group folder applies to the next queued input, preserving its Thread and turn id', async t => {
  const f = fixture();
  t.after(() => f.h.runner.shutdown());
  const { h, group, chief } = f;
  const root = tmpDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selected = join(root, process.platform === 'win32' ? '共有' : '共有 ');
  mkdirSync(selected);
  const groups = f.service();
  const command = (folder: string | null) => groups.store.setWorkFolder(group.id,
    { folder, expectedRevision: groups.store.get(group.id).group.revision, operationId: randomUUID() },
    { owner: f.repo.workspaceIdentity(), assertCurrent: () => true, assertNativeFolder: () => true, protectedRoots: () => [] });
  groups.post(group.id, 'first', 'First reply in the original folder.');
  await tick();
  const first = h.adapter.last;
  first.init();
  command(selected);
  assert.notEqual(first.opts.cwd, selected);
  assert.equal(first.sent.length, 1);
  groups.post(group.id, 'second', 'Second reply in the Group folder.');
  finish(first, 'First complete');
  await tick();
  groups.recover();
  await tick();
  const second = h.adapter.last;
  const saved = groups.read(group.id);
  const call = saved.round?.slots.find(slot => slot.id === chief.id);
  assert.equal(second.opts.cwd, selected);
  assert.equal(second.opts.threadId, first.opts.threadId);
  assert.equal(second.sent.length, 1);
  assert.equal(second.sent[0]?.id, call?.turnId);
  assert.equal(first.sent.length, 1);
  second.init();
  finish(second, 'Second complete');
  await tick();
  command(null);
  groups.post(group.id, 'third', 'Back in the member folder.');
  await tick();
  groups.recover();
  await tick();
  assert.equal(h.adapter.last.opts.cwd, first.opts.cwd);
  assert.equal(h.adapter.last.opts.threadId, first.opts.threadId);
  assert.equal(h.adapter.last.sent.length, 1);
  assert.equal(second.opts.cwd, selected, 'an earlier session keeps its working directory');
});

test('a replaced working directory leaves the Group input queued until the same directory is restored', async t => {
  const f = fixture();
  t.after(() => f.h.runner.shutdown());
  const { h, group, chief } = f;
  const root = tmpDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'desk');
  const retained = join(root, 'original');
  mkdirSync(folder);
  const groups = f.service();
  groups.store.setWorkFolder(group.id, { folder, expectedRevision: group.revision, operationId: randomUUID() }, {
    owner: f.repo.workspaceIdentity(), assertCurrent: () => true, assertNativeFolder: () => true, protectedRoots: () => [],
  });
  renameSync(folder, retained);
  mkdirSync(folder);
  groups.post(group.id, 'queued', 'Use the selected work folder.');
  await tick();
  const saved = groups.read(group.id);
  const threadId = saved.threads[chief.id].threadId;
  const call = saved.round?.slots.find(slot => slot.id === chief.id);
  assert.ok(call?.turnId);
  assert.equal(h.adapter.sessions.length, 0);
  assert.deepEqual(h.runner.store.load(threadId)?.queue.map(input => input.turnId), [call.turnId]);
  assert.equal(h.events(threadId).some(event => event.type === 'user.message'), false);
  rmSync(folder, { recursive: true });
  renameSync(retained, folder);
  f.restore().recover();
  await tick();
  assert.equal(h.adapter.last.opts.cwd, folder);
  assert.equal(h.adapter.last.opts.threadId, threadId);
  assert.deepEqual(h.adapter.last.sent.map(input => input.id), [call.turnId]);
});

test('a Group input already written to the transcript remains queued when the folder changes during CLI release', async t => {
  const f = fixture();
  t.after(() => f.h.runner.shutdown());
  const { h, group } = f;
  const root = tmpDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const next = join(root, 'next');
  const retained = join(root, 'retained');
  mkdirSync(next);
  const groups = f.service();
  groups.post(group.id, 'first', 'Start in the original folder.');
  await tick();
  const first = h.adapter.last;
  first.init();
  first.slowExit = true;
  groups.store.setWorkFolder(group.id, { folder: next, expectedRevision: group.revision, operationId: randomUUID() }, {
    owner: f.repo.workspaceIdentity(), assertCurrent: () => true, assertNativeFolder: () => true, protectedRoots: () => [],
  });
  groups.post(group.id, 'deferred', 'Keep this input until the folder is back.');
  finish(first, 'Done in the old folder.');
  await tick();
  groups.recover();
  await tick();
  const threadId = first.opts.threadId;
  const id = groups.read(group.id).round?.slots.find(slot => slot.threadId === threadId)?.turnId;
  assert.ok(id);
  assert.equal(h.events(threadId).filter(row => row.type === 'user.message' && row.turnId === id).length, 1);
  assert.deepEqual(h.runner.store.load(threadId)?.queue.map(input => input.turnId), [id]);
  renameSync(next, retained);
  first.exit();
  await tick();
  assert.equal(h.adapter.sessions.length, 1, 'no replacement CLI sees the input');
  assert.deepEqual(h.runner.store.load(threadId)?.queue.map(input => input.turnId), [id]);
  renameSync(retained, next);
  f.restore().recover();
  await tick();
  assert.equal(h.adapter.last.opts.cwd, next);
  assert.deepEqual(h.adapter.last.sent.map(input => input.id), [id]);
  assert.equal(h.events(threadId).filter(row => row.type === 'user.message' && row.turnId === id).length, 1);
  assert.deepEqual(h.runner.store.load(threadId)?.queue, []);
  groups.recover();
  assert.equal(groups.read(group.id).round?.slots.find(slot => slot.threadId === threadId)?.status, 'speaking');
  finish(h.adapter.last, 'Done in the restored folder.');
  await tick();
  groups.recover();
  assert.ok(groups.read(group.id).events.some(row => row.kind === 'result' && row.text === 'Done in the restored folder.'));
});

test('a Group Task cannot start before its parent input crosses the adapter boundary', async t => {
  const f = fixture();
  const { h, group, chief, tasks } = f;
  t.after(() => h.runner.shutdown());
  const originalSend = FakeSession.prototype.send;
  let waiting: { session: FakeSession; input: UserInput } | undefined;
  t.mock.method(FakeSession.prototype, 'send', function (this: FakeSession, input: UserInput) {
    if (!waiting) waiting = { session: this, input };
    else originalSend.call(this, input);
  });
  const groups = f.service();
  groups.post(group.id, 'before-boundary', 'Start the editorial round.');
  await tick();
  const { threadId } = groups.read(group.id).threads[chief.id];
  assert.ok(waiting);
  const draft = { title: 'Check an outline', brief: 'Review this title', operationId: 'task-after-boundary' };
  await assert.rejects(tasks.start(threadId, draft, async () => 'ask'), /active Group reply/i);
  assert.deepEqual(tasks.groupTasks(group.id), []);
  originalSend.call(waiting.session, waiting.input);
  const task = await tasks.start(threadId, draft, async () => 'ask');
  assert.equal(task.group?.groupId, group.id);
  assert.equal(waiting.session.sent.length, 1);
});

test('a Group Task call does not persist the tool arguments or a path in a refusal', async t => {
  const { h, group, chief, service } = fixture();
  t.after(() => h.runner.shutdown());
  const groups = service();
  groups.post(group.id, 'folder-approval', 'Start the editorial round.');
  await tick();
  const { threadId } = groups.read(group.id).threads[chief.id];
  const session = h.adapter.last;
  session.init();
  const marker = '/synthetic/group/private-path';
  const itemId = 'group-task';
  session.out({ kind: 'event', event: { type: 'tool.call', itemId,
    name: 'mcp__threadbear__task_start', kind: 'mcp', title: marker, input: { folder: marker } } });
  session.out({ kind: 'event', event: { type: 'tool.result', itemId,
    ok: false, text: `Could not open ${marker}`, truncated: false, images: [] } });
  assert.ok(h.events(threadId).some(event => event.type === 'tool.call' && event.itemId === itemId));
  assert.ok(h.events(threadId).some(event => event.type === 'tool.result' && event.itemId === itemId));
  assert.equal(JSON.stringify(h.events(threadId)).includes(marker), false);
});

test('a Group input stays queued when its folder disappears during Claude startup preparation', async t => {
  const trust = new TrustOffThread();
  t.after(() => trust.close());
  const f = fixture({ offThread: trust });
  const { h, group, chief } = f;
  t.after(() => h.runner.shutdown());
  const root = tmpDir();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = join(root, 'desk');
  const retained = join(root, 'held');
  mkdirSync(folder);
  const groups = f.service();
  groups.store.setWorkFolder(group.id, { folder, expectedRevision: group.revision, operationId: randomUUID() }, {
    owner: f.repo.workspaceIdentity(), assertCurrent: () => true, assertNativeFolder: () => true, protectedRoots: () => [],
  });
  const entered = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<void>();
  t.mock.method(h.runner, 'claudeLooks', async () => {
    entered.resolve();
    await prepared.promise;
    return undefined;
  });
  groups.post(group.id, 'before-startup', 'Send only in the selected folder.');
  await entered.promise;
  const { threads, round } = groups.read(group.id);
  const { threadId } = threads[chief.id];
  const id = round?.slots.find(slot => slot.threadId === threadId)?.turnId;
  assert.ok(id);
  renameSync(folder, retained);
  prepared.resolve();
  await tick();
  assert.equal(h.adapter.sessions.length, 0);
  assert.deepEqual(h.runner.store.load(threadId)?.queue.map(input => input.turnId), [id]);
  renameSync(retained, folder);
  groups.recover();
  await tick();
  assert.equal(h.adapter.last.opts.cwd, folder);
  assert.deepEqual(h.adapter.last.sent.map(input => input.id), [id]);
  assert.equal(h.events(threadId).filter(row => row.type === 'user.message' && row.turnId === id).length, 1);
});

test('a cold Group start after the send boundary settles as unknown without starting another CLI', async t => {
  const f = fixture();
  t.after(() => f.h.runner.shutdown());
  const { h, group, chief } = f;
  const folder = tmpDir();
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const groups = f.service();
  groups.store.setWorkFolder(group.id, { folder, expectedRevision: group.revision, operationId: randomUUID() }, {
    owner: f.repo.workspaceIdentity(), assertCurrent: () => true, assertNativeFolder: () => true, protectedRoots: () => [],
  });
  groups.post(group.id, 'to-cold-start', 'Ask the Group member.');
  await tick();
  const { threadId } = groups.read(group.id).threads[chief.id];
  const sent = h.adapter.last.sent[0];
  const saved = h.runner.store.load(threadId);
  assert.ok(saved && sent.id);
  assert.equal(saved.botGroupDispatchTurnId, sent.id);
  assert.deepEqual(saved.queue, []);
  // Reopen using the saved reservation even if a lagging status happens
  // to look idle. The fake adapter has no live process or external effect.
  saved.status = 'idle';
  delete saved.turnId;
  const cold = { rec: saved, rt: newRuntime(0) };
  h.runner.threads.set(threadId, cold);
  assert.equal(h.runner.recover(cold), false);
  f.restore().recover();
  await tick();
  assert.equal(h.adapter.sessions.length, 1);
  assert.equal(h.adapter.last.sent.length, 1);
  assert.equal(h.events(threadId).filter(row => row.type === 'user.message' && row.turnId === sent.id).length, 1);
  const end = h.events(threadId).find(row => row.type === 'turn.completed' && row.turnId === sent.id);
  assert.ok(end?.type === 'turn.completed');
  assert.equal(end.botInputDelivery, 'unknown');
  assert.match(end.error ?? '', /not replayed/);
  assert.ok(!f.service().read(group.id).round?.slots.some(slot => slot.status === 'speaking'));
});

test('a saved Group notice follows its members after reopening and does not reach another Group', async t => {
  const f = fixture();
  t.after(() => f.h.runner.shutdown());
  const notice = '返信ではテストの結果を記載\n判断の根拠も添える';
  const groupId = f.group.id;
  const selected = await f.service().updateSettings(groupId, {
    operationId: '8274b35f-25c9-4980-99d9-6bd7952ec143', expectedRevision: f.group.revision, changes: { notice },
  }, { owner: f.repo.workspaceIdentity(), assertCurrent: () => true });
  assert.equal(selected.status, 'saved');
  const groups = f.restore();
  const other = groups.create({ ...f.draft, title: 'Independent desk' });
  groups.post(groupId, 'first', 'Check the notes');
  groups.post(other.id, 'second', 'Do separate work');
  await tick();
  const selectedThread = groups.read(groupId).threads[f.chief.id].threadId;
  const otherThread = groups.read(other.id).threads[f.chief.id].threadId;
  const selectedSession = f.h.adapter.sessions.find(s => s.opts.threadId === selectedThread);
  const otherSession = f.h.adapter.sessions.find(s => s.opts.threadId === otherThread);
  assert.ok(selectedSession && otherSession);
  assert.ok(selectedSession.sent[0]?.text.includes('Group notice (shared instructions for every member):\n' + notice));
  assert.ok(!otherSession.sent[0]?.text.includes(notice));
  assert.equal(groups.read(groupId).events.find(row => row.kind === 'post')?.text, 'Check the notes');
});

function finish(session: FakeSession, reply: string) {
  session.text('answer', reply);
  session.result();
}

test('Group review observes completion after admission and settlement and cancels on stop', async t => {
  const seen: (number | undefined)[] = [];
  const f = fixture({}, (_, watermark) => seen.push(watermark));
  t.after(() => f.h.runner.shutdown());
  const groups = f.service();
  groups.post(f.group.id, 'owner-review-wake', 'Review this settled Group.');
  await tick();
  assert.deepEqual(seen, [undefined]);
  f.h.adapter.last.init();
  finish(f.h.adapter.last, 'The round finished.');
  await tick();
  groups.recover();
  const watermark = groups.store.get(f.group.id).events.at(-1)?.seq;
  assert.ok(watermark);
  assert.deepEqual(seen, [undefined, watermark]);
  await groups.stop(f.group.id);
  assert.deepEqual(seen, [undefined, watermark, undefined]);
});

test('automatic Group review reads the settled book, with only visible linked replies as context', async t => {
  const f = fixture();
  t.after(() => f.h.runner.shutdown());
  const { h, group, chief } = f;
  const groups = f.service();
  const draft = groups.post(group.id, 'policy', '文書命名規則統一');
  await tick();
  assert.equal(groups.reviewInput(group.id, undefined, text => text), undefined, 'the Group round has not settled');

  const session = h.adapter.last;
  session.init();
  finish(session, 'The Group can follow that rule.');
  await tick();
  groups.recover();
  assert.equal(groups.read(group.id).round?.status, 'done');
  const saved = groups.store.get(group.id);
  const source = saved.events.find(event => event.kind === 'result')!;
  assert.ok(source.result);
  groups.store.change(group.id, book => {
    groups.store.append(book, 'result', h.runner.isoNow(), { ...source, memberId: f.writer.id, text: 'Forged other member' });
    groups.store.append(book, 'post', h.runner.isoNow(), { operationId: 'scheduled', text: 'Test schedule',
      schedule: { id: randomUUID(), ceiling: 'ask', settingsRevision: 1 } });
    groups.store.append(book, 'post', h.runner.isoNow(), { text: 'Post without a receipt' });
  });

  const restored = f.restore();
  const input = restored.reviewInput(group.id, undefined, text => text);
  assert.equal(input?.keeper.id, chief.id);
  assert.deepEqual(input?.input.ownerTexts, ['文書命名規則統一']);
  assert.equal(input?.input.source?.id, draft.eventId);
  assert.deepEqual(input?.input.fresh.map(line => line.text), [
    'User: 文書命名規則統一', 'Chief: The Group can follow that rule.',
  ]);

  const thread = h.runner.threads.get(session.opts.threadId)!;
  const reply = h.events(thread.rec.id).find(row => row.type === 'assistant.text' && row.text === 'The Group can follow that rule.')!;
  thread.rec.withheldSeqs = [reply.seq];
  h.runner.store.save(thread.rec);
  assert.deepEqual(restored.reviewInput(group.id, undefined, text => text)?.input.fresh.map(line => line.text), ['User: 文書命名規則統一']);
  restored.store.freeze(group.id, h.runner.isoNow());
  assert.equal(restored.reviewInput(group.id, undefined, text => text), undefined, 'a stopped Group cannot be reviewed');
});

test('automatic Group proposals preserve the Group and Team scopes, and reject a late reply to changed input', async t => {
  const f = fixture();
  t.after(() => f.h.runner.shutdown());
  const { h, group, chief, repo } = f;
  const root = join(h.runner.cfg.home, 'bots');
  const { BotReviews } = await import('../../../src/bots/reviews.ts');
  const { ReviewCheckpoints } = await import('../../../src/bots/review-checkpoints.ts');
  const { ScopedMemory } = await import('../../../src/bots/scoped-memory.ts');
  const checkpoints = new ReviewCheckpoints(join(root, 'reviews'));
  const groups = f.service();
  const scoped = new ScopedMemory({ root, repo, group: id => {
    const row = groups.store.get(id).group;
    return { id, name: row.title, memberIds: row.memberIds, archived: Boolean(row.archivedAt) };
  } });
  const groupMemory = scoped.open({ kind: 'group', id: group.id }, { kind: 'owner' }, 'write');
  const teamMemory = scoped.open({ kind: 'team', id: group.teamId }, { kind: 'owner' }, 'write');
  const bound = repo.setModelBinding(chief.id, repo.get(chief.id).revision, {
    provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6',
  });
  repo.setAutomation(chief.id, bound.revision, 'reviewEnabled', false, randomUUID());
  const time = h.runner.isoNow();
  teamMemory.add('Team-only publishing instructions', {}, time);
  const groupNote = 'Existing Group editorial checklist';
  groupMemory.add(groupNote, {}, time);
  const post = groups.post(group.id, 'group-review-post', '毎週月曜文書整理');
  await tick();
  let uses = 0;
  let protects = 0;
  let changeWhileReading = true;
  let handOverWhileReading = false;
  let writable = true;
  const service = new BotReviews({
    root, repo, runner: h.runner, enabled: () => true, redact: String,
    group: { read: (id, since) => groups.reviewInput(id, since, String), memory: scoped,
      language: 'ja', writable: () => writable, protect: () => { protects++; return true; } },
    askers: { claude: async ({ account, model, prompt }) => {
      uses++;
      assert.equal(account.id, bound.modelBinding?.accountId);
      assert.equal(model, bound.modelBinding?.model);
      assert.match(prompt, /毎週月曜文書整理/);
      assert.match(prompt, /Japanese \(日本語\)/);
      assert.match(prompt, /Team-only publishing instructions/);
      if (changeWhileReading) groupMemory.add('New note saved while the model was reading', {}, time);
      if (handOverWhileReading) writable = false;
      return { ok: true, text: JSON.stringify({ changes: [
        { op: 'add', text: '毎週月曜日に文書を整理する' }, { op: 'edit', entry: 999, text: 'Do not persist an unlisted change' },
      ] }) };
    } },
  });
  await service.reviewGroup(group.id);
  assert.equal(uses, 0, 'a running round does not send a prompt');
  h.adapter.last.init();
  finish(h.adapter.last, 'The group acknowledged the schedule.');
  await tick();
  groups.recover();
  await service.reviewGroup(group.id);
  assert.equal(uses, 0, 'the keeper has turned automatic review off');
  repo.setAutomation(chief.id, repo.get(chief.id).revision, 'reviewEnabled', true, randomUUID());
  const stagedTeamData = join(root, 'memory', `team-${group.teamId}`, 'journal-erasure.jsonl');
  writeFileSync(stagedTeamData, 'The owner must recover this staged Team operation');
  await service.reviewGroup(group.id);
  assert.equal(uses, 0, 'review does not perform Team recovery');
  assert.equal(readFileSync(stagedTeamData, 'utf8'), 'The owner must recover this staged Team operation');
  rmSync(stagedTeamData);
  await service.reviewGroup(group.id);
  assert.equal(uses, 1);
  assert.equal(protects, 1, 'only the first window was protected before the model');
  assert.deepEqual(checkpoints.groupCheckpoint(group.id).batches, []);

  changeWhileReading = false;
  handOverWhileReading = true;
  await service.reviewGroup(group.id);
  assert.equal(uses, 2);
  assert.equal(protects, 1, 'the old owner did not commit the model result');
  assert.deepEqual(checkpoints.groupCheckpoint(group.id).batches, []);

  handOverWhileReading = false;
  writable = true;
  await service.reviewGroup(group.id);
  await service.reviewGroup(group.id);
  assert.equal(uses, 3, 'a saved page is not sent to the model again');
  assert.equal(protects, 2);
  const [latest] = new ReviewCheckpoints(join(root, 'reviews')).groupCheckpoint(group.id).batches;
  assert.deepEqual(latest.source.post, { id: post.eventId, seq: post.seq });
  assert.deepEqual(latest.reports[0].changes, [{ op: 'add', text: '毎週月曜日に文書を整理する', decision: 'pending' }]);
  assert.equal(latest.rejected, 1);
  assert.deepEqual(teamMemory.list(time.slice(0, 10)).map(note => note.text), ['Team-only publishing instructions']);
  assert.equal(groupMemory.list(time.slice(0, 10)).some(note => note.text === '毎週月曜日に文書を整理する'), false);
});

test('Group search pages the same saved events and ignores records without text', () => {
  const f = fixture();
  const groups = f.service();
  groups.store.change(f.group.id, book => {
    for (let i = 0; i < 21; i += 1) groups.store.append(book, 'post', f.h.runner.isoNow(), { text: `検索語 item ${i}` });
    groups.store.append(book, 'notice', f.h.runner.isoNow(), { reason: '検索語 item' });
  });
  const methods = groupMethods(() => groups, () => {});
  const search = (before?: number) => methods['bots.groups.find']({ groupId: f.group.id, query: '検索語 ITEM', before }) as {
    events: { seq: number; text: string }[]; hasMore: boolean;
  };
  const page = search();
  assert.equal(page.events.length, 20);
  assert.equal(page.events[0]?.text, '検索語 item 20');
  assert.equal(page.hasMore, true);
  const older = search(page.events.at(-1)?.seq);
  assert.deepEqual(older.events.map(row => row.text), ['検索語 item 0']);
  assert.equal(older.hasMore, false);
});

test('Chief delegates in parallel, preserves approval and output through recovery, and summarizes once', async () => {
  const f = fixture();
  const { h, group, chief, writer, tester } = f;
  let groups = f.service();
  assert.equal(h.adapter.sessions.length, 0, 'creation uses no Group model session');
  const post = groups.post(group.id, 'first', 'Draft a title');
  assert.equal(groups.post(group.id, 'first', 'Draft a title').eventId, post.eventId);
  await tick();
  const editor = h.adapter.last;
  editor.init();
  assert.throws(() => h.runner.send(editor.opts.threadId, 'Bypass the Group book'), /Group/);
  const batch = groups.delegate(editor.opts.threadId, 'batch', [writer.id, tester.id], 'Write and check the title');
  assert.equal(groups.delegate(editor.opts.threadId, 'batch', [writer.id, tester.id], 'Write and check the title').key, batch.key);
  await tick();
  assert.equal(h.adapter.sessions.length, 3);
  const work = groups.read(group.id).threads;
  assert.equal(work[chief.id].threadId, editor.opts.threadId);
  const writerSession = h.adapter.sessions.find(s => s.opts.threadId === work[writer.id].threadId)!;
  const testerSession = h.adapter.sessions.find(s => s.opts.threadId === work[tester.id].threadId)!;
  writerSession.init();
  testerSession.init();
  assert.throws(() => groups.delegate(testerSession.opts.threadId, 'cycle', [chief.id], 'Call Chief again'), /limit/);
  const approval = h.runner.requestAgentApproval(testerSession.opts.threadId, {
    name: 'mcp__threadbear__group_fixture', title: 'Approve the check', input: {},
  });
  const longResult = '承認待ちの間も読める日本語の結果。'.repeat(380) + ' Pinned checksum 検索語';
  finish(writerSession, longResult);
  finish(editor, 'Waiting for their results.');
  await tick();
  groups.recover();
  const partial = groups.read(group.id);
  const row = partial.events.find(event => event.kind === 'result' && event.memberId === writer.id);
  assert.ok(row);
  assert.deepEqual(groups.result(group.id, row.seq), { text: longResult, whole: true });
  assert.equal(partial.round?.slots.find(slot => slot.id === tester.id)?.status, 'speaking');
  assert.equal(editor.sent.length, 1);
  groups = f.restore();
  groups.recover();
  assert.equal(editor.sent.length, 1);
  const methods = groupMethods(() => groups, () => {});
  assert.deepEqual(methods['bots.groups.find']({ groupId: group.id, query: '検索語 CHECKSUM' }), {
    events: [row], hasMore: false,
  });
  assert.equal(groups.read(group.id).events.filter(event => event.memberId === writer.id).length, 1);
  const card = h.events(testerSession.opts.threadId).find(event => event.type === 'approval.requested');
  assert.ok(card);
  h.runner.respondApproval({ threadId: testerSession.opts.threadId, approvalId: card.approvalId, decision: 'allow' });
  assert.equal((await approval).decision, 'allow');
  finish(testerSession, 'The title passes.');
  await tick();
  groups.recover();
  await tick();
  const finalizing = groups.read(group.id);
  assert.equal(finalizing.round?.status, 'finalizing');
  assert.equal(finalizing.round?.slots.filter(slot => slot.summary).length, 1);
  assert.match(editor.sent.at(-1)?.text ?? '', /The title passes/);
  groups.post(group.id, 'next', 'Use the title');
  assert.equal(groups.read(group.id).queued, 1);
  groups = f.restore();
  groups.recover();
  assert.equal(editor.sent.length, 2);
  finish(editor, 'Here is the final title.');
  await tick();
  groups.recover();
  await tick();
  assert.equal(groups.read(group.id).events.filter(event => event.kind === 'summary').length, 1);
  assert.equal(groups.read(group.id).queued, 0);
  assert.match(editor.sent.at(-1)?.text ?? '', /Use the title/);
});

test('stopping one Group freezes later posts and leaves another Group session alone', async () => {
  const f = fixture();
  const { h, group, draft } = f;
  let groups = f.service();
  const other = groups.create({ ...draft, title: 'Independent' });
  groups.post(group.id, 'first', 'Start here');
  groups.post(other.id, 'other', 'Independent work');
  await tick();
  const threadId = groups.read(group.id).threads[f.chief.id].threadId;
  const member = h.adapter.sessions.find(s => s.opts.threadId === threadId)!;
  const separate = h.adapter.sessions.find(s => s.opts.threadId !== threadId)!;
  member.init();
  separate.init();
  groups.post(group.id, 'second', 'Wait for a deliberate resume');
  await groups.stop(group.id);
  assert.ok(member.killed);
  assert.equal(separate.killed, false);
  finish(member, 'Late reply');
  await tick();
  groups = f.restore();
  groups.recover();
  assert.equal(groups.read(group.id).frozen, true);
  assert.equal(groups.read(group.id).queued, 1);
  assert.ok(!groups.read(group.id).events.some(row => row.kind === 'result'));
});

test('a saved message calls both named members and ignores mentions in quoted context', async () => {
  const f = fixture();
  const { h, chief, group, writer, tester } = f;
  const groups = f.service();
  const source = groups.post(group.id, 'first', 'Discuss the title. Quoted from the last round: “@Writer”.');
  assert.deepEqual(source.mentions, []);
  assert.deepEqual(source.calleeIds, [chief.id]);
  await tick();
  const editor = h.adapter.last;
  editor.init();
  finish(editor, '@Writer @Tester check the title. See also `@Chief` and [a note](/@Chief).');
  await tick();
  groups.recover();
  await tick();
  const book = groups.read(group.id);
  assert.deepEqual(book.events.find(event => event.kind === 'batch')?.memberIds, [writer.id, tester.id]);
  assert.equal(book.round?.slots.filter(slot => slot.status === 'speaking').length, 2);
  assert.equal(h.adapter.sessions.length, 3);
});

test('native Tasks belong to the originating Group call, with a saved result or a scoped stop', async () => {
  for (const stopped of [false, true]) {
    const { h, group, tasks, service } = fixture();
    const groups = service();
    groups.post(group.id, 'first', 'Draft a title');
    await tick();
    const editor = h.adapter.last;
    editor.init();
    const task = await tasks.start(editor.opts.threadId, { title: 'Draft', brief: 'Propose a title', operationId: 'draft' }, async () => 'ask');
    assert.equal(task.group?.groupId, group.id);
    await tick();
    const worker = h.adapter.last;
    worker.init();
    assert.notEqual(worker.opts.threadId, editor.opts.threadId);
    finish(editor, 'The background draft is in progress.');
    await tick();
    groups.recover();
    assert.equal(groups.read(group.id).round?.status, 'running');
    assert.equal(groups.read(group.id).tasks[0]?.threadId, task.threadId);
    if (stopped) {
      await groups.stop(group.id);
      assert.equal(worker.killed, true);
      assert.equal(tasks.get(task.id).state.status, 'stopped');
    } else {
      finish(worker, '見出し案を保存しました。');
      await tick();
      tasks.recover();
      groups.recover();
      tasks.recover();
      groups.recover();
      const final = groups.read(group.id);
      assert.equal(final.round?.status, 'done');
      const rows = final.events.filter(row => row.kind === 'task-result');
      assert.equal(rows.length, 1);
      assert.deepEqual(groups.result(group.id, rows[0].seq), { text: '見出し案を保存しました。', whole: true });
    }
  }
});

test('the primary accepts delegated work from the same kept Group turn once', async () => {
  const { h, group, writer, service, handover } = fixture();
  const groups = service();
  groups.post(group.id, 'first', 'Draft a title');
  await tick();
  const editor = h.adapter.last;
  editor.init();
  const source = h.runner.threads.get(editor.opts.threadId)!;
  const turnId = source.rt.turn!.turnId;
  handover(true);
  assert.throws(() => groups.stop(group.id), /finish handing over/);
  assert.throws(() => groups.delegateKept(source.rec, 'wrong-turn', 'kept', [writer.id], 'Draft'), /cannot delegate/);
  const first = groups.delegateKept(source.rec, turnId, 'kept', [writer.id], 'Draft');
  const retry = groups.delegateKept(source.rec, turnId, 'kept', [writer.id], 'Draft');
  assert.deepEqual(retry, first);
  assert.equal(groups.read(group.id).events.filter(row => row.kind === 'batch').length, 1);
  assert.equal(h.adapter.sessions.length, 1);
  handover(false);
  groups.recover();
  await tick();
  assert.equal(h.adapter.sessions.length, 2);
});

test('Group calls and background tasks use the same four slots', () => {
  const { h, group, writer, tester, draft, journal, service } = fixture();
  const groups = service();
  const second = groups.create({ ...draft, title: 'Second group' });
  const third = groups.create({ ...draft, title: 'Third group' });
  const task = (botId: string, operationId: string) => journal.reserve({
    botId, sourceThreadId: botId, sourceConversationId: botId, title: 'Notes', brief: 'Check the copy', operationId,
  }, h.runner.isoNow());
  const a = task(writer.id, 'first');
  task(tester.id, 'second');
  for (const row of [group, second, third]) groups.post(row.id, 'start', 'Review the language.');
  groups.recover();
  assert.equal(groups.activeCount(), 2);
  assert.equal(groups.read(third.id).round?.slots[0]?.status, 'waiting');
  assert.equal(task(writer.id, 'first').id, a.id, 'a retry uses its already reserved slot');
  assert.throws(() => task(writer.id, 'third'), /workspace or Bot/);
  journal.finish(a.id, a.revision, h.runner.isoNow(), 'stopped', 'Stopped by the user', undefined, false);
  groups.recover();
  assert.equal(groups.activeCount(), 3);
  assert.equal(journal.activeCount(), 1);
});

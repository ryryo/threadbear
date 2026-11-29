import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BotRepository } from '../../../src/bots/repository.ts';
import { TaskJournal, type SavedTask } from '../../../src/bots/task-journal.ts';
import { botTaskMethods } from '../../../src/bots/task-rpc.ts';
import { BotTaskThreads } from '../../../src/bots/task-threads.ts';
import { ErrorCode, RpcError } from '../../../src/protocol.ts';
import type { Runner, ThreadState } from '../../../src/runner.ts';

function fixture(t: TestContext, groupMember = true) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'task-group-gate2-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bots = join(home, 'bots');
  const root = join(home, 'group');
  const other = join(home, 'other');
  const child = join(root, 'child');
  for (const path of [bots, root, other, child]) mkdirSync(path);
  const group = { groupId: 'group', roundId: 'round', callId: 'call' };
  const sourceId = randomUUID();
  const reply = { live: true, active: true as boolean | undefined };
  const controls = {
    owns: true, folderBusy: false, diskBusy: false, resultBusy: false, beforeOpen: () => {},
    folder: { cwd: root, identity: 'original' } as { cwd: string; identity: string } | { defaultCwd: string } | undefined,
  };
  const journal = () => new TaskJournal(bots, (path, body, mode) => {
    if (controls.diskBusy) throw new RpcError(ErrorCode.busy, 'The workspace is handing over.');
    writeFileSync(path, body, { mode });
  }, () => {});
  const source = { rec: { id: sourceId, cwd: groupMember ? root : other, accountId: 'account',
    botLink: { botId: 'bot', conversationId: 'conversation', ...(groupMember && { groupId: group.groupId }) } }, rt: {} };
  const threads = new Map<string, ThreadState>([[sourceId, source as ThreadState]]);
  const opened: string[] = [];
  const trusted: (string | undefined)[] = [];
  const sent: string[] = [];
  const kicked: string[] = [];
  const results: SavedTask[] = [];
  const runner = {
    threads, store: { load: () => undefined, log: () => ({ lastSeq: 0, read: () => [] }) },
    privateBotOf: () => undefined, isoNow: () => '2026-11-28T00:00:00Z', accessOf: () => 'full', checkBotFolder: () => {},
    makeThread(params: { cwd: string }, identity: { id: string; botLink: unknown; trustedTaskCwd?: string }) {
      controls.beforeOpen();
      const cwd = identity.trustedTaskCwd ?? params.cwd.trim();
      opened.push(cwd);
      trusted.push(identity.trustedTaskCwd);
      threads.set(identity.id, { rec: { id: identity.id, cwd, botLink: identity.botLink, queue: [{}] },
        rt: { tasks: [], approvals: new Map() } } as unknown as ThreadState);
    },
    send(id: string) { sent.push(id); return { turnId: 'turn' }; },
    kickQueue(st: ThreadState) { kicked.push(st.rec.id); },
    notice: () => {}, keeping: () => undefined, resumeSavedBotTaskReplies: () => {},
  } as unknown as Runner;
  const service = () => new BotTaskThreads({
    runner, journal: journal(), repo: { get: () => ({}), matchesConversation: () => true } as unknown as BotRepository,
    owns: () => controls.owns, parent: () => undefined,
    groupOrigin: () => reply.live ? group : undefined, groupActive: () => reply.active,
    groupFolder: (_rec, ref) => {
      assert.deepEqual(ref, group);
      if (controls.folderBusy) throw new RpcError(ErrorCode.busy, 'The workspace is handing over.');
      return controls.folder;
    },
    groupReply(task) {
      if (controls.resultBusy) throw new RpcError(ErrorCode.busy, 'The Group result could not be saved yet.');
      results.push(task);
      return true;
    },
  });
  const draft = { operationId: 'gate2', title: 'Task', brief: 'Work' };
  return { root, other, child, sourceId, reply, controls, journal, opened, trusted, sent, kicked, results, service, draft };
}

const approved = async () => 'full' as const;
const input = (task: SavedTask) => ({ id: task.id, role: 'work' as const });

function replace(path: string) {
  renameSync(path, `${path}-retired`);
  mkdirSync(path);
}

test('owner RPC preserves the explicit Group Task path through native realpath', async t => {
  const f = fixture(t);
  const deep = join(f.root, 'deep');
  const nested = join(deep, 'nested');
  const leaf = process.platform === 'win32' ? 'work' : 'work ';
  const cwd = join(deep, leaf);
  for (const path of [deep, nested, cwd]) mkdirSync(path);
  const alias = join(f.root, 'entry');
  symlinkSync(nested, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const folder = process.platform === 'win32' ? cwd : `${alias}${sep}..${sep}${leaf}`;
  const methods = botTaskMethods(f.service);
  const { task } = await methods['bots.tasks.start']({ threadId: f.sourceId, ...f.draft, folder }) as { task: SavedTask };
  assert.deepEqual(f.opened, [cwd]);
  assert.equal(f.journal().groupFolder(task.id)?.requestedFolder, folder);
});

test('a cleared Group uses the current default only when no folder is specified', async t => {
  const f = fixture(t);
  f.controls.folder = { defaultCwd: f.other };
  const service = f.service();
  const chosen: string[] = [];
  const authorize = async (_id: string, cwd: string) => { chosen.push(cwd); return 'full' as const; };
  await service.start(f.sourceId, f.draft, authorize);
  const explicit = await service.start(f.sourceId, { ...f.draft, operationId: 'explicit', folder: f.child }, authorize);
  assert.deepEqual(chosen, [f.other, f.child]);
  assert.deepEqual(f.opened, chosen);
  assert.equal(f.journal().groupFolder(explicit.id)?.requestedFolder, f.child);
});

test('ordinary Tasks keep their existing folder and thread classification', async t => {
  const f = fixture(t, false);
  const folder = join(f.other, 'ordinary');
  mkdirSync(folder);
  const task = await f.service().start(f.sourceId, { ...f.draft, folder }, approved);
  assert.equal(task.group, undefined);
  assert.equal(task.folder, folder);
  assert.deepEqual(f.opened, [folder]);
  assert.deepEqual(f.trusted, [undefined]);
});

test('a Group member without native origin proof cannot start even if its conversation matches', async t => {
  const f = fixture(t);
  f.reply.live = false;
  await assert.rejects(f.service().start(f.sourceId, f.draft, async () => assert.fail('approval requested without Group proof')),
    (error: unknown) => error instanceof RpcError && error.code === ErrorCode.notAllowed && /Group/.test(error.message));
  assert.equal(f.journal().activeCount(), 0);
});

test('losing the native Group origin during approval prevents reservation', async t => {
  const f = fixture(t);
  await assert.rejects(f.service().start(f.sourceId, f.draft, async () => {
    f.reply.live = false;
    return 'full';
  }), /Group/);
  assert.equal(f.journal().activeCount(), 0);
  assert.deepEqual(f.sent, []);
});

test('approved queued Group work recovers even after the parent has finished replying', async t => {
  const f = fixture(t);
  const task = await f.service().start(f.sourceId, { ...f.draft, folder: f.child }, approved);
  f.reply.live = false;
  const restored = f.service();
  restored.recover(f.sourceId);
  assert.equal(restored.queue(task.threadId, input(task)), 'allow');
  assert.deepEqual(f.kicked, [task.threadId]);
  assert.deepEqual(f.sent, [task.threadId]);
});

test('queued work drops only after an unsafe folder failure is durably saved', async t => {
  const f = fixture(t);
  const start = { ...f.draft, folder: f.child };
  const task = await f.service().start(f.sourceId, start, approved);
  f.reply.live = false;
  replace(f.child);
  const restored = f.service();
  f.controls.owns = false;
  assert.equal(restored.queue(task.threadId, input(task)), 'wait');
  f.controls.owns = true;
  f.reply.active = undefined;
  assert.equal(restored.queue(task.threadId, input(task)), 'wait');
  f.reply.active = true;
  f.controls.folderBusy = true;
  assert.equal(restored.queue(task.threadId, input(task)), 'wait');
  f.controls.folderBusy = false;
  f.controls.diskBusy = true;
  assert.equal(restored.queue(task.threadId, input(task)), 'wait');
  assert.equal(f.journal().get(task.id).state.status, 'queued');
  assert.deepEqual(f.results, []);
  f.controls.diskBusy = false;
  f.controls.resultBusy = true;
  assert.equal(restored.queue(task.threadId, input(task)), 'drop');
  let saved = f.journal().get(task.id);
  assert.equal(saved.state.status, 'failed');
  assert.ok('outcome' in saved.state && !saved.state.reply?.sent);
  f.controls.resultBusy = false;
  restored.recover(f.sourceId);
  saved = f.journal().get(task.id);
  assert.ok('outcome' in saved.state && saved.state.reply?.sent);
  assert.equal(f.results.length, 1);
  const replay = await restored.start(f.sourceId, start, async () => assert.fail('approved Task was approved again'));
  assert.equal(replay.id, task.id);
  assert.equal(replay.state.status, 'failed');
  assert.deepEqual(f.sent, [task.threadId]);
});

test('recovery releases a reserved Group Task even if its execution Thread was never made', async t => {
  const f = fixture(t);
  const draft = { ...f.draft, folder: f.child };
  f.controls.beforeOpen = () => { throw new Error('Thread creation could not be saved.'); };
  await assert.rejects(f.service().start(f.sourceId, draft, approved), /Thread creation/);
  const [task] = f.journal().pending();
  assert.equal(task?.state.status, 'reserved');
  f.reply.live = false;
  replace(f.child);
  f.service().recover(f.sourceId);
  const saved = f.journal().get(task.id);
  assert.equal(saved.state.status, 'failed');
  assert.ok('outcome' in saved.state);
  assert.match(saved.state.outcome.summary, /folder/i);
  assert.equal(saved.state.reply?.sent, true);
  assert.equal(f.journal().activeCount(), 0);
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.sent, []);
});

test('a Group Task reserved without making a Thread reaches a durable outcome after restart', async t => {
  const f = fixture(t);
  const draft = { ...f.draft, folder: f.child };
  f.controls.beforeOpen = () => { throw new Error('Thread creation could not be saved.'); };
  await assert.rejects(f.service().start(f.sourceId, draft, approved), /Thread creation/);
  const [task] = f.journal().pending();
  assert.equal(task?.state.status, 'reserved');
  f.reply.live = false;
  const restored = f.service();
  restored.recover(f.sourceId);
  const saved = f.journal().get(task.id);
  assert.equal(saved.state.status, 'failed');
  assert.ok('outcome' in saved.state && saved.state.reply?.sent);
  assert.match(saved.state.outcome.summary, /before.*started/i);
  assert.equal(f.journal().activeCount(), 0);
  restored.recover(f.sourceId);
  assert.equal(f.results.length, 1);
  const receipt = await restored.start(f.sourceId, draft, async () => assert.fail('approved reservation was approved again'));
  assert.equal(receipt.id, task.id);
  assert.equal(receipt.state.status, 'failed');
  assert.deepEqual(f.sent, []);
});

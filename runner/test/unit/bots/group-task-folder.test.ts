import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BotTaskThreads } from '../../../src/bots/task-threads.ts';
import { TaskJournal, type SavedTask } from '../../../src/bots/task-journal.ts';
import { workspaceProjectFiles } from '../../../src/bots/workspace-projects.ts';
import type { Runner, ThreadState } from '../../../src/runner.ts';
import type { BotRepository } from '../../../src/bots/repository.ts';

function fixture(t: TestContext) {
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'group-task-folder-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bots = join(home, 'bots');
  const root = join(home, 'group');
  const old = join(home, 'group-old');
  const child = join(root, process.platform === 'win32' ? 'sub exact' : 'sub ');
  for (const path of [bots, root, old, child, join(root, 'sub')]) mkdirSync(path);
  const alias = join(home, 'alias');
  const target = (path: string) => symlinkSync(path, alias, process.platform === 'win32' ? 'junction' : 'dir');
  target(child);
  let folder: { cwd: string; identity: string } | undefined = { cwd: root, identity: 'original' };
  const group = { groupId: 'group', roundId: 'round', callId: 'call' };
  const journal = () => new TaskJournal(bots, (path, body, mode) => writeFileSync(path, body, { mode }), () => {});
  const source = { rec: { id: 'source', cwd: old, accountId: 'account', botLink: { botId: 'bot', conversationId: 'convo', groupId: 'group' } }, rt: {} };
  const threads = new Map<string, ThreadState>([['source', source as ThreadState]]);
  const opened: string[] = [];
  const sent: string[] = [];
  let onMake: () => void = () => {};
  const runner = {
    threads, store: { load: () => undefined, log: () => ({ lastSeq: 0, read: () => [] }) },
    privateBotOf: () => undefined, isoNow: () => '2026-11-28T00:00:00Z', accessOf: () => 'full', checkBotFolder: () => {},
    makeThread(params: { cwd: string }, identity: { id: string; botLink: unknown; trustedTaskCwd?: string }) {
      const cwd = identity.trustedTaskCwd ?? params.cwd.trim();
      opened.push(cwd);
      threads.set(identity.id, { rec: { id: identity.id, cwd, botLink: identity.botLink, queue: [] }, rt: {} } as unknown as ThreadState);
      onMake();
    },
    send(id: string) { sent.push(id); return { turnId: 'turn' }; },
  } as unknown as Runner;
  const service = () => new BotTaskThreads({
    runner, journal: journal(), repo: { get: () => ({}) } as unknown as BotRepository,
    owns: () => true, parent: () => undefined, groupOrigin: () => group, groupActive: () => true,
    groupFolder: (_rec, ref) => {
      assert.deepEqual(ref, group);
      return folder;
    },
  });
  const draft = { operationId: 'op', title: 'Task', brief: 'Work' };
  return { bots, root, old, child, alias, target, journal, threads, opened, sent, service, draft,
    setFolder: (next: typeof folder) => { folder = next; },
    onMake: (hook: () => void) => { onMake = hook; },
  };
}

const approved = async () => 'full' as const;
const work = (task: SavedTask) => ({ id: task.id, role: 'work' as const });

test('the Group root and exact canonical subdirectory override a stale member cwd', async t => {
  const f = fixture(t);
  const service = f.service();
  const approvedCwds: string[] = [];
  const authorize = async (_id: string, cwd: string) => { approvedCwds.push(cwd); return 'full' as const; };
  const task = await service.start('source', f.draft, authorize);
  const nested = await service.start('source', { ...f.draft, operationId: 'nested', folder: f.alias }, authorize);
  assert.deepEqual(approvedCwds, [f.root, f.child]);
  assert.deepEqual(f.opened, [f.root, f.child]);
  assert.deepEqual(f.sent, [task.threadId, nested.threadId]);
  assert.equal(nested.folder, undefined);
  assert.equal(nested.requestedFolder, undefined);
  assert.ok(f.journal().groupFolder(nested.id));
  const files = workspaceProjectFiles(f.bots, 'detach');
  assert.deepEqual(files.map(file => file.path), ['bots/tasks.json']);
  assert.ok(!files[0]!.data.includes(f.alias));
  assert.ok(!files[0]!.data.includes(f.child));
  const reopened = f.service();
  assert.equal(reopened.queue(nested.threadId, work(nested)), 'allow');
  f.threads.get(nested.threadId)!.rec.cwd = join(f.root, 'sub');
  assert.notEqual(reopened.queue(nested.threadId, work(nested)), 'allow');
});

test('a sibling, symlink to an outside folder and an ordinary file cannot request approval', async t => {
  const f = fixture(t);
  unlinkSync(f.alias);
  f.target(f.old);
  const file = join(f.root, 'file');
  writeFileSync(file, '');
  const service = f.service();
  for (const folder of [f.old, f.alias, file]) {
    await assert.rejects(service.start('source', { ...f.draft, folder }, async () => assert.fail('requested approval')), /Group.*folder|Group.*directory/i);
  }
  assert.deepEqual(f.opened, []);
  assert.equal(f.journal().activeCount(), 0);
});

test('authorization cannot authorize a rebound root, a retargeted alias or a replaced directory', async t => {
  for (const changed of ['root', 'alias', 'directory'] as const) {
    await t.test(changed, async t => {
      const f = fixture(t);
      await assert.rejects(f.service().start('source', { ...f.draft, folder: f.alias }, async () => {
        if (changed === 'root') f.setFolder({ cwd: f.root, identity: 'reselected' });
        if (changed === 'alias') {
          unlinkSync(f.alias);
          f.target(join(f.root, 'sub'));
        }
        if (changed === 'directory') {
          renameSync(f.child, join(f.root, 'retired'));
          mkdirSync(f.child);
        }
        return 'full';
      }), /folder/i);
      assert.equal(f.journal().activeCount(), 0);
      assert.deepEqual(f.opened, []);
    });
  }
});

test('a saved reservation cannot be reopened or sent in a replacement directory', async t => {
  const f = fixture(t);
  f.onMake(() => {
    renameSync(f.child, join(f.root, 'retired'));
    mkdirSync(f.child);
  });
  const draft = { ...f.draft, folder: f.alias };
  await assert.rejects(f.service().start('source', draft, approved), /folder/i);
  const task = f.journal().pending()[0]!;
  assert.equal(task.state.status, 'failed');
  assert.equal(f.journal().activeCount(), 0);
  assert.deepEqual(f.sent, []);
  const reopened = f.service();
  assert.equal(reopened.queue(task.threadId, work(task)), 'drop');
  assert.deepEqual(await reopened.start('source', draft, approved), task);
  assert.deepEqual(f.opened, [f.child]);
  assert.deepEqual(f.sent, []);
});

test('a legacy Group task never restarts after a local Group folder is bound', async t => {
  const f = fixture(t);
  f.setFolder(undefined);
  const service = f.service();
  const task = await service.start('source', f.draft, approved);
  assert.equal(task.folder, f.old);
  assert.equal(service.queue(task.threadId, work(task)), 'allow');
  f.setFolder({ cwd: f.root, identity: 'binding' });
  const reopened = f.service();
  await assert.rejects(async () => reopened.send(task.id, 'More work', 'note'), /folder/i);
  assert.equal(reopened.queue(task.threadId, work(task)), 'drop');
  assert.deepEqual(f.sent, [task.threadId]);
});

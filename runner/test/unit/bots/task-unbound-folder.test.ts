import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join, sep } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BOT_GROUP_OPTIONAL_ADMIN_FORMAT, BOT_GROUP_FOLDER_FORMAT, checkBotDataFormat } from '../../../src/bots/format.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { BotWorkspaceTransfer } from '../../../src/bots/workspace-transfer.ts';
import { ErrorCode, RpcError } from '../../../src/protocol.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

async function fixture(t: TestContext, format = BOT_GROUP_FOLDER_FORMAT) {
  const home = realpathSync.native(tmpDir());
  const work = realpathSync.native(tmpDir());
  t.after(() => rmSync(work, { recursive: true, force: true }));
  process.connected ??= false;
  t.mock.property(process, 'connected', true);
  process.send ??= () => false;
  t.mock.property(process, 'send', () => false);
  t.mock.property(process, 'env', {
    ...process.env, THREADBEAR_SUPERVISED: '1', THREADBEAR_BOT_FORMAT_GUARD: '1',
    THREADBEAR_BOT_FORMAT_HOME: home, THREADBEAR_BOT_FORMAT_GUARD_VERSION: String(format),
  });
  const controls = { owns: true, canWrite: true };
  const owner = 'local-owner';
  const reopen = () => new BotRuntime({ home, owner: () => owner, runner: () => h.runner,
    enabled: () => true, guarded: () => true, owns: () => controls.owns, canChangePrivacy: () => controls.canWrite });
  let runtime = reopen();
  const h = makeHarness(home, {}, {
    botContext: rec => runtime.context(rec),
    botGroupQueue: (id, ref) => runtime.groupQueue(id, ref),
    botGroupWorkFolder: rec => runtime.groupWorkFolder(rec),
    botTaskQueue: (id, ref) => runtime.taskQueue(id, ref),
  });
  t.after(() => h.runner.shutdown());
  const { bot } = runtime.methods['bots.create']({ name: 'Writer' }) as { bot: { id: string } };
  const groups = runtime.groups();
  const group = groups.create({ title: 'Desk', teamId: groups.store.workspaceIdentity().workspaceId, adminId: bot.id, memberIds: [bot.id] });
  const book = () => runtime.groups().store.get(group.id);
  groups.post(group.id, 'first', 'Plan the work.');
  await tick();
  const parent = h.adapter.last;
  parent.init();
  const source = h.runner.threads.get(parent.opts.threadId)!.rec;
  assert.ok(groups.taskOrigin(source));
  assert.equal(groups.threads.taskWorkFolder(source), undefined);
  const leaf = process.platform === 'win32' ? '資料' : '資料 ';
  const actual = join(work, 'actual');
  const nested = join(actual, 'nested');
  const cwd = join(actual, leaf);
  const wrong = join(work, leaf);
  for (const path of [actual, nested, cwd, wrong]) mkdirSync(path);
  const alias = join(work, 'link');
  symlinkSync(nested, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const folder = process.platform === 'win32' ? cwd : `${alias}${sep}..${sep}${leaf}`;
  const draft = { operationId: randomUUID(), title: 'Task', brief: 'Use the chosen folder.', folder };
  const sidecar = join(home, 'bot-group-task-folders.json');
  const marker = join(home, 'bots-format.json');
  const journal = join(home, 'bots', 'tasks.json');
  const groupFile = join(home, 'bots', 'groups', `${group.id}.jsonl`);
  const taskSessions = () => h.adapter.sessions.filter(session => session !== parent);
  return { home, owner, h, work, groups, source, controls, book, cwd, wrong, draft, sidecar, marker, journal, groupFile, taskSessions,
    tasks: () => runtime.tasks(), restart: () => { runtime = reopen(); } };
}

const allow = async () => 'full' as const;

test('the first explicit unbound Group Task runs once at the native lexical cwd and keeps it local', async t => {
  const f = await fixture(t);
  const before = readFileSync(f.groupFile);
  assert.ok(Number(readFileSync(f.marker, 'utf8')) < BOT_GROUP_FOLDER_FORMAT);
  const task = await f.tasks().start(f.source.id, f.draft, async (_id, cwd) => {
    assert.equal(cwd, f.cwd);
    return 'ask';
  });
  await tick();
  const sessions = f.taskSessions();
  assert.deepEqual(sessions.map(session => [session.opts.cwd, session.sent.length]), [[f.cwd, 1]]);
  assert.equal(sessions.filter(session => session.opts.cwd === f.wrong).length, 0);
  assert.equal(sessions[0]?.sent[0]?.text, f.draft.brief);
  assert.equal(typeof sessions[0]?.opts.assertWorkingDirectory, 'function');
  const record = f.h.store.load(task.threadId);
  assert.equal(record?.localGroupFolder, true);
  assert.equal(record?.cwd, f.cwd);
  assert.equal(task.ceiling, 'ask');
  assert.equal(record.permissionMode, 'ask');
  assert.equal(Number(readFileSync(f.marker, 'utf8')), BOT_GROUP_FOLDER_FORMAT);
  assert.throws(() => checkBotDataFormat(f.home, BOT_GROUP_OPTIONAL_ADMIN_FORMAT), /does not support/);
  if (process.platform !== 'win32') assert.equal(statSync(f.sidecar).mode & 0o777, 0o600);
  assert.ok(readFileSync(f.sidecar, 'utf8').includes(f.draft.folder));
  const receipt = readFileSync(f.sidecar);
  assert.ok(!readFileSync(f.journal, 'utf8').includes(f.work));
  assert.deepEqual(readFileSync(f.groupFile), before);
  f.restart();
  const replay = await f.tasks().start(f.source.id, f.draft, async () => assert.fail('duplicate approval'));
  assert.equal(replay.id, task.id);
  assert.deepEqual(readFileSync(f.sidecar), receipt);
  assert.equal(f.taskSessions().flatMap(session => session.sent).length, 1);
  const transfer = new BotWorkspaceTransfer(f.home, f.owner, () => {});
  assert.throws(() => transfer.prepare({ moveId: 'fixture', target: 'elsewhere', identity: f.groups.store.workspaceIdentity(), idle: () => true }), /local Group task folder/i);
  assert.equal(transfer.progress(), undefined);
});

test('an older supervisor cannot write an explicit unbound receipt; omitting the folder stays legacy', async t => {
  const f = await fixture(t, BOT_GROUP_OPTIONAL_ADMIN_FORMAT);
  await assert.rejects(f.tasks().start(f.source.id, f.draft, allow), /updated Bot supervisor/);
  assert.equal(existsSync(f.journal), false);
  assert.equal(existsSync(f.sidecar), false);
  assert.equal(f.taskSessions().length, 0);
  const task = await f.tasks().start(f.source.id, { ...f.draft, folder: undefined }, allow);
  await tick();
  assert.equal(task.folder, f.source.cwd);
  assert.equal(existsSync(f.sidecar), false);
  assert.equal(f.h.store.load(task.threadId)?.localGroupFolder, undefined);
  assert.deepEqual(f.taskSessions().map(session => [session.opts.cwd, session.sent.length]), [[f.source.cwd, 1]]);
});

test('unbound approval rejects relative paths, directory replacements and owner epoch changes before writing', async t => {
  const f = await fixture(t);
  await assert.rejects(f.tasks().start(f.source.id, { ...f.draft, folder: 'relative' }, async () => assert.fail('relative folder reached approval')),
    (error: unknown) => error instanceof RpcError && error.code === ErrorCode.badParams);
  await assert.rejects(f.tasks().start(f.source.id, f.draft, async () => {
    renameSync(f.cwd, `${f.cwd}-original`);
    mkdirSync(f.cwd);
    return 'full';
  }), /folder changed during approval/i);
  const before = f.groups.store.workspaceIdentity();
  let epoch = before.epoch;
  t.mock.method(f.groups.store, 'workspaceIdentity', () => ({ ...before, epoch }));
  await assert.rejects(f.tasks().start(f.source.id, f.draft, async () => {
    epoch++;
    return 'full';
  }), /folder changed during approval/i);
  assert.equal(existsSync(f.journal), false);
  assert.equal(existsSync(f.sidecar), false);
  assert.equal(f.taskSessions().length, 0);
});

test('recovery fails a queued unbound Task after directory replacement without rewriting its receipt', async t => {
  const f = await fixture(t);
  const held = t.mock.method(f.h.runner, 'kickQueue', () => false);
  const task = await f.tasks().start(f.source.id, f.draft, allow);
  await tick();
  assert.equal(f.taskSessions().length, 0);
  assert.equal(f.tasks().get(task.id).state.status, 'queued');
  const receipt = readFileSync(f.sidecar);
  renameSync(f.cwd, `${f.cwd}-original`);
  mkdirSync(f.cwd);
  f.restart();
  held.mock.restore();
  const ref = { id: task.id, role: 'work' as const };
  const reopened = f.tasks();
  f.controls.owns = false;
  assert.equal(reopened.queue(task.threadId, ref), 'wait');
  assert.equal(f.h.store.load(task.threadId)?.queue.length, 1);
  f.controls.owns = true;
  reopened.recover(f.source.id);
  await tick();
  assert.equal(f.tasks().queue(task.threadId, ref), 'drop');
  assert.equal(f.tasks().get(task.id).state.status, 'failed');
  assert.deepEqual(readFileSync(f.sidecar), receipt);
  assert.equal(f.taskSessions().length, 0);
  f.tasks().recover(f.source.id);
  assert.equal(f.book().events.filter(row => row.kind === 'task-result' && row.taskId === task.id).length, 1);
});

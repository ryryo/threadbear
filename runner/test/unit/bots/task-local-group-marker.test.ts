import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import supported from '../../../src/bots/format-compatible.json' with { type: 'json' };
import { checkBotDataFormat } from '../../../src/bots/format.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import type { SavedTask } from '../../../src/bots/task-journal.ts';
import { GROUP_TASK_FOLDER_APPROVAL } from '../../../src/runner/approvals.ts';
import { buildThreadbearTools } from '../../../src/threadbear-mcp.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

const original = { operationId: 'same-cwd', title: 'only-local-title-canary', brief: 'only-local-brief-canary' };
const format = 26;

async function fixture(t: TestContext, { group = true, mode = 'ask', supervisor = format }: {
  group?: boolean; mode?: 'ask' | 'full'; supervisor?: number;
} = {}) {
  // Until the parent integrates the release metadata, model a release that understands this marker.
  if (!supported.includes(format)) {
    supported.push(format);
    t.after(() => { supported.pop(); });
  }
  const home = realpathSync.native(tmpDir());
  const work = realpathSync.native(tmpDir());
  process.connected ??= false;
  t.mock.property(process, 'connected', true);
  process.send ??= () => false;
  t.mock.property(process, 'send', () => false);
  t.mock.property(process, 'env', { ...process.env, THREADBEAR_SUPERVISED: '1', THREADBEAR_BOT_FORMAT_GUARD: '1',
    THREADBEAR_BOT_FORMAT_HOME: home, THREADBEAR_BOT_FORMAT_GUARD_VERSION: String(supervisor) });
  const reopen = () => new BotRuntime({ home, owner: () => 'local-owner', runner: () => h.runner,
    enabled: () => true, guarded: () => true, owns: () => true, canChangePrivacy: () => true });
  let runtime = reopen();
  const h = makeHarness(home, { defaults: { cwd: work, permissionMode: mode } }, {
    botContext: rec => runtime.context(rec), botGroupQueue: (id, ref) => runtime.groupQueue(id, ref),
    botGroupWorkFolder: rec => runtime.groupWorkFolder(rec), botTaskQueue: (id, ref) => runtime.taskQueue(id, ref),
  });
  t.after(() => h.runner.shutdown());
  const { bot } = runtime.methods['bots.create']({ name: 'Writer' }) as { bot: { id: string } };
  const groups = runtime.groups();
  if (group) {
    const desk = groups.create({ title: 'Desk', teamId: groups.store.workspaceIdentity().workspaceId, adminId: bot.id, memberIds: [bot.id] });
    groups.post(desk.id, 'first', 'Plan the work.');
    await tick();
  }
  const source = group ? h.adapter.last.opts.threadId : (runtime.methods['bots.conversations.create']({
    botId: bot.id, operationId: 'ordinary',
  }) as { thread: { id: string } }).thread.id;
  if (group) h.adapter.last.init();
  const st = h.runner.threads.get(source)!;
  assert.equal(st.rec.cwd, work);
  if (mode === 'full') st.rec.permissionMode = mode;
  assert.equal(h.runner.accessOf(source), mode);
  if (group) {
    assert.ok(groups.taskOrigin(st.rec));
    assert.equal(groups.threads.taskWorkFolder(st.rec), undefined);
  }
  let asks = 0;
  const invoke = (draft = original) => {
    const tool = buildThreadbearTools(h.runner, source, Date.now, undefined, undefined, undefined, {
      botTasks: {
        start: runtime.tasks().start.bind(runtime.tasks()),
        ...(group && {
          groupWorkFolder: () => undefined,
          approveWorkFolder: (input) => {
            asks++;
            assert.equal(input.cwd, work);
            assert.equal(input.groupFolder.cwd, work);
            assert.equal(input.groupFolder.confined, false);
            return h.runner.requestGroupTaskFolderApproval(source, { ...input, parentCwd: work,
              turnId: st.rt.turn!.turnId, canPresent: () => true, current: () => true });
          },
        }),
      },
    }).find(tool => tool.name === 'task_start')!;
    return tool.handler(draft as never, {});
  };
  const respond = async (decision: 'allow' | 'deny') => {
    await tick();
    const view = { threadId: source, approvalId: st.rec.pendingApprovals.at(-1)!, turnId: st.rt.turn!.turnId };
    assert.ok(view.approvalId);
    const access = { connection: Symbol('local-desktop'), selectionId: 'view', current: () => true };
    const { receipt, details } = h.runner.readGroupTaskFolderApproval(view, access);
    assert.equal(details.title, original.title);
    assert.equal(details.brief, original.brief);
    h.runner.respondGroupTaskFolderApproval({ ...view, receipt, decision }, access);
  };
  const journal = join(home, 'bots', 'tasks.json');
  const sidecar = join(home, 'bot-group-task-folders.json');
  const marker = join(home, 'bots-format.json');
  const rows = () => JSON.parse(readFileSync(journal, 'utf8')) as SavedTask[];
  return { h, home, work, source, journal, sidecar, marker, invoke, respond, rows, asks: () => asks,
    tasks: () => runtime.tasks(), reopen: () => { runtime = reopen(); } };
}

test('unbound same-cwd Ask stores the native approval marker before opening or sending a Task', async t => {
  const f = await fixture(t);
  const makeThread = f.h.runner.makeThread.bind(f.h.runner);
  t.mock.method(f.h.runner, 'makeThread', (...args: Parameters<typeof makeThread>) => {
    assert.equal(Number(readFileSync(f.marker, 'utf8')), format);
    assert.equal(f.rows()[0]?.localGroupTask, true);
    return makeThread(...args);
  });
  const result = f.invoke({ ...original });
  assert.equal(existsSync(f.journal), false);
  await f.respond('allow');
  assert.equal((await result).isError, undefined);
  await tick();
  const [task] = f.rows();
  assert.equal(task.localGroupTask, true);
  assert.equal(task.localGroupFolder, undefined);
  assert.equal(existsSync(f.sidecar), false);
  const rec = f.h.store.load(task.threadId)!;
  assert.equal(rec.localGroupTask, true);
  assert.equal(rec.localGroupFolder, undefined);
  assert.equal(rec.title, original.title);
  assert.equal(rec.cwd, f.work);
  assert.equal(f.h.adapter.last.sent[0]?.text, original.brief);
  assert.throws(() => checkBotDataFormat(f.home, 25), /does not support/);
  f.reopen();
  assert.match(JSON.stringify(await f.invoke()), new RegExp(task.threadId));
  assert.equal(f.asks(), 1);
  assert.equal(f.rows().length, 1);
  assert.equal(f.h.adapter.sessions.flatMap(s => s.sent).filter(sent => sent.text === original.brief).length, 1);
});

test('native denial or a format-25 supervisor cannot write Task data', async t => {
  for (const decision of ['deny', 'allow'] as const) {
    await t.test(decision, async t => {
      const f = await fixture(t, { supervisor: decision === 'deny' ? format : 25 });
      const before = readFileSync(f.marker);
      const result = f.invoke();
      await f.respond(decision);
      const returned = await result;
      assert.equal(returned.isError, true);
      assert.match(JSON.stringify(returned), decision === 'deny' ? /not approved/ : /updated Bot supervisor/);
      assert.deepEqual(readFileSync(f.marker), before);
      assert.equal(existsSync(f.journal), false);
      assert.equal(existsSync(f.sidecar), false);
      assert.equal(f.h.adapter.sessions.length, 1);
      assert.equal([...f.h.runner.threads.values()].some(({ rec }) => rec.botLink?.taskId), false);
    });
  }
});

test('same-cwd Full Group and an ordinary Task ignore a supplied localGroupTask property', async t => {
  for (const group of [true, false]) {
    await t.test(group ? 'Full Group' : 'ordinary Bot in Ask', async t => {
      const f = await fixture(t, { group, mode: group ? 'full' : 'ask', supervisor: 25 });
      const input = { ...original, localGroupTask: true };
      assert.notEqual((await f.invoke(input)).isError, true);
      const [task] = f.rows();
      assert.equal(task.localGroupTask, undefined);
      assert.equal(f.h.store.load(task.threadId)?.localGroupTask, undefined);
      assert.equal(f.asks(), 0);
      assert.ok(!f.h.events(f.source).some(event => event.name === GROUP_TASK_FOLDER_APPROVAL));
    });
  }
});

test('a fresh native allow upgrades a reserved operation before reusing its existing Thread and input', async t => {
  const f = await fixture(t);
  const legacy = await f.tasks().start(f.source, original, async () => 'ask');
  assert.equal(legacy.localGroupTask, undefined);
  writeFileSync(f.journal, JSON.stringify([{ ...legacy, revision: 1, state: { status: 'reserved' } }]));
  f.reopen();
  const result = f.invoke();
  await f.respond('allow');
  assert.notEqual((await result).isError, true);
  const [task] = f.rows();
  assert.equal(task.id, legacy.id);
  assert.equal(task.localGroupTask, true);
  assert.equal(task.state.status, 'queued');
  assert.equal(f.h.store.load(legacy.threadId)?.localGroupTask, true);
  assert.equal(f.h.adapter.sessions.flatMap(s => s.sent).filter(sent => sent.text === original.brief).length, 1);
});

test('a failed Thread creation keeps its tagged reservation; recovery and owner retry preserve the marker', async t => {
  const f = await fixture(t);
  const fail = t.mock.method(f.h.store, 'create', () => { throw new Error('simulated create failure'); });
  const result = f.invoke();
  await f.respond('allow');
  assert.equal((await result).isError, true);
  const [reserved] = f.rows();
  assert.equal(reserved.localGroupTask, true);
  assert.equal(reserved.state.status, 'reserved');
  assert.equal(f.h.store.load(reserved.threadId), undefined);
  fail.mock.restore();
  f.reopen();
  f.tasks().recover(f.source);
  const failed = f.tasks().get(reserved.id);
  assert.equal(failed.state.status, 'failed');
  assert.equal(failed.localGroupTask, true);
  assert.equal((await f.invoke()).isError, true);
  assert.equal(f.asks(), 1);
  const retried = await f.tasks().retry(failed.id, failed.revision, 'new owner brief', randomUUID());
  assert.equal(retried.localGroupTask, true);
  assert.equal(retried.localGroupFolder, undefined);
  assert.equal(f.h.store.load(retried.threadId)?.localGroupTask, true);
  assert.equal(existsSync(f.sidecar), false);
});

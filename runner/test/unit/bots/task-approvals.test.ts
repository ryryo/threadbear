import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ToolApprovalRequest } from '../../../src/adapters/types.ts';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { bindTaskApprovals } from '../../../src/bots/profile-panel/task-approvals.ts';
import { bindTaskView } from '../../../src/bots/profile-panel/task-view.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { TaskJournal, type SavedTask } from '../../../src/bots/task-journal.ts';
import { BotTaskThreads } from '../../../src/bots/task-threads.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { ErrorCode, RpcError } from '../../../src/protocol.ts';
import type { ThreadState } from '../../../src/runner.ts';
import { makeHarness } from '../../helpers/fakes.ts';

const denied = (error: unknown) => error instanceof RpcError && error.code === ErrorCode.notAllowed;
const current = () => true;
const command = `${'printf "ordinary line\\n"\n'.repeat(100)}printf 'EXACT TAIL'`;

function fixture(t: TestContext) {
  const { runner, home } = makeHarness();
  t.after(() => runner.shutdown());
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const bot = repo.create({ name: 'Editor' });
  const groups = new BotGroups({ runner, owns: current, store: new GroupStore(root, repo, () => {}) });
  const journal = new TaskJournal(root, atomicWriteFileSync, () => {});
  const tasks = new BotTaskThreads({ runner, repo, journal, owns: current,
    parent: () => undefined, groupActive: task => groups.taskActive(task) });
  const conversations = new BotConversations(runner, repo, root);
  let peer: string | undefined;
  const viewFor = (target: Parameters<typeof bindTaskView>[0]['target']) =>
    bindTaskView({ target, runner, repo, tasks, groups: () => groups, peerOwns: id => id === peer });
  const execution = (source: { id: string; threadId: string }, group?: SavedTask['group']) => {
    const task = journal.reserve({ botId: bot.id, sourceThreadId: source.threadId, sourceConversationId: source.id, group,
      title: 'Check the wording', brief: 'Check the wording', operationId: randomUUID() }, runner.isoNow());
    const { st } = runner.makeThread({ text: '', title: task.title, worktree: false }, {
      id: task.threadId, sessionId: task.nativeSessionId, botLink: { botId: bot.id, conversationId: task.id, taskId: task.id },
    });
    return { task, st };
  };
  const dm = () => {
    const source = conversations.create(bot.id, randomUUID());
    return { source, view: viewFor({ kind: 'conversation', botId: bot.id, conversationId: source.id, threadId: source.threadId }), ...execution(source) };
  };
  const ask = (st: ThreadState, patch: Partial<ToolApprovalRequest> = {}) => {
    const input = { command };
    const abort = new AbortController();
    const answer = runner.requestApproval(st, st.rt.generation, {
      name: 'Bash', title: 'Check the wording', toolUseId: randomUUID(),
      input, wholeInput: input, reason: 'Check it in the execution folder.', canAlwaysAllow: true, signal: abort.signal, ...patch,
    });
    const id = [...st.rt.approvals.keys()].at(-1)!;
    const event = log(st.rec.id).read(1, log(st.rec.id).lastSeq).find(e => e.type === 'approval.requested' && e.approvalId === id);
    assert.ok(event?.type === 'approval.requested');
    return { event, answer, abort };
  };
  const log = (id: string) => runner.store.log(id);
  const settlements = (id: string) => log(id).read(1, log(id).lastSeq).filter(e => e.type === 'approval.resolved');
  return { runner, bot, repo, viewFor, dm, ask, groups, execution, journal, log, settlements,
    peerOwns: (id?: string) => { peer = id; } };
}

test('a verified DM Task projects its full persisted card and settles only its own execution once', async t => {
  const h = fixture(t);
  const a = h.dm();
  const b = h.dm();
  const { event, answer } = h.ask(a.st);
  const hidden = h.ask(b.st, { input: { command: 'private canary' }, wholeInput: { command: 'private canary' } });
  const { read, respond } = bindTaskApprovals({ view: a.view, runner: h.runner });
  const [card] = read(current);
  assert.deepEqual(read(current), [{ taskId: a.task.id, taskTitle: a.task.title, sourceThreadId: a.source.threadId,
    sourceConversationId: a.source.id, threadId: a.st.rec.id, cwd: a.st.rec.cwd, event: { ...event, options: ['allow', 'deny'] } }]);
  assert.equal(card.event.input.command, command);
  assert.doesNotMatch(JSON.stringify(a.view.view()), /EXACT TAIL|approvalId|private canary/);
  assert.doesNotMatch(JSON.stringify(await a.view.read({ taskId: a.task.id }, 'reader', current)), /EXACT TAIL|approvalId|private canary/);
  const request = { taskId: card.taskId, threadId: card.threadId, approvalId: card.event.approvalId, decision: 'allow' as const };
  assert.throws(() => respond({ ...request, threadId: a.source.threadId }, current), denied);
  assert.throws(() => respond({ ...request, approvalId: hidden.event.approvalId }, current), denied);
  assert.throws(() => respond({ ...request, taskId: b.task.id, threadId: b.task.threadId, approvalId: hidden.event.approvalId }, current), denied);
  assert.throws(() => respond({ ...request, decision: 'allowAlways' as 'allow' }, current), denied);
  assert.throws(() => respond(request, () => false), denied);
  assert.throws(() => read(() => false), denied);
  assert.deepEqual(h.settlements(a.task.threadId), []);
  assert.deepEqual(respond(request, current), {});
  assert.equal((await answer).decision, 'allow');
  assert.deepEqual(read(current), []);
  assert.throws(() => respond(request, current), denied);
  assert.deepEqual(h.settlements(a.task.threadId).map(e => e.decision), ['allow']);
  assert.deepEqual(h.settlements(b.task.threadId), []);
  assert.deepEqual(h.settlements(a.source.threadId), []);
  assert.ok(!h.log(a.source.threadId).read(1, h.log(a.source.threadId).lastSeq).some(e => e.type === 'approval.requested'));
});

test('a special Task prompt only offers native navigation while its own selection and prompt remain current', async t => {
  const h = fixture(t);
  const a = h.dm();
  const b = h.dm();
  const question = h.runner.requestQuestion(a.st, a.st.rt.generation, {
    toolUseId: 'question', questions: [{ question: 'SENSITIVE QUESTION', options: [], multiSelect: false }],
    signal: new AbortController().signal,
  });
  const secret = h.runner.requestSecret(b.st.rec.id, { label: 'OTHER TASK SECRET', reason: 'fixture' });
  const navigation = bindTaskApprovals({ view: a.view, runner: h.runner });
  assert.deepEqual(navigation.inspect(current), { cards: [], prompts: [
    { taskId: a.task.id, taskTitle: a.task.title, kind: 'question' },
  ] });
  assert.doesNotMatch(JSON.stringify(a.view.view()), /SENSITIVE QUESTION|OTHER TASK SECRET|approvalId/);
  assert.deepEqual(navigation.open(a.task.id, current), { threadId: a.task.threadId });
  assert.throws(() => navigation.open(b.task.id, current), denied);
  assert.throws(() => navigation.open(a.task.id, () => false), denied);
  h.peerOwns(a.task.threadId);
  assert.throws(() => navigation.open(a.task.id, current), denied);
  h.peerOwns();
  h.runner.expireApprovals(a.st, 'Fixture complete.');
  assert.deepEqual(navigation.inspect(current), { cards: [], prompts: [] });
  assert.throws(() => navigation.open(a.task.id, current), denied);
  h.runner.expireApprovals(b.st, 'Fixture complete.');
  await Promise.all([question, secret]);
});

test('a previously read approval is not authority after the Task, pending or visible log changes', async t => {
  const h = fixture(t);
  const a = h.dm();
  const { event, answer, abort } = h.ask(a.st);
  const { read, respond } = bindTaskApprovals({ view: a.view, runner: h.runner });
  const request = { taskId: a.task.id, threadId: a.task.threadId, approvalId: event.approvalId, decision: 'deny' as const };
  const source = h.runner.mustGet(a.source.threadId).rec;
  const refuse = () => {
    assert.deepEqual(read(current), []);
    assert.throws(() => respond(request, current), denied);
    assert.deepEqual(h.settlements(a.task.threadId), []);
  };
  assert.equal(read(current).length, 1);
  h.peerOwns(a.task.threadId);
  refuse();
  h.peerOwns();
  source.botLink!.conversationId = randomUUID();
  assert.throws(() => read(current), denied);
  assert.throws(() => respond(request, current), denied);
  source.botLink!.conversationId = a.source.id;
  a.st.rec.botLink!.groupId = randomUUID();
  refuse();
  delete a.st.rec.botLink!.groupId;
  a.st.rec.withheldSeqs = [event.seq];
  refuse();
  delete a.st.rec.withheldSeqs;
  a.st.rec.rewinds = [{ from: event.seq, to: event.seq }];
  refuse();
  delete a.st.rec.rewinds;
  const log = h.log(a.task.threadId);
  const original = log.read.bind(log);
  const changed = t.mock.method(log, 'read', (from: number, to: number) => from === event.seq && to === event.seq ?
    [{ ...event, input: { command: 'replaced on disk' } }] : original(from, to));
  refuse();
  changed.mock.restore();
  const missing = t.mock.method(log, 'read', (from: number, to: number) => from === event.seq && to === event.seq ? [] : original(from, to));
  refuse();
  missing.mock.restore();
  h.journal.finish(a.task.id, a.task.revision, h.runner.isoNow(), 'stopped', 'Stopped.', undefined, false);
  refuse();
  abort.abort();
  assert.equal((await answer).decision, 'expired');
  assert.throws(() => respond(request, current), denied);
  assert.deepEqual(h.settlements(a.task.threadId).map(e => e.decision), ['expired']);
});

test('only whole supported single-tool cards are actionable, including a complete edit', async t => {
  const h = fixture(t);
  const { st, task, view } = h.dm();
  const { read, respond } = bindTaskApprovals({ view, runner: h.runner });
  const deniedCard = (approvalId: string) => assert.throws(() => respond({ taskId: task.id, threadId: task.threadId, approvalId, decision: 'deny' }, current), denied);
  const unsupported = [
    h.ask(st, { name: 'ExitPlanMode', input: { plan: 'A plan' }, wholeInput: { plan: 'A plan' } }),
    h.ask(st, { name: 'apply_patch', input: { paths: ['/sample.txt'] }, wholeInput: { paths: ['/sample.txt'] } }),
    h.ask(st, { name: 'Edit', input: { file_path: '/sample.txt' }, wholeInput: { file_path: '/sample.txt' } }),
    h.ask(st, { name: 'UnknownTool' }),
    h.ask(st, { wholeInput: { command: `${command} and further text` } }),
    h.ask(st, { wholeInput: undefined }),
    h.ask(st, { queued: [{ itemId: 'other', name: 'Bash', title: 'Other', input: { command: 'printf other' } }] }),
  ];
  const before = new Set(st.rt.approvals.keys());
  const question = h.runner.requestQuestion(st, st.rt.generation, { toolUseId: 'question', questions: [], signal: new AbortController().signal });
  const secret = h.runner.requestSecret(st.rec.id, { label: 'A secret', reason: 'fixture' });
  for (const id of st.rt.approvals.keys()) if (!before.has(id)) deniedCard(id);
  for (const { event } of unsupported) deniedCard(event.approvalId);
  assert.deepEqual(read(current), []);
  const pending = h.ask(st);
  assert.equal(read(current).length, 1);
  h.runner.onOutput(st, { kind: 'approvalQueue', toolUseId: pending.event.itemId!, calls: [{ itemId: 'late', name: 'Bash', title: 'Late', input: { command } }] });
  assert.deepEqual(read(current), []);
  deniedCard(pending.event.approvalId);
  assert.deepEqual(h.settlements(st.rec.id), []);
  const input = { file_path: '/sample.txt', old_string: 'Before.', new_string: 'New text\n'.repeat(100) + 'END OF EDIT\n', replace_all: false };
  const edit = h.ask(st, { name: 'Edit', input, wholeInput: input });
  assert.deepEqual(read(current).map(c => c.event.input), [input]);
  respond({ taskId: task.id, threadId: st.rec.id, approvalId: edit.event.approvalId, decision: 'deny' }, current);
  assert.equal((await edit.answer).decision, 'deny');
  h.runner.expireApprovals(st, 'Fixture complete.');
  await Promise.all(unsupported.map(a => a.answer));
  await pending.answer;
  await question;
  await secret;
});

test('Group approval needs its exact saved member Thread and a current round call', t => {
  const h = fixture(t);
  const group = h.groups.create({ title: 'Drafts', adminId: h.bot.id, teamId: h.repo.workspaceId(), memberIds: [h.bot.id] });
  const source = { id: randomUUID(), threadId: randomUUID(), sessionId: randomUUID() };
  h.runner.makeThread({ text: '', title: group.title, worktree: false }, { id: source.threadId, sessionId: source.sessionId,
    botLink: { botId: h.bot.id, conversationId: source.id, groupId: group.id } });
  const ref = { groupId: group.id, roundId: randomUUID(), callId: randomUUID() };
  h.groups.store.change(group.id, book => {
    book.threads[h.bot.id] = source;
    book.round = { id: ref.roundId, roomId: group.id, sourceSeq: 0, status: 'running', batches: 1, slots: [
      { id: h.bot.id, callId: ref.callId, name: h.bot.name, status: 'speaking', threadId: source.threadId },
    ] };
  });
  const { st, task } = h.execution(source, ref);
  const view = h.viewFor({ kind: 'group', groupId: group.id });
  const { read, respond, open } = bindTaskApprovals({ view, runner: h.runner });
  const { event } = h.ask(st);
  void h.runner.requestSecret(st.rec.id, { label: 'Group fixture secret', reason: 'fixture' });
  const request = { taskId: task.id, threadId: st.rec.id, approvalId: event.approvalId, decision: 'allow' as const };
  assert.equal(read(current).length, 1);
  assert.deepEqual(open(task.id, current), { threadId: st.rec.id });
  h.groups.store.change(group.id, book => { book.threads[h.bot.id] = { ...source, id: randomUUID() }; });
  assert.deepEqual(read(current), []);
  assert.throws(() => respond(request, current), denied);
  assert.throws(() => open(task.id, current), denied);
  h.groups.store.change(group.id, book => { book.threads[h.bot.id] = source; book.round!.status = 'stopped'; });
  assert.match(JSON.stringify(view.view()), /Check the wording/, 'old round is still visible in Reader view');
  assert.deepEqual(read(current), []);
  assert.throws(() => respond(request, current), denied);
  assert.throws(() => open(task.id, current), denied);
  assert.deepEqual(h.settlements(st.rec.id), []);
});

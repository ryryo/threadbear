import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ErrorCode, type EventBody } from '../../protocol.ts';
import { ThreadStore, type ThreadRecord } from '../../store.ts';
import { TaskJournal } from '../task-journal.ts';
import { readTaskReaderPage, type TaskReaderPage, type VerifiedTaskReader } from './task-reader.ts';

const at = '2026-11-26T00:00:00.000Z';
const refused = { code: ErrorCode.notAllowed, message: 'The task reader is unavailable.' };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'task-reader-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const store = new ThreadStore(home);
  const journal = new TaskJournal(home, (file, body) => writeFileSync(file, body), () => {});
  function add(conversation: string) {
    const task = journal.reserve({ operationId: 'start', title: `Title ${conversation}`, brief: `Preview ${conversation}`,
      botId: 'same-bot', sourceThreadId: `foreground-${conversation}`, sourceConversationId: conversation }, at);
    const thread: ThreadRecord = { id: task.threadId, title: task.title, cwd: home, accountId: 'internal-account', provider: 'claude',
      permissionMode: 'ask', status: 'idle', createdAt: at, updatedAt: at, lastActivityAt: at, preview: '', lastSeq: 0,
      lastSeenSeq: 0, lastTurnCompletedSeq: 0, queue: [], pendingApprovals: [],
      botLink: { botId: task.botId, conversationId: task.id, taskId: task.id } };
    store.create(thread);
    function append<T extends EventBody>(event: T, turnId = 'internal-turn-id') {
      const log = store.log(thread.id);
      const seq = log.lastSeq + 1;
      log.append({ ...event, seq, ts: at, threadId: thread.id, turnId });
      return seq;
    }
    function input(text: string, operation?: string) {
      return { type: 'user.message', text, images: [], origin: 'runner', botInput: {
        id: operation ? `bot-task-note:${task.id}:${operation}` : `bot-task-input:${task.id}`,
        conversationId: task.id, task: { id: task.id, role: 'work' },
        source: operation ? { kind: 'owner' } : { kind: 'thread', threadId: task.sourceThreadId },
      } } satisfies EventBody;
    }
    const verified = { selectionKey: `owner/epoch/panel-generation-1/${conversation}`, task, thread } satisfies VerifiedTaskReader;
    return { verified, task, thread, append, input };
  }
  return { store, add, journal };
}

async function allPages(first: TaskReaderPage, earlier: (cursor: string) => Promise<TaskReaderPage>) {
  const pages = [first];
  while (pages.at(-1)?.cursor) {
    assert.ok(pages.length < 10, 'cursor must advance toward the oldest event');
    pages.push(await earlier(pages.at(-1)!.cursor!));
  }
  return pages;
}

test('pages a cold ThreadStore oldest-first, without losing exact brief, follow-up or Markdown', async t => {
  const { add, store } = fixture(t);
  const a = add('conversation-a');
  const brief = '  正確な指示\n\n' + 'brief 🌻 '.repeat(75) + '\n';
  const note = '   追加の指示\n\n  次も調べる  ';
  const markdown = '# 結果\n\n' + '```text\nuntruncated 🌻\n```\n\n'.repeat(4_000);
  const briefSeq = a.append({ ...a.input(brief), nativeSessionId: 'INTERNAL_NATIVE' });
  const noteSeq = a.append(a.input(note, 'owner-note'));
  for (let i = 0; i < 150; i++) a.append({ type: 'system.note', text: 'INTERNAL_RESTART' });
  const replySeq = a.append({ type: 'assistant.text', itemId: 'INTERNAL_ANSWER_ID', text: markdown, final: true, path: '/INTERNAL_PATH' });
  a.append({ type: 'assistant.text', itemId: 'summary', text: 'INTERNAL_SUMMARY', summary: true });
  a.append({ type: 'assistant.text', itemId: 'narration', text: 'INTERNAL_NARRATION', narration: true });
  a.append({ type: 'tool.result', itemId: 'end-turn', ok: true, text: 'INTERNAL_RESULT', truncated: false, images: [] });
  a.append({ type: 'assistant.text', itemId: 'end-turn.reply', text: markdown + '\n\nINTERNAL_NARRATION', final: true });
  const withheld = a.append({ type: 'assistant.text', itemId: 'cut', text: 'INTERNAL_WITHHELD' });
  store.save({ ...a.thread, withheldSeqs: [withheld] });

  const coldStore = new ThreadStore(store.home);
  const verify = () => ({ ...a.verified, thread: coldStore.load(a.thread.id)! });
  const read = (cursor?: string) => readTaskReaderPage(coldStore, verify, { taskId: a.task.id, cursor });
  const first = await read();
  assert.ok(first.cursor);
  const pages = await allPages(first, read);
  const unchanged = await readTaskReaderPage(coldStore, verify, { taskId: a.task.id,
    known: { throughSeq: first.throughSeq, visibilityEpoch: first.visibilityEpoch } });
  assert.deepEqual(unchanged, { ...first, items: [], unchanged: true });
  assert.ok(pages.length >= 3);
  assert.ok(pages.every(page => page.throughSeq === withheld));
  const items = pages.toReversed().flatMap(p => p.items);
  assert.equal(items.filter(item => item.kind === 'bot').length, 1, 'do not replay the answer after a reopened card');
  assert.deepEqual(items, [
    { kind: 'task-brief', seq: briefSeq, text: brief }, { kind: 'user', seq: noteSeq, text: note },
    { kind: 'bot', seq: replySeq, text: markdown },
  ]);

  const log = coldStore.log(a.thread.id);
  log.append({ type: 'assistant.text', seq: withheld + 1, ts: at, threadId: a.thread.id, itemId: 'new', text: 'New reply' });
  assert.deepEqual(await read(first.cursor), pages[1]);
  const refreshed = await read();
  assert.equal(refreshed.throughSeq, withheld + 1);
  assert.equal(refreshed.visibilityEpoch, first.visibilityEpoch);
  assert.ok(refreshed.items.some(item => item.kind === 'bot' && item.text === 'New reply'));
  assert.deepEqual(await read(first.cursor), pages[1], 'refresh must not invalidate previous snapshot pagination');
  coldStore.save({ ...verify().thread, withheldSeqs: [replySeq, withheld] });
  assert.notEqual((await read()).visibilityEpoch, first.visibilityEpoch);
});

test('same Bot in another DM cannot be read or used as the execution thread', async t => {
  const { add, store } = fixture(t);
  const a = add('conversation-a');
  const b = add('CANARY_CONVERSATION');
  const canaryBrief = b.append(b.input('CANARY_BRIEF'));
  const canaryNote = b.append(b.input('CANARY_FOLLOWUP', 'canary'));
  const canaryReply = b.append({ type: 'assistant.text', itemId: 'canary', text: 'CANARY_REPLY' });
  const log = t.mock.method(store, 'log');
  const verify = () => a.verified;
  const own = await readTaskReaderPage(store, verify, { taskId: a.task.id });
  assert.doesNotMatch(JSON.stringify(own), /CANARY|Preview|internal-account/);
  log.mock.resetCalls();
  for (const taskId of [b.task.id, 'not-a-task']) {
    await assert.rejects(readTaskReaderPage(store, verify, { taskId }), refused);
  }
  await assert.rejects(readTaskReaderPage(store, () => ({ ...a.verified, thread: b.thread }), { taskId: a.task.id }), refused);
  assert.equal(log.mock.callCount(), 0, 'refusals must not touch either log');
  assert.deepEqual((await readTaskReaderPage(store, () => b.verified, { taskId: b.task.id })).items, [
    { kind: 'task-brief', seq: canaryBrief, text: 'CANARY_BRIEF' }, { kind: 'user', seq: canaryNote, text: 'CANARY_FOLLOWUP' },
    { kind: 'bot', seq: canaryReply, text: 'CANARY_REPLY' },
  ]);
});

test('cursors refuse a different task, display, mode, changed visibility, or corrupt token alike', async t => {
  const { add, store } = fixture(t);
  const a = add('a');
  const b = add('b');
  for (let i = 0; i < 100; i++) a.append({ type: 'system.note', text: 'skip' });
  const read = (scope: VerifiedTaskReader, cursor?: string, showSteps?: boolean) =>
    readTaskReaderPage(store, () => scope, { taskId: scope.task.id, cursor, showSteps });
  const { cursor } = await read(a.verified);
  assert.ok(cursor);
  const log = t.mock.method(store, 'log');
  await assert.rejects(read(b.verified, cursor), refused);
  await assert.rejects(read({ ...a.verified, selectionKey: 'new generation after a → b → a' }, cursor), refused);
  await assert.rejects(read({ ...a.verified, thread: { ...a.thread, withheldSeqs: [1] } }, cursor), refused);
  await assert.rejects(read(a.verified, cursor, true), refused);
  await assert.rejects(read(a.verified, `x${cursor.slice(1)}`), refused);
  await assert.rejects(read(a.verified, ''), refused);
  assert.equal(log.mock.callCount(), 0);
  const eventLog = store.log(a.thread.id);
  writeFileSync(eventLog.file, '');
  store.forget(a.thread.id);
  await assert.rejects(read(a.verified, cursor), refused);
});

test('opt-in tool steps pair across a page boundary and only expose fixed labels and boolean status', async t => {
  const { add, store } = fixture(t);
  const a = add('a');
  a.append(a.input('brief'));
  const call = (name: string, itemId: string) => a.append({ type: 'tool.call', kind: 'command', name, itemId,
    title: '/INTERNAL_COMMAND_TITLE', input: { command: 'INTERNAL_ARGUMENT' } });
  const result = (itemId: string, ok: boolean) => a.append({ type: 'tool.result', itemId, ok, text: 'INTERNAL_RAW_RESULT',
    truncated: false, images: [], blobPath: '/INTERNAL_BLOB' });
  const bash = call('Bash', 'INTERNAL_CALL_A');
  const readFile = call('Read', 'INTERNAL_CALL_B');
  const pending = call('Write', 'INTERNAL_PENDING');
  result('INTERNAL_CALL_B', true);
  for (let i = 0; i < 130; i++) a.append({ type: 'system.note', text: 'INTERNAL_RESTART' });
  result('INTERNAL_CALL_A', false);
  for (const [i, name] of ['AskUserQuestion', 'mcp__threadbear__ask_secret', 'mcp__plugin__request_user_input', '/INTERNAL_NAME'].entries()) {
    call(name, `hidden-${i}`);
    result(`hidden-${i}`, true);
  }
  a.append({ type: 'secret.requested', approvalId: 'INTERNAL_SECRET_ID', label: 'INTERNAL_SECRET', reason: 'internal' });
  a.append({ type: 'question.requested', approvalId: 'INTERNAL_QUESTION_ID', questions: [] });
  a.append({ ...a.input('INTERNAL_ANSWER_TO_CARD', 'answer'), answers: [{ action: 'ask', answer: 'INTERNAL_ANSWER_TO_CARD' }] });
  a.append({ ...a.input('INTERNAL_OTHER_OPERATION'), botInput: { ...a.input('').botInput, id: 'bot-result:elsewhere' } });
  a.append({ ...a.input('INTERNAL_OTHER_TASK', 'a'), botInput: { ...a.input('').botInput, task: { id: 'foreign', role: 'work' } } });
  a.append({ ...a.input('INTERNAL_OTHER_CONVERSATION', 'a'), botInput: { ...a.input('').botInput, conversationId: 'foreign' } });
  a.append({ ...a.input('INTERNAL_RETURN_TO_PARENT', 'a'), botInput: { ...a.input('').botInput, task: { id: a.task.id, role: 'result' } } });
  a.append({ type: 'error', message: 'INTERNAL_ERROR' });
  const read = (showSteps?: boolean, cursor?: string) => readTaskReaderPage(store, () => a.verified, { taskId: a.task.id, showSteps, cursor });
  const hide = await allPages(await read(), cursor => read(undefined, cursor));
  assert.deepEqual(hide.flatMap(page => page.items), [{ kind: 'task-brief', seq: 1, text: 'brief' }]);
  const show = await allPages(await read(true), cursor => read(true, cursor));
  assert.deepEqual(show.toReversed().flatMap(page => page.items), [
    { kind: 'task-brief', seq: 1, text: 'brief' },
    { kind: 'steps', seq: bash, tools: [{ label: 'Run a command', ok: false }] },
    { kind: 'steps', seq: readFile, tools: [{ label: 'Read a file', ok: true }] },
    { kind: 'steps', seq: pending, tools: [{ label: 'Write a file' }] },
  ]);
  result('INTERNAL_PENDING', true);
  assert.deepEqual(await read(true, show.at(-2)!.cursor!), show.at(-1));
  const refreshed = await allPages(await read(true), cursor => read(true, cursor));
  assert.deepEqual(refreshed.at(-1)?.items.at(-1), { kind: 'steps', seq: pending, tools: [{ label: 'Write a file', ok: true }] });
});

test('background tool results survive a turn change without attaching reused item IDs to earlier calls', async t => {
  const { add, store } = fixture(t);
  const a = add('a');
  const spawn = (itemId: string, turn: string) => a.append({ type: 'tool.call', name: 'spawn_agent', itemId, kind: 'task', title: 'internal', input: {} }, turn);
  const end = (itemId: string, turn: string) => a.append({ type: 'tool.result', itemId, ok: false, text: 'private', truncated: false, images: [] }, turn);
  const delayed = spawn('delayed', 'first');
  const replaced = spawn('reused', 'first');
  a.append({ type: 'turn.completed', turnId: 'first', durationMs: 20, outcome: 'completed' }, 'first');
  a.append({ type: 'turn.started', turnId: 'second' }, 'second');
  const newer = spawn('reused', 'second');
  end('delayed', 'second');
  end('reused', 'second');
  const page = await readTaskReaderPage(store, () => a.verified, { taskId: a.task.id, showSteps: true });
  assert.deepEqual(page.items, [
    { kind: 'steps', seq: delayed, tools: [{ label: 'Run an agent', ok: false }] },
    { kind: 'steps', seq: replaced, tools: [{ label: 'Run an agent' }] },
    { kind: 'steps', seq: newer, tools: [{ label: 'Run an agent', ok: false }] },
  ]);
});

test('step look-ahead bounds the work for an old page, without guessing a distant result', async t => {
  const { add, store } = fixture(t);
  const a = add('a');
  const call = a.append({ type: 'tool.call', kind: 'command', name: 'Bash', itemId: 'call', title: 'private', input: {} });
  for (let i = 0; i < 700; i++) a.append({ type: 'system.note', text: 'skip' });
  a.append({ type: 'tool.result', itemId: 'call', ok: false, text: 'private', truncated: false, images: [] });
  const read = (cursor?: string) => readTaskReaderPage(store, () => a.verified, { taskId: a.task.id, showSteps: true, cursor });
  let page = await read();
  for (let i = 0; i < 9; i++) {
    assert.ok(page.cursor);
    page = await read(page.cursor);
  }
  assert.ok(page.cursor);
  const logRead = t.mock.method(store.log(a.thread.id), 'read');
  const oldest = await read(page.cursor);
  assert.ok(logRead.mock.callCount() <= 9, 'one page plus at most eight look-ahead windows');
  assert.ok(logRead.mock.calls.every(({ arguments: [from, to] }) => to - from + 1 <= 64));
  assert.partialDeepStrictEqual(oldest, { throughSeq: 702, cursor: null, items: [{ kind: 'steps', seq: call, tools: [{ label: 'Run a command' }] }] });
});

test('rechecks owner selection and exact execution thread after reading; never fabricates missing log text', async t => {
  const { add, store, journal } = fixture(t);
  const a = add('a');
  const b = add('b');
  const task = journal.finish(b.task.id, b.task.revision, at, 'completed', 'INTERNAL_UNPROVEN_SUMMARY',
    { text: 'INTERNAL_UNPROVEN_PREVIEW', source: { threadId: b.thread.id, seq: 1 }, length: 2_000, hash: 'missing' }, false);
  const empty = await readTaskReaderPage(store, () => ({ ...b.verified, task }), { taskId: b.task.id });
  assert.partialDeepStrictEqual(empty, { items: [], cursor: null, throughSeq: 0 });
  a.append(a.input('brief'));
  const log = store.log(a.thread.id);
  const read = log.read.bind(log);
  let after: VerifiedTaskReader | undefined = a.verified;
  let readDone = false;
  t.mock.method(log, 'read', (from: number, to: number) => {
    const events = read(from, to);
    readDone = true;
    return events;
  });
  for (after of [undefined, { ...a.verified, selectionKey: 'new' }, { ...a.verified, thread: b.thread }]) {
    readDone = false;
    await assert.rejects(readTaskReaderPage(store, async () => readDone ? after : a.verified, { taskId: a.task.id }), refused);
    assert.ok(readDone, 'revocation happens after actual disk read');
  }
  const again = await readTaskReaderPage(store, () => a.verified, { taskId: a.task.id });
  assert.deepEqual(again.items, [{ kind: 'task-brief', seq: 1, text: 'brief' }]);
});

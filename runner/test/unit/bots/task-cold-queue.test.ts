import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { TaskJournal } from '../../../src/bots/task-journal.ts';
import { BotTaskThreads } from '../../../src/bots/task-threads.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

test('cold restart keeps only unstarted Task inputs and wakes a queued result after the journal opens', async t => {
  const home = tmpDir();
  const root = join(home, 'bots');
  let tasks!: BotTaskThreads;
  const before = makeHarness(home, {}, {
    botContext: () => '',
    botTaskQueue: (id, input) => tasks?.queue(id, input) ?? 'wait',
  });
  const open = (runner: typeof before.runner) => {
    const repo = new BotRepository(root, 'runner');
    const journal = new TaskJournal(root, atomicWriteFileSync, () => {});
    tasks = new BotTaskThreads({ repo, runner, journal, owns: () => true, parent: () => undefined });
    return { repo, journal };
  };
  const { repo, journal } = open(before.runner);
  const bot = repo.create({ name: 'Writer' });
  const chats = new BotConversations(before.runner, repo, root);
  const source = chats.create(bot.id, 'origin', 'ask');
  const { id: taskId, threadId } = await tasks.start(source.threadId, { title: 'Begin', brief: 'Inspect the draft', operationId: 'begin' }, async () => 'ask');
  const thread = before.runner.mustGet(threadId);
  // Hold the next input in the native queue. The first input has a flushed
  // log event, so restoring a stale queue copy must not send it again.
  await tick();
  const first = journal.get(taskId).state;
  assert.equal(first.status, 'queued');
  if (!('turnId' in first)) assert.fail('missing initial turn');
  const follow = tasks.send(taskId, '追加の指示', 'follow-up');
  const admitted = before.store.load(threadId)?.queue.find(row => row.turnId === follow.turnId);
  assert.ok(admitted);
  thread.rec.queue.unshift({ ...admitted, turnId: first.turnId, text: 'Inspect the draft',
    botInput: { ...admitted.botInput!, id: first.turnId } });

  const finished = journal.reserve({ operationId: 'result-work', botId: bot.id, sourceConversationId: source.id,
    sourceThreadId: source.threadId, title: 'Done', brief: 'Report', ceiling: 'ask' }, before.runner.isoNow());
  const terminal = journal.finish(finished.id, finished.revision, before.runner.isoNow(), 'completed', 'Full report', undefined, true);
  const foreground = before.runner.mustGet(source.threadId);
  foreground.rt.holds = new Set(['save']);
  tasks.recover(finished.threadId);
  const resultId = `bot-task-reply:${finished.id}`;
  before.runner.send(source.threadId, 'Full report', [], { ceiling: 'ask', origin: 'runner', queue: true, messageId: resultId,
    botTask: { id: finished.id, role: 'result' }, botSource: { kind: 'thread', threadId: finished.threadId } });
  journal.returned(finished.id, terminal.revision, before.runner.isoNow(), resultId);
  await before.runner.shutdown();
  const next = before.restart();
  t.after(() => next.runner.shutdown());
  open(next.runner);
  assert.deepEqual(next.runner.mustGet(threadId).rec.queue.map(row => row.turnId), [follow.turnId]);
  assert.equal(next.runner.mustGet(source.threadId).rec.queue[0]?.turnId, resultId);
  tasks.recover();
  await tick();

  assert.deepEqual(next.runner.events(threadId).events.filter(event => event.type === 'user.message').map(event => event.turnId), [first.turnId, follow.turnId]);
  assert.equal(next.runner.events(source.threadId).events.filter(event => event.type === 'user.message' && event.turnId === resultId).length, 1);
  tasks.recover();
  await tick();
  assert.equal(next.runner.events(source.threadId).events.filter(event => event.type === 'user.message' && event.turnId === resultId).length, 1);
});

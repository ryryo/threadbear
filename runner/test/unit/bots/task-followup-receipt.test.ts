import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRepository } from '../../../src/bots/repository.ts';
import { TaskJournal } from '../../../src/bots/task-journal.ts';
import { BotTaskThreads } from '../../../src/bots/task-threads.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

test('a saved Task follow-up has the same receipt after completion and Runner restart', async t => {
  const home = tmpDir();
  const root = join(home, 'bots');
  let owns = true;
  let tasks!: BotTaskThreads;
  const harness = makeHarness(home, {}, {
    botContext: () => '',
    botTaskQueue: (threadId, task) => tasks.queue(threadId, task),
  });
  const open = (runner: typeof harness.runner) => {
    const repo = new BotRepository(root, 'owner');
    const journal = new TaskJournal(root, atomicWriteFileSync, () => {});
    tasks = new BotTaskThreads({ repo, runner, journal, owns: () => owns, parent: () => undefined });
    return { repo, journal };
  };
  const { repo, journal } = open(harness.runner);
  const bot = repo.create({ name: 'Writer' });
  const task = journal.reserve({ operationId: 'task-fx', botId: bot.id, sourceThreadId: 'source-thread',
    sourceConversationId: 'source-conversation', title: 'Review', brief: 'Read the article' }, harness.runner.isoNow());
  const st = harness.runner.makeThread({ text: '', title: task.title, worktree: false, permissionMode: 'ask' }, {
    id: task.threadId, sessionId: task.nativeSessionId, botLink: { botId: bot.id, conversationId: task.id, taskId: task.id },
  }).st;
  const words = '見出しも確認して';
  const sent = tasks.send(task.id, words, 'same-request');
  assert.deepEqual(tasks.send(task.id, words, 'same-request'), sent);
  await tick();
  const log = harness.store.log(task.threadId);
  assert.equal(log.read(1, log.lastSeq).filter(event => event.type === 'user.message' && event.text === words).length, 1);
  const unavailableLog = t.mock.method(log, 'read', () => []);
  assert.throws(() => tasks.send(task.id, words, 'same-request'), /cannot confirm/i);
  unavailableLog.mock.restore();
  journal.finish(task.id, task.revision, harness.runner.isoNow(), 'completed', 'Reviewed', undefined, false);
  assert.deepEqual(tasks.send(task.id, words, 'same-request'), sent);
  assert.throws(() => tasks.send(task.id, 'Changed words', 'same-request'), /different task message/i);
  assert.throws(() => tasks.send(task.id, words, 'new-request'), /has ended/i);

  await harness.runner.shutdown();
  const restarted = harness.restart();
  open(restarted.runner);
  assert.deepEqual(tasks.send(task.id, words, 'same-request'), sent);
  owns = false;
  assert.throws(() => tasks.send(task.id, words, 'same-request'), /handing over/i);
  owns = true;
  restarted.runner.mustGet(st.rec.id).rec.botLink!.botId = 'another-bot';
  assert.throws(() => tasks.send(task.id, words, 'same-request'), /does not match/i);
  assert.equal(restarted.adapter.sessions.length, 0);
});

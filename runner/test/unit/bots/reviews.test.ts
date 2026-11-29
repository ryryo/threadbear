import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotReviews } from '../../../src/bots/reviews.ts';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

test('opted-in review reads a linked Thread, pins its login, and restores proposals after restart', async () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  let conversations: BotConversations;
  const h = makeHarness(home, {}, { botContext: rec => conversations.context(rec) });
  const repo = new BotRepository(root, 'runner-1');
  conversations = new BotConversations(h.runner, repo, root);
  const editor = repo.create({ name: '編集者' });
  const a = conversations.create(editor.id, 'first');
  h.runner.update({ threadId: a.threadId, accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const modelSaved = conversations.conversationModel(editor.id, editor.revision, a.threadId);
  const picks: string[] = [];
  const service = new BotReviews({
    root, repo, runner: h.runner, enabled: () => true, redact: String,
    askers: { claude: async req => {
      picks.push(`${req.account.id}:${req.model}`);
      assert.match(req.prompt, /日本語で見出しを短くする/);
      return { ok: true, text: '{"changes":[{"op":"add","text":"ユーザーは短い見出しを好む"}]}', outputTokens: 12 };
    } },
  });
  h.runner.send(a.threadId, '日本語で見出しを短くする', [], { botSource: { kind: 'owner' } });
  await tick();
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();

  await service.review(a.threadId);
  assert.deepEqual(picks, []);
  repo.setAutomation(editor.id, modelSaved.revision, 'reviewEnabled', true, randomUUID());
  await service.review(a.threadId);
  await service.review(a.threadId);
  assert.deepEqual(picks, ['claude-3:claude-sonnet-4-6']);
  const reopened = new BotReviews({ root, repo: new BotRepository(root, 'runner-1'), runner: h.restart().runner, enabled: () => true, redact: String, askers: {} });
  const [report] = reopened.reports(editor.id, a.threadId);
  assert.equal(report.source.threadId, a.threadId);
  assert.equal(report.usage?.outputTokens, 12);
  assert.deepEqual(report.changes, [{ op: 'add', text: 'ユーザーは短い見出しを好む', decision: 'pending' }]);
  assert.deepEqual(conversations.notes(editor.id, a.threadId), []);
  const priorCheckpoint = join(root, 'reviews', `${a.id}.json`);
  const snapshot = readFileSync(priorCheckpoint);
  const operationId = randomUUID();
  const accepted = 'ユーザーは短く具体的な見出しを好む';
  reopened.approve(editor.id, a.threadId, report.id, 0, operationId, accepted);
  assert.equal(conversations.notes(editor.id, a.threadId)[0].text, accepted);
  // A crash after the journal commit leaves the earlier review checkpoint.
  writeFileSync(priorCheckpoint, snapshot);
  assert.equal(reopened.reports(editor.id, a.threadId)[0].changes[0].decision, 'approved');
  reopened.approve(editor.id, a.threadId, report.id, 0, operationId, accepted);
  assert.throws(() => reopened.approve(editor.id, a.threadId, report.id, 0, operationId, 'different'), /already decided/);
  assert.throws(() => reopened.reject(editor.id, a.threadId, report.id, 0, randomUUID()), /already decided/);
  assert.equal(conversations.history(editor.id, a.threadId).rows.length, 1);
  const replay = randomUUID();
  await service.retry(editor.id, a.threadId, report.id, replay);
  await service.retry(editor.id, a.threadId, report.id, replay);
  await service.review(a.threadId);
  assert.deepEqual(picks, ['claude-3:claude-sonnet-4-6', 'claude-3:claude-sonnet-4-6']);
  assert.deepEqual(reopened.reports(editor.id, a.threadId)[0].retry, { previous: report.id, operationId: replay });
});

test('an opted-in Bot only reviews its regular conversations when a Group thread is idle', async () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const { runner } = makeHarness(home);
  const repo = new BotRepository(root, 'runner');
  const bot = repo.create({ name: 'Reviewer' });
  const bound = repo.setModelBinding(bot.id, bot.revision, {
    provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6',
  });
  repo.setAutomation(bot.id, bound.revision, 'reviewEnabled', true, randomUUID());
  const { st } = runner.makeThread({ text: '', title: 'Group work', worktree: false }, {
    id: randomUUID(), sessionId: randomUUID(),
    botLink: { botId: bot.id, groupId: 'desk', conversationId: 'group-conversation' },
  });
  const service = new BotReviews({
    root, repo, runner, enabled: () => true, redact: String,
    askers: { claude: async () => { throw new Error('Group work must use the Group memory decision'); } },
  });
  await assert.doesNotReject(service.review(st.rec.id));
});

test('the owner can approve the ninth proposal after the Runner restarts', async () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  let conversations: BotConversations;
  const h = makeHarness(home, {}, { botContext: rec => conversations.context(rec) });
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Reviewer' });
  const link = conversations.create(bot.id, 'chat');
  h.runner.update({ threadId: link.threadId, accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const bound = conversations.conversationModel(bot.id, bot.revision, link.threadId);
  repo.setAutomation(bot.id, bound.revision, 'reviewEnabled', true, randomUUID());
  const changes = Array.from({ length: 9 }, (_, index) => ({ op: 'add', text: `編集ルール ${index + 1}` }));
  const service = new BotReviews({ root, repo, runner: h.runner, enabled: () => true, redact: String,
    askers: { claude: async () => ({ ok: true, text: JSON.stringify({ changes }) }) } });
  h.runner.send(link.threadId, '編集ルールを見直す。', [], { botSource: { kind: 'owner' } });
  await tick();
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();
  await service.review(link.threadId);

  const reopened = new BotReviews({ root, repo: new BotRepository(root, 'runner'), runner: h.restart().runner,
    enabled: () => true, redact: String, askers: {} });
  const reports = reopened.reports(bot.id, link.threadId);
  assert.deepEqual(reports.map(report => report.changes.length), [8, 1]);
  assert.deepEqual(reports[1].changes[0], { ...changes[8], decision: 'pending' });
  const request = randomUUID();
  reopened.approve(bot.id, link.threadId, reports[1].id, 0, request);
  reopened.approve(bot.id, link.threadId, reports[1].id, 0, request);
  assert.deepEqual(conversations.notes(bot.id, link.threadId).map(note => note.text), [changes[8].text]);
  assert.equal(conversations.history(bot.id, link.threadId).rows.length, 1);
  assert.equal(reopened.reports(bot.id, link.threadId)[0].changes[0].decision, 'pending');
});

test('an eight-change answer is reread once after all its cards settle, with fresh notes and later unread input', async () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  let conversations: BotConversations;
  const h = makeHarness(home, {}, { botContext: rec => conversations.context(rec) });
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Reviewer' });
  const link = conversations.create(bot.id, 'chat');
  h.runner.update({ threadId: link.threadId, accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const bound = conversations.conversationModel(bot.id, bot.revision, link.threadId);
  repo.setAutomation(bot.id, bound.revision, 'reviewEnabled', true, randomUUID());
  const candidates = Array.from({ length: 9 }, (_, index) => ({ op: 'add', text: `編集時の規則 ${index + 1}` }));
  const prompts: string[] = [];
  const service = (runner: typeof h.runner) => new BotReviews({
    root, repo: new BotRepository(root, 'runner'), runner, enabled: () => true, redact: String,
    protectReread: () => {},
    askers: { claude: async ({ prompt }) => {
      prompts.push(prompt);
      const changes = prompts.length === 1 ? candidates : [{ op: 'add', text: '読み直して見つけた規則' }];
      return { ok: true, text: JSON.stringify({ changes }) };
    } },
  });
  const initial = service(h.runner);
  const prompt = async (body: string) => {
    h.runner.send(link.threadId, body, [], { botSource: { kind: 'owner' } });
    await tick();
    h.adapter.last.init();
    h.adapter.last.result('completed');
    await tick();
  };
  await prompt('最初の依頼。変更案を全て調べてください。');
  await initial.review(link.threadId);
  const [first, final] = initial.reports(bot.id, link.threadId);
  assert.deepEqual([first.changes.length, final.changes.length], [8, 1]);
  for (let index = 0; index < first.changes.length; index++) {
    initial.approve(bot.id, link.threadId, first.id, index, randomUUID(), index === 0 ? '承認時に具体化した規則' : undefined);
  }
  await initial.review(link.threadId);
  assert.equal(prompts.length, 1, 'the ninth decision is still pending');
  await prompt('後から追加した未読の依頼。検証を続けてください。');

  const restarted = h.restart();
  const reopened = service(restarted.runner);
  const reject = randomUUID();
  reopened.reject(bot.id, link.threadId, final.id, 0, reject);
  reopened.reject(bot.id, link.threadId, final.id, 0, reject);
  await reopened.review(link.threadId);
  await reopened.review(link.threadId);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /最初の依頼/);
  assert.match(prompts[1], /後から追加した未読の依頼/);
  assert.match(prompts[1], /承認時に具体化した規則/);
  assert.doesNotMatch(prompts[1], /編集時の規則 9/);
  const reports = reopened.reports(bot.id, link.threadId);
  assert.equal(reports.filter(report => report.changes.some(change => change.op === 'add' && change.text === '読み直して見つけた規則')).length, 1);
  assert.equal(conversations.history(bot.id, link.threadId).rows.length, 8);
});

test('an already present pinned note counts towards a reread without a second note or a journal change', async () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  let conversations: BotConversations;
  const h = makeHarness(home, {}, { botContext: rec => conversations.context(rec) });
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Reviewer' });
  const link = conversations.create(bot.id, 'chat');
  h.runner.update({ threadId: link.threadId, accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const bound = conversations.conversationModel(bot.id, bot.revision, link.threadId);
  repo.setAutomation(bot.id, bound.revision, 'reviewEnabled', true, randomUUID());
  const memory = new PersonalMemory(join(root, 'memory', bot.id));
  const old = Array.from({ length: 7 }, (_, index) => memory.add(`既存の規則 ${index + 1}`, {}, h.runner.isoNow()));
  const before = memory.revision();
  const changed = '新しく決めた規則';
  const queued = [...old.map(({ text }) => text), changed].map(text => ({ op: 'add', text }));
  let asks = 0;
  const service = new BotReviews({ root, repo, runner: h.runner, enabled: () => true, redact: String,
    protectReread: () => {},
    askers: { claude: async () => ({ ok: true, text: JSON.stringify({ changes: asks++ === 0 ? queued : [] }) }) },
  });
  h.runner.send(link.threadId, '既存の規則と今回の判断を確認してください。', [], { botSource: { kind: 'owner' } });
  await tick();
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();
  await service.review(link.threadId);
  const [report] = service.reports(bot.id, link.threadId);
  assert.deepEqual(report.changes.slice(0, 7).map(change => change.op === 'add' && change.matchedEntryId), old.map(note => note.id));
  for (let index = 0; index < 7; index++) {
    const id = randomUUID();
    service.approve(bot.id, link.threadId, report.id, index, id);
    service.approve(bot.id, link.threadId, report.id, index, id);
  }
  assert.equal(memory.revision(), before);
  await service.review(link.threadId);
  assert.equal(asks, 1);
  service.approve(bot.id, link.threadId, report.id, 7, randomUUID());
  await service.review(link.threadId);
  assert.equal(asks, 2);
  assert.deepEqual(memory.list(h.runner.isoNow().slice(0, 10)).slice(0, 7), old);
  assert.equal(memory.history().length, 8);
  const approved = service.reports(bot.id, link.threadId).find(row => row.id === report.id)!;
  assert.deepEqual(approved.changes.slice(0, 7).map(change => change.op === 'add' && change.retainedEntryId), old.map(note => note.id));
});

test('a concealed interior input blocks new approvals and retry even with the original endpoints', async () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  let conversations: BotConversations;
  const h = makeHarness(home, {}, { botContext: rec => conversations.context(rec) });
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Reviewer' });
  const link = conversations.create(bot.id, 'chat');
  h.runner.update({ threadId: link.threadId, accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const bound = conversations.conversationModel(bot.id, bot.revision, link.threadId);
  repo.setAutomation(bot.id, bound.revision, 'reviewEnabled', true, randomUUID());
  const texts = ['最初の入力', '非表示にする途中の入力', '最後の入力'];
  for (const text of texts) {
    h.runner.send(link.threadId, text, [], { botSource: { kind: 'owner' } });
    await tick();
    h.adapter.last.init();
    h.adapter.last.result('completed');
    await tick();
  }
  let asks = 0;
  const service = new BotReviews({ root, repo, runner: h.runner, enabled: () => true, redact: String,
    protectReread: () => {},
    askers: { claude: async request => {
      asks++;
      assert.ok(texts.every(text => request.prompt.includes(text)));
      return { ok: true, text: '{"changes":[{"op":"add","text":"候補の覚書"}]}' };
    } },
  });
  await service.review(link.threadId);
  const [report] = service.reports(bot.id, link.threadId);
  const log = h.runner.store.log(link.threadId);
  const middle = log.read(report.source.first, report.source.through).find(event => event.type === 'user.message' && event.text === texts[1]);
  assert.ok(middle && middle.seq > report.source.first && middle.seq < report.source.through);
  const state = h.runner.threads.get(link.threadId)!;
  state.rec.withheldSeqs = [middle.seq];
  h.runner.store.save(state.rec);
  assert.throws(() => service.approve(bot.id, link.threadId, report.id, 0, randomUUID()), /original input changed/);
  await assert.rejects(service.retry(bot.id, link.threadId, report.id, randomUUID()), /original input changed/);
  assert.equal(asks, 1);
  assert.deepEqual(conversations.history(bot.id, link.threadId).rows, []);
  assert.equal(service.reports(bot.id, link.threadId)[0].changes[0].decision, 'pending');
});

test('automatic tidy uses the same selected login and only starts after a scope changes', async () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  let conversations: BotConversations;
  const h = makeHarness(home, {}, { botContext: rec => conversations.context(rec) });
  const repo = new BotRepository(root, 'runner-1');
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Writer' });
  const link = conversations.create(bot.id, 'chat');
  h.runner.update({ threadId: link.threadId, accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const bound = conversations.conversationModel(bot.id, bot.revision, link.threadId);
  const reviewed = repo.setAutomation(bot.id, bound.revision, 'reviewEnabled', true, randomUUID());
  repo.setAutomation(bot.id, reviewed.revision, 'tidyEnabled', true, randomUUID());
  const memoryRoot = join(root, 'memory', bot.id);
  const memory = new PersonalMemory(memoryRoot);
  memory.add('A pinned owner note', {}, h.runner.isoNow());
  const imported = Array.from({ length: 8 }, (_, index) => `- Prior fact ${index} [id: old${index}; added: 2026-10-03]`);
  appendFileSync(join(memoryRoot, 'MEMORY.md'), `\n## Imported notes\n${imported.join('\n')}\n`);
  const requested: string[] = [];
  let protectedWrites = 0;
  const service = new BotReviews({
    root, repo, runner: h.runner, enabled: () => true, redact: String,
    protectTidy: () => { protectedWrites++; },
    askers: { claude: async request => {
      assert.equal(request.account.id, 'claude-3');
      const tidy = request.system.includes('You tidy');
      requested.push(tidy ? 'tidy' : 'review');
      return { ok: true, text: tidy ? '{"changes":[{"op":"retire","entry":1,"why":"old"}]}' : '{"changes":[{"op":"add","text":"The user wants short headings"}]}' };
    } },
  });
  h.runner.send(link.threadId, 'Use short headings', [], { botSource: { kind: 'owner' } });
  await tick();
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();
  await service.review(link.threadId);
  assert.deepEqual(requested, ['review']);
  const [proposal] = service.reports(bot.id, link.threadId);
  service.approve(bot.id, link.threadId, proposal.id, 0, 'fixture-approve');
  await service.review(link.threadId);
  assert.deepEqual(requested, ['review', 'tidy']);
  assert.equal(protectedWrites, 1);
  assert.equal(memory.history()[0].op, 'tidy');
  assert.ok(memory.list('2026-11-27').some(note => note.pinned));
});

test('a model reply sent before memory erasure cannot produce a new review report', async () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  let conversations: BotConversations;
  const h = makeHarness(home, {}, { botContext: rec => conversations.context(rec) });
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: 'Reviewer' });
  const link = conversations.create(bot.id, 'chat');
  h.runner.update({ threadId: link.threadId, accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const bound = conversations.conversationModel(bot.id, bot.revision, link.threadId);
  repo.setAutomation(bot.id, bound.revision, 'reviewEnabled', true, randomUUID());
  const memory = new PersonalMemory(join(root, 'memory', bot.id));
  const text = '合成覚書の古い目印は青い箱。';
  const note = memory.add(text, {}, h.runner.isoNow());
  const entered = Promise.withResolvers<void>();
  const returnAnswer = Promise.withResolvers<void>();
  const service = new BotReviews({
    root, repo, runner: h.runner, enabled: () => true, redact: String,
    askers: { claude: async request => {
      assert.match(request.prompt, /青い箱/);
      entered.resolve();
      await returnAnswer.promise;
      return { ok: true, text: JSON.stringify({ changes: [{ op: 'add', text }] }) };
    } },
  });
  h.runner.send(link.threadId, '日本語で見出しを短くする', [], { botSource: { kind: 'owner' } });
  await tick();
  h.adapter.last.init();
  h.adapter.last.result('completed');
  await tick();

  const reviewing = service.review(link.threadId);
  await Promise.race([
    entered.promise,
    reviewing.then(() => assert.fail('The isolated model was not called')),
  ]);
  memory.erase(note.id, 'fixture-erase', memory.revision(), h.runner.isoNow(), () => {});
  returnAnswer.resolve();
  await reviewing;
  assert.deepEqual(service.reports(bot.id, link.threadId), []);
  assert.deepEqual(memory.list(h.runner.isoNow().slice(0, 10)), []);
});

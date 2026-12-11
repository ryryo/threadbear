import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { tmpDir } from '../../helpers/tmp.ts';
import { NO_LINKS_ON_WINDOWS } from '../../helpers/platform.ts';
import { PATIENCE_MS, patiently } from '../../helpers/patience.ts';
import {
  BOT_CHIEF_FIXTURE_REQUEST, BOT_CREATE_FIXTURE_MODELS, BOT_FIXTURE_REPLY, configureBotFixture,
  connectRunner, installBotFixtureCli, installLaunch, makeRelease, nthListening, RUNNER_DIR, startRunner,
} from '../../helpers/managed-runner.ts';

test('a managed Bot release protects both storage formats and reopens its private workspace after restarting', async () => {
  const home = tmpDir();
  const id = '20261127T000000Z-abc1234';
  const release = makeRelease(home, id);
  for (const file of ['LICENSE', 'NOTICE']) {
    assert.deepEqual(fs.readFileSync(path.join(release, 'src', 'bots', 'ported', file)), fs.readFileSync(path.join(RUNNER_DIR, '..', 'third_party', 'dsbot', file)));
  }
  const launch = installLaunch(home, id);
  configureBotFixture(home);
  const marker = path.join(home, 'bots-format.json');
  const r = startRunner(launch, home, { THREADBEAR_RESTART_MS: '50' });
  try {
    const { c } = await connectRunner(home, await nthListening(r.out, 1));
    try {
      assert.equal((await c.call('bots.status')).available, true);
      assert.deepEqual(await c.call('bots.list'), { bots: [] });
      assert.equal(fs.existsSync(marker), false);
      const { bot } = await c.call('bots.create', { name: '編集者' });
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
      const { conversation: a } = await c.call('bots.conversations.create', { botId: bot.id, operationId: 'conversation-a' });
      const { note } = await c.call('bots.memory.add', { botId: bot.id, threadId: a.threadId, text: '見出しは短くする' });
      const { conversation: b } = await c.call('bots.conversations.create', { botId: bot.id, operationId: 'conversation-b' });
      assert.notEqual(a.threadId, b.threadId);
      const folder = fs.realpathSync.native(tmpDir());
      const { bot: protectedBot } = await c.call('bots.settings.privacy', { botId: bot.id, expectedRevision: bot.revision, folder, operationId: randomUUID() });
      assert.equal(protectedBot.privacy.moving, undefined);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '2');
      await c.call('runner.restart', { reason: 'Bot workspace verification' });
      const { c: after } = await connectRunner(home, await nthListening(r.out, 2));
      try {
        assert.deepEqual(await after.call('bots.list'), { bots: [protectedBot] });
        assert.deepEqual(await after.call('bots.memory.read', { botId: bot.id, threadId: b.threadId }), { notes: [note] });
        const { threads } = await after.call('threads.list', { ids: [a.threadId, b.threadId] });
        assert.equal(threads.length, 2);
        assert.ok(threads.every((thread: { cwd: string; privateBotId?: string }) => thread.cwd === folder && thread.privateBotId === bot.id));
      } finally {
        after.close();
      }
    } finally {
      c.close();
    }
    r.proc.kill('SIGTERM');
    assert.equal(await r.exited, 0);
  } finally {
    if (r.proc.exitCode === null && r.proc.signalCode === null) r.proc.kill('SIGTERM');
  }
});

test('a managed Bot creation reopens its unacknowledged form result after restart', NO_LINKS_ON_WINDOWS, async () => {
  const home = tmpDir();
  const id = '20261128T000000Z-abc1234';
  makeRelease(home, id);
  const launch = installLaunch(home, id);
  configureBotFixture(home);
  const cli = installBotFixtureCli(home, undefined, undefined, BOT_CREATE_FIXTURE_MODELS, true);
  const run = startRunner(launch, home, { THREADBEAR_RESTART_MS: '50', THREADBEAR_CLAUDE_PATH: cli });
  try {
    const { c } = await connectRunner(home, await nthListening(run.out, 1));
    try {
      await c.call('hello', { client: 'threadbear-desktop' });
      assert.equal((await c.call('bots.status')).createPanel, true);
      const catalogReply = z.object({
        generation: z.string(),
        previousCreation: z.object({ operationId: z.string(), name: z.string() }).optional(),
      });
      const creationReply = z.object({ botId: z.string(), conversationId: z.string(), threadId: z.string() });
      const request = async <T>(lease: { url: string; id: string }, route: string, reply: z.ZodType<T>, body?: object) => {
        const { origin } = new URL(lease.url);
        const response = await fetch(origin + '/api/creation/' + route, { method: body ? 'POST' : 'GET',
          headers: { Origin: origin, 'X-Threadbear-Profile': lease.id, 'Content-Type': 'application/json' },
          body: body && JSON.stringify(body) });
        assert.equal(response.status, 200);
        return reply.parse(await response.json());
      };
      const opened = await c.call('bots.profilePanel.open', { create: true });
      const catalog = await request(opened, 'catalog', catalogReply);
      const operationId = randomUUID();
      const name = '新しい編集者';
      const first = await request(opened, 'submit', creationReply, { operationId, generation: catalog.generation, name,
        color: 'aurora', avatar: { shape: 'star' }, brief: '見出しを短くしてください。', kickoffLanguage: 'ja' });
      assert.equal(fs.readFileSync(path.join(home, 'bots-format.json'), 'utf8').trim(), '12');
      await c.call('runner.restart', { reason: 'Bot creation receipt verification' });
      const { c: after } = await connectRunner(home, await nthListening(run.out, 2));
      try {
        await after.call('hello', { client: 'threadbear-desktop' });
        const reopened = await after.call('bots.profilePanel.open', { create: true });
        assert.deepEqual((await request(reopened, 'catalog', catalogReply)).previousCreation, { operationId, name });
        assert.deepEqual(await request(reopened, 'resume', creationReply, { operationId }), first);
        const { bot, conversations } = await after.call('bots.get', { botId: first.botId });
        assert.equal(bot.name, name);
        assert.equal(bot.color, 'aurora');
        assert.equal(bot.avatar.shape, 'star');
        assert.deepEqual(conversations.map(({ id, threadId }: { id: string; threadId: string }) => ({ id, threadId })),
          [{ id: first.conversationId, threadId: first.threadId }]);
        assert.deepEqual((await after.call('threads.list', { ids: [first.threadId] })).threads.map(({ id }: { id: string }) => id), [first.threadId]);
        await after.call('bots.profilePanel.close', { id: reopened.id, acknowledgedCreation: operationId });
        const next = await after.call('bots.profilePanel.open', { create: true });
        assert.equal((await request(next, 'catalog', catalogReply)).previousCreation, undefined);
        await after.call('bots.profilePanel.close', { id: next.id });
        type CreationEvent = { type: string; stage?: string; text?: string; botKickoffBlocked?: string; turnId?: string };
        const history = () => after.call<{ events: CreationEvent[] }>('threads.events', { threadId: first.threadId });
        assert.deepEqual((await history()).events, []);
        const live: CreationEvent[] = [];
        after.onNotification((method, params) => {
          if (method === 'thread.event' && params.threadId === first.threadId) live.push(params.event);
        });
        await after.call('threads.subscribe', { threadId: first.threadId });
        type InitialModelView = { card: { state: string; epoch: number; generation: string; bot: { revision: number }; models: { id: string; ref: string }[] } | null };
        const modelView = () => after.call<InitialModelView>('bots.conversations.initialModel', first);
        let card = (await modelView()).card;
        const modelDeadline = Date.now() + PATIENCE_MS;
        while (!card?.models.some(model => model.id === 'claude-haiku-5-5') && Date.now() < modelDeadline) {
          await new Promise(resolve => setTimeout(resolve, 100));
          card = (await modelView()).card;
        }
        assert.equal(card?.state, 'unselected');
        const modelRef = card.models.find(item => item.id === 'claude-haiku-5-5')?.ref;
        assert.ok(modelRef);
        const choice = { ...first, operationId: randomUUID(), epoch: card.epoch, revision: card.bot.revision, generation: card.generation, modelRef };
        await assert.rejects(after.call('bots.conversations.chooseInitialModel', { ...choice, generation: 'a'.repeat(64) }), /Refresh the available/);
        const picked = await after.call('bots.conversations.chooseInitialModel', choice);
        assert.deepEqual(await after.call('bots.conversations.chooseInitialModel', choice), picked);
        assert.equal((await modelView()).card, null);
        await patiently(() => live.some(e => e.type === 'turn.completed'));
        const failed = live.find(e => e.type === 'turn.completed');
        assert.equal(failed?.botKickoffBlocked, 'usageLimit', JSON.stringify((await history()).events));
        assert.ok(failed.turnId);
        const retry = { ...first, failedTurnId: failed.turnId };
        const resetDeadline = Date.now() + 15_000;
        const stillBlocked = async () => {
          const { accounts } = await after.call<{ accounts: { id: string; usage?: { blocked?: boolean } }[] }>('hello', { client: 'threadbear-desktop' });
          return accounts.some(account => account.id === 'claude-main' && account.usage?.blocked);
        };
        while (await stillBlocked() && Date.now() < resetDeadline) await new Promise(resolve => setTimeout(resolve, 100));
        assert.equal(await stillBlocked(), false);
        const accepted = await after.call<{ turnId: string }>('bots.conversations.retryKickoff', retry);
        await patiently(() => live.some(e => e.type === 'turn.completed' && e.turnId === accepted.turnId));
        assert.deepEqual(await after.call('bots.conversations.retryKickoff', retry), accepted);
        const { events } = await history();
        assert.equal(events.filter(e => e.type === 'bot.kickoff' && !e.stage).length, 1);
        assert.equal(events.filter(e => e.type === 'bot.kickoff' && e.stage === 'dispatch').length, 2);
        assert.equal(events.some(e => e.type === 'user.message'), false);
        assert.equal(live.some(e => e.type === 'user.message'), false);
        assert.ok(events.some(e => e.type === 'assistant.text' && e.text === BOT_FIXTURE_REPLY));
        await assert.rejects(after.call('bots.conversations.retryKickoff', { ...first, failedTurnId: randomUUID() }), /no longer available to retry/);
      } finally {
        after.close();
      }
    } finally {
      c.close();
    }
    run.proc.kill('SIGTERM');
    assert.equal(await run.exited, 0);
  } finally {
    if (run.proc.exitCode === null && run.proc.signalCode === null) run.proc.kill('SIGTERM');
  }
});

test('a managed Bot request keeps its full result and receipt after a Runner restart', { skip: process.platform === 'win32' }, async () => {
  const home = tmpDir();
  const id = '20261127T000000Z-abc1234';
  makeRelease(home, id);
  const launch = installLaunch(home, id);
  configureBotFixture(home);
  const fake = installBotFixtureCli(home);
  const marker = path.join(home, 'bots-format.json');
  const run = startRunner(launch, home, { THREADBEAR_CLAUDE_PATH: fake, THREADBEAR_RESTART_MS: '50' });
  try {
    const { c } = await connectRunner(home, await nthListening(run.out, 1));
    try {
      assert.equal((await c.call('bots.status')).requests, true);
      const { bot: editor } = await c.call('bots.create', { name: '編集者' });
      const { bot: writer } = await c.call('bots.create', { name: 'ライター' });
      const { conversation: source } = await c.call('bots.conversations.create', { botId: editor.id, operationId: 'source' });
      const { conversation: destination } = await c.call('bots.conversations.create', { botId: writer.id, operationId: 'destination' });
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '1');
      const params = { threadId: source.threadId, botId: writer.id, name: '見出し', text: '見出しを提案してください。', when: 'queue' };
      const accepted = await c.call('bots.requests.send', params);
      assert.equal(accepted.threadId, destination.threadId);
      assert.equal(fs.readFileSync(marker, 'utf8').trim(), '3');
      const read = { threadId: source.threadId, requestId: accepted.requestId };
      const statePath = path.join(home, 'bots', 'requests.json');
      await patiently(() => fs.existsSync(statePath) && fs.readFileSync(statePath, 'utf8').includes('"status":"returned"'));
      assert.deepEqual((await c.call('bots.requests.get', read)).result, { text: BOT_FIXTURE_REPLY, whole: true }, run.out());
      await c.call('runner.restart', { reason: 'Bot request receipt verification' });
      const { c: reopened } = await connectRunner(home, await nthListening(run.out, 2));
      try {
        assert.deepEqual(await reopened.call('bots.requests.send', params), accepted);
        assert.deepEqual((await reopened.call('bots.requests.get', read)).result, { text: BOT_FIXTURE_REPLY, whole: true });
        const { events } = await reopened.call('threads.events', { threadId: destination.threadId, limit: 100 });
        assert.equal(events.filter((event: { type: string; text?: string }) => event.type === 'user.message' && event.text === params.text).length, 1);
      } finally {
        reopened.close();
      }
    } finally {
      c.close();
    }
    run.proc.kill('SIGTERM');
    assert.equal(await run.exited, 0);
  } finally {
    if (run.proc.exitCode === null && run.proc.signalCode === null) run.proc.kill('SIGTERM');
  }
});

test('a supervised handover keeps a running Bot request and the new primary reads its reply once', { skip: process.platform === 'win32' }, async () => {
  const home = tmpDir();
  const id = '20261127T000000Z-abc1234';
  makeRelease(home, id);
  const launch = installLaunch(home, id);
  configureBotFixture(home);
  const gate = path.join(home, 'reply-ready');
  const fake = installBotFixtureCli(home, gate);
  const run = startRunner(launch, home, { THREADBEAR_CLAUDE_PATH: fake, THREADBEAR_RESTART_MS: '50', THREADBEAR_LOG_STDERR: '1' });
  try {
    const { c } = await connectRunner(home, await nthListening(run.out, 1));
    try {
      const { bot: editor } = await c.call('bots.create', { name: '編集者' });
      const { bot: writer } = await c.call('bots.create', { name: 'ライター' });
      const { conversation: source } = await c.call('bots.conversations.create', { botId: editor.id, operationId: 'source' });
      const { conversation: target } = await c.call('bots.conversations.create', { botId: writer.id, operationId: 'target' });
      const params = { threadId: source.threadId, botId: writer.id, name: 'handed-over', text: '見出しを提案してください。', when: 'queue' };
      const accepted = await c.call('bots.requests.send', params);
      const read = { threadId: source.threadId, requestId: accepted.requestId };
      await patiently(() => fs.existsSync(gate + '.waiting'));
      assert.ok(fs.existsSync(gate + '.waiting'), 'the fixture CLI received the request and is still waiting to reply');
      const restart = await c.call('runner.restart', { when: 'idle', reason: 'Isolated Bot handover verification' });
      assert.ok(restart.handover?.keeps.includes(target.threadId));
      const { c: primary } = await connectRunner(home, await nthListening(run.out, 2));
      try {
        const status = await primary.call('runner.status');
        assert.ok(status.draining?.some((peer: { threads: string[] }) => peer.threads.includes(target.threadId)), 'the new primary should see the old process keeping the receiving thread');
        assert.equal((await primary.call('bots.requests.get', read)).result, undefined);
        fs.writeFileSync(gate, '');
        const requests = path.join(home, 'bots', 'requests.json');
        await patiently(() => fs.readFileSync(requests, 'utf8').includes('"status":"returned"'));
        const reply = (await primary.call('bots.requests.get', read)).result;
        assert.ok(reply?.whole && reply.text === BOT_FIXTURE_REPLY);
        assert.deepEqual(await primary.call('bots.requests.send', params), accepted);
        const { events } = await primary.call('threads.events', { threadId: target.threadId, limit: 100 });
        assert.equal(events.filter((event: { type: string; text?: string }) => event.type === 'user.message' && event.text === params.text).length, 1);
      } finally {
        primary.close();
      }
    } finally {
      c.close();
    }
    run.proc.kill('SIGTERM');
    assert.equal(await run.exited, 0);
  } catch (error) {
    throw new Error(`Isolated Bot handover failed:\n${run.out()}`, { cause: error });
  } finally {
    if (run.proc.exitCode === null && run.proc.signalCode === null) run.proc.kill('SIGTERM');
  }
});

test('a managed Bot conversation can call recall and forget through the CLI', { skip: process.platform === 'win32' }, async () => {
  const home = tmpDir();
  const id = '20261127T000000Z-abc1234';
  makeRelease(home, id);
  const launch = installLaunch(home, id);
  configureBotFixture(home);
  const gate = path.join(home, 'memory-tools');
  const trigger = 'Find and remove the note about headlines';
  const text = 'Keep the headline short';
  const fake = installBotFixtureCli(home, gate, { trigger, calls: [
    { name: 'bot_recall', arguments: { query: 'headline' } },
    { name: 'bot_forget', arguments: { entry: text, operationId: 'remove-headline' } },
  ] });
  fs.writeFileSync(gate, '');
  const run = startRunner(launch, home, { THREADBEAR_CLAUDE_PATH: fake });
  try {
    const { c } = await connectRunner(home, await nthListening(run.out, 1));
    try {
      const { bot } = await c.call('bots.create', { name: 'Editor' });
      const { conversation } = await c.call('bots.conversations.create', { botId: bot.id, operationId: 'editor' });
      const scope = { kind: 'bot', id: bot.id };
      await c.call('bots.memory.scope.add', { scope, text, operationId: randomUUID(), expectedRevision: 'empty' });
      await c.call('threads.update', { threadId: conversation.threadId, permissionMode: 'full' });
      await c.call('threads.send', { threadId: conversation.threadId, text: trigger });
      const responsesPath = gate + '.tools-result';
      await patiently(() => fs.existsSync(responsesPath));
      const replies: { response?: { mcp_response?: { result?: { content?: { text: string }[]; isError?: boolean } } } }[] =
        JSON.parse(fs.readFileSync(responsesPath, 'utf8'));
      const results = replies.map(reply => reply.response?.mcp_response?.result);
      assert.equal(results.length, 2);
      assert.ok(results.every(result => result && !result.isError), JSON.stringify(replies));
      assert.match(results[0]?.content?.[0]?.text ?? '', /Keep the headline short/);
      assert.match(results[1]?.content?.[0]?.text ?? '', /Removed the note/);
      assert.deepEqual((await c.call('bots.memory.scope.read', { scope })).notes, []);
    } finally { c.close(); }
    run.proc.kill('SIGTERM');
    assert.equal(await run.exited, 0);
  } finally {
    if (run.proc.exitCode === null && run.proc.signalCode === null) run.proc.kill('SIGTERM');
  }
});

test('a kept Bot uses its original tools to save a note and send a new request through the primary', { skip: process.platform === 'win32' }, async () => {
  const home = tmpDir();
  const id = '20261127T000000Z-abc1234';
  makeRelease(home, id);
  const launch = installLaunch(home, id);
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  assert.ok(address && typeof address === 'object');
  const { port } = address;
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  configureBotFixture(home, port);
  const gate = path.join(home, 'handover-tools');
  const trigger = 'Use the tools after the handover';
  const note = { name: 'bot_remember', arguments: { operationId: 'edit-style', text: '見出しは短くする' } };
  const request = { name: 'message_bot', arguments: {
    bot: 'Writer', request: 'handover-edit', text: '見出し案を一つください。', when: 'queue',
  } };
  const fake = installBotFixtureCli(home, gate, { trigger, calls: [note, note, request, request] });
  const run = startRunner(launch, home, { THREADBEAR_CLAUDE_PATH: fake, THREADBEAR_PORT: String(port), THREADBEAR_LOG_STDERR: '1' });
  try {
    const { c } = await connectRunner(home, await nthListening(run.out, 1));
    try {
      const { bot: editor } = await c.call('bots.create', { name: 'Editor' });
      const { bot: writer } = await c.call('bots.create', { name: 'Writer' });
      const { conversation: source } = await c.call('bots.conversations.create', { botId: editor.id, operationId: 'source' });
      const { conversation: target } = await c.call('bots.conversations.create', { botId: writer.id, operationId: 'target' });
      for (const threadId of [source.threadId, target.threadId]) await c.call('threads.update', { threadId, permissionMode: 'full' });
      await c.call('threads.send', { threadId: source.threadId, text: trigger });
      await patiently(() => fs.existsSync(gate + '.waiting'));
      assert.ok(fs.existsSync(gate + '.waiting'), 'the kept CLI should hold its original tool bindings');
      const restart = await c.call('runner.restart', { when: 'idle', reason: 'Isolated Bot tools handover' });
      assert.ok(restart.handover?.keeps.includes(source.threadId));
      const { c: primary } = await connectRunner(home, await nthListening(run.out, 2));
      try {
        const status = await primary.call('runner.status');
        assert.ok(status.draining?.some((peer: { threads: string[] }) => peer.threads.includes(source.threadId)));
        fs.writeFileSync(gate, '');
        await patiently(() => fs.existsSync(gate + '.tools-result'));
        assert.ok(fs.existsSync(gate + '.tools-result'), 'the old CLI should get all tool responses');
        const responses: { response?: { mcp_response?: { result?: { content?: { text: string }[]; isError?: boolean } } } }[] =
          JSON.parse(fs.readFileSync(gate + '.tools-result', 'utf8'));
        const results = responses.map(reply => reply.response?.mcp_response?.result);
        assert.ok(results.every(result => result && !result.isError), JSON.stringify(responses));
        const texts = results.map(result => result!.content?.[0]?.text);
        assert.match(texts[0] ?? '', /Saved note/);
        assert.equal(texts[0], texts[1]);
        assert.match(texts[2] ?? '', /Request /);
        assert.equal(texts[2], texts[3]);
        const { notes } = await primary.call('bots.memory.read', { botId: editor.id, threadId: source.threadId });
        assert.deepEqual(notes.map((note: { text: string }) => note.text), ['見出しは短くする']);
        const requests = path.join(home, 'bots', 'requests.json');
        await patiently(() => fs.readFileSync(requests, 'utf8').includes('"status":"returned"'));
        const { requests: rows } = await primary.call('bots.requests.list', { threadId: source.threadId });
        assert.equal(rows.length, 1);
        assert.equal(rows[0].state.status, 'returned');
        const { events } = await primary.call('threads.events', { threadId: target.threadId, limit: 100 });
        assert.equal(events.filter((event: { type: string; text?: string }) =>
          event.type === 'user.message' && event.text === request.arguments.text).length, 1);
      } finally {
        primary.close();
      }
    } finally {
      c.close();
    }
    run.proc.kill('SIGTERM');
    assert.equal(await run.exited, 0);
  } catch (error) {
    throw new Error(`Isolated Bot tools handover failed:\n${run.out()}`, { cause: error });
  } finally {
    if (run.proc.exitCode === null && run.proc.signalCode === null) run.proc.kill('SIGTERM');
  }
});

test('a managed Chief asks before each creation and saves only the approved results', { skip: process.platform === 'win32' }, async () => {
  const home = tmpDir();
  const id = '20261127T000000Z-abc1234';
  makeRelease(home, id);
  const launch = installLaunch(home, id);
  configureBotFixture(home);
  const cli = installBotFixtureCli(home, undefined, undefined, BOT_CREATE_FIXTURE_MODELS);
  const run = startRunner(launch, home, { THREADBEAR_CLAUDE_PATH: cli, THREADBEAR_RESTART_MS: '50' });
  try {
    const { c } = await connectRunner(home, await run.listening, 'threadbear-desktop');
    try {
      const { bot } = await c.call('bots.create', { name: 'Chief' });
      const { conversation } = await c.call('bots.conversations.create', { botId: bot.id, operationId: randomUUID() });
      const { threadId } = conversation;
      const { team } = await c.call('bots.teams.create', { title: 'Editorial', memberIds: [bot.id] });
      const { team: assigned } = await c.call('bots.teams.setChief', { teamId: team.id, expectedRevision: team.revision, botId: bot.id, main: true });
      await c.call('bots.teams.setGrants', { teamId: team.id, expectedRevision: assigned.revision, botId: bot.id, grant: {
        createBot: { maxCreated: 2, templates: ['writer', 'coder'].map(role => ({ id: role, role, instructions: role,
          accountId: 'claude-main', model: 'claude-haiku-5-5', folder: fs.realpathSync.native(home), permissionCeiling: 'ask' })) },
        createGroup: { maxCreated: 1, memberBotIds: [bot.id], sameRequestTemplateIds: ['writer', 'coder'] },
      } });
      await c.call('threads.update', { threadId, permissionMode: 'ask' });

      async function takeTurn(allowed: boolean) {
        const { turnId } = await c.call('threads.send', { threadId, text: BOT_CHIEF_FIXTURE_REQUEST });
        const handled = new Set<string>();
        const deadline = Date.now() + PATIENCE_MS;
        while (Date.now() < deadline) {
          const { events } = await c.call<{ events: import('../../../src/protocol.ts').PersistedEvent[] }>('threads.events', { threadId });
          const turn = events.filter(event => event.turnId === turnId);
          for (const event of turn) {
            if (event.type !== 'approval.requested' || handled.has(event.approvalId)) continue;
            assert.match(event.name, /^mcp__threadbear__create_(bot|group)$/);
            handled.add(event.approvalId);
            await c.call('approvals.respond', { threadId, approvalId: event.approvalId, decision: allowed ? 'allow' : 'deny' });
          }
          if (turn.some(event => event.type === 'turn.completed')) {
            return { turn, approvals: handled.size };
          }
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        assert.fail('The managed Chief did not finish its request.');
      }

      const denied = await takeTurn(false);
      assert.equal(denied.approvals, 1);
      assert.ok(!denied.turn.some(event => event.type === 'bot.creation.result'));
      assert.equal((await c.call('bots.list')).bots.length, 1);
      assert.equal((await c.call('bots.groups.list')).groups.length, 0);

      const allowed = await takeTurn(true);
      assert.equal(allowed.approvals, 3);
      const results = allowed.turn.filter(event => event.type === 'bot.creation.result');
      const { bots } = await c.call<{ bots: { id: string; name: string }[] }>('bots.list');
      const { groups } = await c.call<{ groups: { id: string; title: string; memberIds: string[] }[] }>('bots.groups.list');
      assert.equal(groups.length, 1);
      assert.deepEqual(groups.map(group => group.title), ['Draft Desk']);
      const memberIds = ['Chief', 'Writer', 'Coder'].map(name => bots.find(bot => bot.name === name)?.id);
      assert.equal(bots.length, 3);
      assert.deepEqual(groups[0].memberIds, memberIds);
      assert.deepEqual(results.map(result => result.targetId), [...memberIds.slice(1), groups[0].id]);
      assert.equal((await c.call('threads.list', { ids: [threadId] })).threads[0].permissionMode, 'ask');
      await c.call('runner.restart', { reason: 'Chief creation result verification' });
      const { c: reopened } = await connectRunner(home, await nthListening(run.out, 2), 'threadbear-desktop');
      try {
        const { events } = await reopened.call<{ events: import('../../../src/protocol.ts').PersistedEvent[] }>('threads.events', { threadId });
        assert.deepEqual(events.filter(event => event.type === 'bot.creation.result'), results);
        assert.deepEqual((await reopened.call('bots.groups.list')).groups, groups);
      } finally {
        reopened.close();
      }
    } finally {
      c.close();
    }
  } finally {
    if (run.proc.exitCode === null && run.proc.signalCode === null) {
      run.proc.kill('SIGTERM');
      assert.equal(await run.exited, 0);
    }
  }
});

test('a managed Bot background task reopens its own Thread and result without replacing its origin', { skip: process.platform === 'win32' }, async () => {
  const home = tmpDir();
  const id = '20261127T000000Z-abc1234';
  makeRelease(home, id);
  const launch = installLaunch(home, id);
  configureBotFixture(home);
  const cli = installBotFixtureCli(home);
  const run = startRunner(launch, home, { THREADBEAR_CLAUDE_PATH: cli, THREADBEAR_RESTART_MS: '50' });
  try {
    const { c } = await connectRunner(home, await nthListening(run.out, 1));
    try {
      assert.equal((await c.call('bots.status')).tasks, true);
      const { bot } = await c.call('bots.create', { name: '編集者' });
      const { conversation } = await c.call('bots.conversations.create', { botId: bot.id, operationId: 'conversation' });
      const input = { threadId: conversation.threadId, title: '見出し案', brief: '背景で見出しを考える', operationId: 'test-task' };
      const { task } = await c.call('bots.tasks.start', input);
      assert.notEqual(task.threadId, conversation.threadId);
      assert.equal(fs.readFileSync(path.join(home, 'bots-format.json'), 'utf8').trim(), '4');
      const file = path.join(home, 'bots', 'tasks.json');
      await patiently(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('"sent":true'));
      assert.deepEqual((await c.call('bots.tasks.read', { taskId: task.id })).result, { text: BOT_FIXTURE_REPLY, whole: true }, run.out());
      await c.call('runner.restart', { reason: 'Bot task verification' });
      const { c: reopened } = await connectRunner(home, await nthListening(run.out, 2));
      try {
        const { task: replayed } = await reopened.call('bots.tasks.start', input);
        assert.equal(replayed.id, task.id);
        assert.equal(replayed.threadId, task.threadId);
        assert.deepEqual((await reopened.call('bots.get', { botId: bot.id })).conversations, [conversation]);
        assert.deepEqual((await reopened.call('bots.tasks.read', { taskId: task.id })).result, { text: BOT_FIXTURE_REPLY, whole: true });
        const { events } = await reopened.call('threads.events', { threadId: conversation.threadId, limit: 100 });
        assert.equal(events.filter((event: { type: string; botInput?: { task?: { id: string; role: string } } }) =>
          event.type === 'user.message' && event.botInput?.task?.id === task.id && event.botInput?.task?.role === 'result').length, 1);
      } finally {
        reopened.close();
      }
    } finally {
      c.close();
    }
    run.proc.kill('SIGTERM');
    assert.equal(await run.exited, 0);
  } finally {
    if (run.proc.exitCode === null && run.proc.signalCode === null) run.proc.kill('SIGTERM');
  }
});

test('a managed Bot team and permission limit persist after restart and a failed write restores the prior Thread mode', { skip: process.platform === 'win32' }, async () => {
  const home = tmpDir();
  const id = '20261127T000000Z-abc1234';
  makeRelease(home, id);
  const launch = installLaunch(home, id);
  configureBotFixture(home);
  const cli = installBotFixtureCli(home);
  const run = startRunner(launch, home, { THREADBEAR_CLAUDE_PATH: cli, THREADBEAR_RESTART_MS: '50' });
  try {
    const { c } = await connectRunner(home, await nthListening(run.out, 1));
    try {
      assert.equal((await c.call('bots.status')).teams, true);
      const { bot } = await c.call('bots.create', { name: '編集者' });
      const { conversation } = await c.call('bots.conversations.create', { botId: bot.id, operationId: 'team-chat' });
      const from = { threadId: conversation.threadId };
      await c.call('threads.update', { ...from, permissionMode: 'full' });
      const cap = { botId: bot.id, expectedRevision: bot.revision, ceiling: 'ask' };
      const file = path.join(home, 'bots', 'state.json');
      fs.renameSync(file, file + '.saved');
      fs.mkdirSync(file);
      try {
        await assert.rejects(c.call('bots.settings.permissionCeiling', cap));
        assert.equal((await c.call('threads.list', { ids: [from.threadId] })).threads[0]?.permissionMode, 'full');
      } finally {
        fs.rmdirSync(file);
        fs.renameSync(file + '.saved', file);
      }
      await c.call('bots.settings.permissionCeiling', cap);
      assert.equal((await c.call('threads.list', { ids: [from.threadId] })).threads[0]?.permissionMode, 'ask');
      await assert.rejects(c.call('threads.update', { ...from, permissionMode: 'full' }), /permission limit/);
      const { team } = await c.call('bots.teams.create', { title: '編集チーム', memberIds: [bot.id] });
      const { team: assigned } = await c.call('bots.teams.setChief', { teamId: team.id, expectedRevision: team.revision, botId: bot.id, main: true });
      assert.equal(fs.readFileSync(path.join(home, 'bots-format.json'), 'utf8').trim(), '5');
      await c.call('runner.restart', { reason: 'Bot team verification' });
      const { c: reopened } = await connectRunner(home, await nthListening(run.out, 2));
      try {
        assert.deepEqual((await reopened.call('bots.teams.get', { teamId: team.id })).team, assigned);
        assert.equal((await reopened.call('bots.get', { botId: bot.id })).bot.permissionCeiling, 'ask');
        assert.equal((await reopened.call('threads.list', { ids: [from.threadId] })).threads[0]?.permissionMode, 'ask');
      } finally {
        reopened.close();
      }
    } finally {
      c.close();
    }
    run.proc.kill('SIGTERM');
    assert.equal(await run.exited, 0);
  } finally {
    if (run.proc.exitCode === null && run.proc.signalCode === null) run.proc.kill('SIGTERM');
  }
});

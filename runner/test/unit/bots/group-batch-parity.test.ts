// Adapted from DS-Bot ds-bot/test/group-work.test.js at d104d9ca18d69a35460f14e15dff4d553181433a.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0 (third_party/dsbot/LICENSE and NOTICE).
// Use Threadbear's Group RPC/tool handlers and saved Thread events instead of DSH Sessions.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BotGroups } from '../../../src/bots/groups.ts';
import { groupHistoryFor, type GroupHistoryLine } from '../../../src/bots/group-history.ts';
import { GroupStore, type Group } from '../../../src/bots/group-store.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { buildThreadbearTools } from '../../../src/threadbear-mcp.ts';
import { makeHarness, tick, tmpDir, type FakeSession, type Harness } from '../../helpers/fakes.ts';

function fixture(t: TestContext, { extra = true, guard = () => {}, speech = false, reading = false }: {
  extra?: boolean; guard?: () => void; speech?: boolean; reading?: boolean;
} = {}) {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const chief = repo.create({ name: 'Chief' });
  const writer = repo.create({ name: 'Writer' });
  const tester = repo.create({ name: 'Tester' });
  const reviewer = repo.create({ name: 'Reviewer' });
  const auditor = repo.create({ name: 'Auditor' });
  const draft = { title: 'Ops', teamId: repo.workspaceId(), adminId: chief.id, memberIds: [chief.id, writer.id, tester.id, reviewer.id, auditor.id] };
  let h: Harness;
  let runtime: BotRuntime;
  let groups: BotGroups | undefined;
  let otherActive = 0;
  let speechOwner = true;
  const service = () => {
    assert.ok(groups);
    return groups;
  };
  const openGroups = () => {
    groups?.stopStepSpeech();
    groups = new BotGroups({ runner: h.runner, owns: () => speechOwner, store: new GroupStore(root, repo, () => {}),
      otherActive: () => otherActive, ...(extra && { protectExtraDelegation: guard }),
      ...(reading && { protectReading: guard }),
      ...(speech && { protectStepSpeech: () => {}, onStepSpeech: () => runtime.reconcileGroups() }) });
  };
  const boot = () => {
    groups = undefined;
    h = makeHarness(home, {}, {
      botContext: rec => {
        service().threads.check(rec);
        return 'Group fixture instructions';
      },
      botGroupQueue: (threadId, ref) => groups?.queue(threadId, ref) ?? 'wait',
    });
    openGroups();
    runtime = new BotRuntime({ home, runner: () => h.runner, owner: () => 'runner', enabled: () => true,
      guarded: () => true, owns: () => true, canChangePrivacy: () => true });
    // Keep the production notification listener/RPC handlers; the isolated
    // Runner has no supervisor and runs no requests or physical background jobs.
    t.mock.method(runtime, 'groupsAvailable', () => true);
    t.mock.method(runtime, 'groups', service);
    t.mock.method(runtime, 'requestsAvailable', () => false);
    t.mock.method(runtime, 'tasksAvailable', () => false);
    runtime.startRequests();
  };
  const shutdown = async () => {
    groups?.stopStepSpeech();
    runtime.stopRequests();
    await h.runner.shutdown();
  };
  boot();
  t.after(shutdown);
  const create = (title = draft.title) => (runtime.methods['bots.groups.create']({ ...draft, title }) as { group: Group }).group;
  const group = create();
  const rpc = (name: string, args: Record<string, unknown> = {}, groupId = group.id) => runtime.methods[`bots.groups.${name}`]({ groupId, ...args });
  const read = (groupId = group.id) => rpc('read', {}, groupId) as ReturnType<BotGroups['read']>;
  const post = (text: string, operationId = 'opening-post', groupId = group.id) => rpc('post', { text, operationId }, groupId);
  const result = (seq: number) => rpc('result', { seq });
  const getSession = (memberId: string, groupId = group.id) => {
    const threadId = read(groupId).threads[memberId]?.threadId;
    return h.adapter.sessions.findLast(session => session.opts.threadId === threadId);
  };
  const session = (memberId: string, groupId = group.id) => {
    const found = getSession(memberId, groupId);
    assert.ok(found, `expected a Group CLI for ${memberId}`);
    return found;
  };
  const restart = async () => {
    await shutdown();
    boot();
    h.runner.carryOnStopped();
    await tick();
  };
  const delegate = async (source: FakeSession, operationId: string, members: string[], note: string) => {
    const tools = buildThreadbearTools(h.runner, source.opts.threadId, Date.now, undefined, undefined, undefined, {
      botGroups: { delegate: (...args) => service().delegate(...args) },
    });
    const tool = tools.find(tool => tool.name === 'call_group_members');
    assert.ok(tool);
    const reply = (await tool.handler({ operationId, members, note } as never, {})) as {
      content: { text: string }[]; isError?: boolean;
    };
    return { text: reply.content.map(item => item.text).join('\n'), error: Boolean(reply.isError) };
  };
  const threadEvents = (session: FakeSession) => {
    const log = h.store.log(session.opts.threadId);
    return log.read(1, log.lastSeq);
  };
  return { chief, writer, tester, reviewer, auditor, create, read, post, result, rpc, getSession, session, restart, delegate, threadEvents, openGroups,
    book: () => service().store.get(group.id),
    groupStore: () => service().store,
    receipt: (session: FakeSession) => h.store.load(session.opts.threadId)?.botGroupReceipt,
    acknowledge: (source: FakeSession, inputId = source.sent.at(-1)?.id) => {
      assert.ok(inputId);
      source.out({ kind: 'inputAccepted', inputId });
    },
    setOtherActive: (count: number) => { otherActive = count; runtime.reconcileGroups(); },
    setSpeechOwner: (owns: boolean) => { speechOwner = owns; },
    advanceTime: (ms: number) => h.clock.advance(ms),
    ingest: (session: FakeSession, eventSeq: number, eventType: 'assistant.text' | 'tool.call', groupId = group.id) =>
      service().recordStepSpeech({ groupId, threadId: session.opts.threadId, eventSeq, eventType }),
  };
}

function finish(session: FakeSession, text: string, itemId = 'answer') {
  session.text(itemId, text);
  session.result();
}

function toolStep(session: FakeSession, itemId: string, step?: string, name = 'Bash') {
  if (step !== undefined) {
    session.out({ kind: 'event', event: { type: 'assistant.text', itemId: `${itemId}-text`, text: step, narration: true } });
  }
  session.out({ kind: 'event', event: { type: 'tool.call', itemId, name, kind: name === 'Bash' ? 'command' : 'mcp', title: name, input: {} } });
  session.out({ kind: 'event', event: { type: 'tool.result', itemId, ok: true, text: 'ok', truncated: false, images: [] } });
}

const occurrences = (text: string, part: string) => text.split(part).length - 1;

// DS-Bot L2417: the second call takes over the still-pending Writer, keeps the finished
// Tester result, and still delivers the new brief. A retry is a separate case below.
test('a distinct second operation can call a pending member again without losing finished work', async t => {
  const f = fixture(t);
  f.post('排查一下构建');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  const first = await f.delegate(chief, 'first-batch', [f.writer.id, f.tester.id], 'Read the build log and run the tests');
  assert.equal(first.error, false, first.text);
  await tick();
  const writer = f.session(f.writer.id);
  const tester = f.session(f.tester.id);
  writer.init();
  tester.init();
  const tested = 'R2-TESTER：测试全过。';
  toolStep(tester, 'tests');
  finish(tester, tested);
  await tick();
  const before = f.read();
  const saved = before.events.find(row => row.kind === 'result' && row.memberId === f.tester.id);
  assert.ok(saved);
  assert.equal(saved.text, tested);
  assert.equal(before.round?.slots.find(slot => slot.id === f.writer.id)?.status, 'speaking');
  assert.equal(chief.sent.length, 1);

  const followUp = 'Also look for the FOO entry';
  const second = await f.delegate(chief, 'second-batch', [f.writer.id], followUp);
  assert.equal(second.error, false, second.text);
  assert.notEqual(second.text, first.text);
  const calls = f.read().events.filter(row => row.kind === 'batch');
  assert.deepEqual(calls.map(row => row.memberIds), [[f.writer.id, f.tester.id], [f.writer.id]]);
  assert.equal(writer.sent.length, 1, 'do not start two turns for Writer at once');

  finish(chief, 'Waiting for the build checks.');
  finish(writer, 'The build log has no FOO.');
  await tick();
  assert.equal(writer.sent.length, 2);
  assert.equal(occurrences(writer.sent[1].text, followUp), 1);
  assert.ok(!writer.sent[0].text.includes(followUp));
  assert.equal(chief.sent.length, 2, 'wake from Writer’s first completion, before the follow-up completes');
  assert.equal(occurrences(chief.sent[1].text, tested), 1);
  assert.equal(occurrences(chief.sent[1].text, 'The build log has no FOO.'), 1);
  finish(chief, 'The build checks are complete.', 'summary');
  await tick();
  assert.equal(f.read().round?.slots.findLast(slot => slot.id === f.writer.id)?.status, 'speaking');
  finish(writer, 'FOO was also absent from the archived log.', 'follow-up-answer');
  await tick();
  assert.equal(chief.sent.length, 2, 'finishing the actual follow-up must not wake Chief again');
  assert.equal(tester.sent.length, 1);
  const done = f.read();
  assert.equal(done.round?.status, 'done');
  assert.deepEqual(done.events.filter(row => row.kind === 'summary').map(row => row.text), ['The build checks are complete.']);
  assert.deepEqual(done.events.filter(row => row.kind === 'result' && row.memberId === f.tester.id), [saved]);
});

test('retrying the same operation on a speaking call neither repeats the admission nor changes its brief', async t => {
  const f = fixture(t);
  f.post('Check the build.');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  const brief = 'Read the build log';
  const first = await f.delegate(chief, 'same-batch', [f.writer.id], brief);
  assert.equal(first.error, false, first.text);
  await tick();
  const writer = f.session(f.writer.id);
  const accepted = f.read();
  assert.deepEqual(await f.delegate(chief, 'same-batch', [f.writer.id], brief), first);
  assert.deepEqual(await f.delegate(chief, 'same-batch', [f.writer.id, f.writer.id], brief), first);
  const conflicting = await f.delegate(chief, 'same-batch', [f.writer.id], 'Run the tests instead');
  assert.equal(conflicting.error, true, 'reject a different payload under the same operation ID');
  await tick();
  assert.deepEqual(f.read().events, accepted.events);
  assert.deepEqual(f.read().round, accepted.round);
  assert.equal(writer.sent.length, 1);
  assert.ok(writer.sent[0].text.includes(brief));
  assert.equal(f.getSession(f.tester.id), undefined);
});

// DS-Bot batchOfSlot keeps the in-flight result with its original batch if
// that batch still has another outstanding member after takeover.
test('partial takeover keeps the old batch’s remaining obligation and result separate', async t => {
  const f = fixture(t);
  f.post('Check the build.');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  const first = await f.delegate(chief, 'initial', [f.writer.id, f.tester.id], 'Inspect the original build.');
  assert.equal(first.error, false, first.text);
  await tick();
  const writer = f.session(f.writer.id);
  const tester = f.session(f.tester.id);
  writer.init();
  tester.init();
  const next = await f.delegate(chief, 'second', [f.writer.id, f.reviewer.id], 'Inspect the archived build.');
  assert.equal(next.error, false, next.text);
  await tick();
  const reviewer = f.session(f.reviewer.id);
  reviewer.init();
  finish(chief, 'I requested both checks.');
  finish(writer, 'Writer inspected the original build.');
  await tick();
  assert.equal(chief.sent.length, 1, 'Tester is still owed by the original batch');
  assert.equal(writer.sent.length, 2);
  finish(tester, 'Tester verified the original build.');
  await tick();
  assert.equal(chief.sent.length, 2);
  assert.equal(occurrences(chief.sent[1].text, 'Writer inspected the original build.'), 1);
  assert.equal(occurrences(chief.sent[1].text, 'Tester verified the original build.'), 1);
  finish(chief, 'Original verified.', 'original-summary');
  finish(reviewer, 'Reviewer verified the archive.');
  await tick();
  assert.equal(chief.sent.length, 2, 'the separate archive check is not complete');
  finish(writer, 'Writer inspected the archived build.', 'archived-answer');
  await tick();
  assert.equal(chief.sent.length, 3);
  const summary = chief.sent[2].text;
  assert.equal(occurrences(summary, 'Writer inspected the archived build.'), 1);
  assert.equal(occurrences(summary, 'Reviewer verified the archive.'), 1);
  assert.ok(!summary.includes('the original build'));
  finish(chief, 'Archive verified.', 'archive-summary');
  await tick();
  assert.equal(f.read().round?.status, 'done');
  assert.deepEqual(f.read().events.filter(row => row.kind === 'summary').map(row => row.text), ['Original verified.', 'Archive verified.']);
});

// DS-Bot L2384: each caller's turn and result remain separate even with the
// same operation ID, the same callee, and multiple callers waiting on that callee.
test('three distinct callers of Writer each receive only their own result', async t => {
  const f = fixture(t);
  f.post('@Chief @Tester @Reviewer Each arrange a check with Writer.');
  await tick();
  const jobs = [f.chief, f.tester, f.reviewer].map((bot, i) => ({ caller: f.session(bot.id),
    brief: `Check artifact ${i + 1}.`, result: `ARTIFACT-${i + 1} verified.` }));
  for (const job of jobs) {
    job.caller.init();
    const receipt = await f.delegate(job.caller, 'writer-check', [f.writer.id], job.brief);
    assert.equal(receipt.error, false, receipt.text);
  }
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  assert.equal(f.read().round?.slots.filter(slot => slot.status === 'speaking').length, 4);
  assert.equal(f.read().round?.slots.filter(slot => slot.id === f.writer.id && slot.status === 'waiting').length, 2);
  for (const [i, job] of jobs.entries()) finish(job.caller, `Arranged check ${i + 1}.`);
  for (const [i, job] of jobs.entries()) {
    await tick();
    assert.equal(writer.sent.length, i + 1);
    assert.equal(occurrences(writer.sent[i].text, job.brief), 1);
    toolStep(writer, `artifact-tool-${i}`);
    finish(writer, job.result, `artifact-answer-${i}`);
    await tick();
    assert.equal(job.caller.sent.length, 2);
    assert.equal(occurrences(job.caller.sent[1].text, job.result), 1);
    for (const other of jobs.filter(other => other !== job)) assert.ok(!job.caller.sent[1].text.includes(other.result));
    for (const other of jobs.slice(i + 1)) assert.equal(other.caller.sent.length, 1);
    finish(job.caller, `Received ${job.result}`, 'summary');
  }
  await tick();
  assert.equal(writer.sent.length, 3);
  assert.equal(f.read().round?.status, 'done');
  assert.deepEqual(f.read().events.filter(row => row.kind === 'summary').map(row => row.text), jobs.map(job => `Received ${job.result}`));
});

// DS-Bot callIn replaces a waiting slot in place. Keep both receipts but only
// the replacement brief and original delivery ID across a real store reopen.
test('a second operation replaces an unsent slot in place and survives reopen', async t => {
  const f = fixture(t);
  f.post('Check the build.');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  f.setOtherActive(4);
  const first = await f.delegate(chief, 'original', [f.writer.id], 'Read the live log.');
  assert.equal(first.error, false, first.text);
  const waiting = f.read().round?.slots.find(slot => slot.id === f.writer.id);
  assert.equal(waiting?.status, 'waiting');
  const brief = 'Read the archived log instead.';
  const second = await f.delegate(chief, 'replacement', [f.writer.id], brief);
  assert.equal(second.error, false, second.text);
  const accepted = f.book();
  f.openGroups(); // Discard the store cache without invalidating the speaking origin.
  assert.deepEqual(f.book(), accepted);
  assert.deepEqual(await f.delegate(chief, 'original', [f.writer.id], 'Read the live log.'), first);
  assert.deepEqual(await f.delegate(chief, 'replacement', [f.writer.id], brief), second);
  assert.equal((await f.delegate(chief, 'replacement', [f.writer.id], 'Use a different log.')).error, true);
  assert.deepEqual(f.book(), accepted);
  assert.deepEqual(f.read().round?.slots.filter(slot => slot.id === f.writer.id).map(slot => [slot.callId, slot.note, slot.status]),
    [[waiting?.callId, brief, 'waiting']]);
  assert.equal(f.getSession(f.writer.id), undefined);
  finish(chief, 'Waiting for the archive.');
  await tick();
  await f.restart();
  assert.deepEqual(f.book().batches, accepted.batches);
  assert.equal(f.getSession(f.writer.id), undefined);
  assert.equal(f.getSession(f.chief.id), undefined);
  f.setOtherActive(0);
  await tick();
  const writer = f.session(f.writer.id);
  assert.equal(f.read().round?.slots.find(slot => slot.id === f.writer.id)?.callId, waiting?.callId);
  assert.equal(writer.sent.length, 1);
  assert.equal(occurrences(writer.sent[0].text, brief), 1);
  assert.ok(!writer.sent[0].text.includes('Read the live log.'));
  writer.init();
  finish(writer, 'The archive is complete.');
  await tick();
  const summary = f.session(f.chief.id);
  assert.equal(summary.sent.length, 1);
  assert.equal(occurrences(summary.sent[0].text, 'The archive is complete.'), 1);
  summary.init();
  finish(summary, 'Archive verified.');
  await tick();
  await f.restart();
  assert.equal(f.getSession(f.chief.id), undefined);
  assert.equal(f.getSession(f.writer.id), undefined);
  assert.deepEqual(f.read().events.filter(row => row.kind === 'summary').map(row => row.text), ['Archive verified.']);
});

for (const extra of [false, true]) {
  test(`no new delegation data is saved when ${extra ? 'the protection rejects it' : 'no protection is provided'}`, async t => {
    let checked = 0;
    const f = fixture(t, { extra, guard: () => { checked++; throw new Error('Old supervisor'); } });
    f.post('Check the build.');
    await tick();
    const chief = f.session(f.chief.id);
    chief.init();
    f.setOtherActive(4);
    const first = await f.delegate(chief, 'legacy-first', [f.writer.id], 'Read the live log.');
    assert.equal(first.error, false, first.text);
    const accepted = f.book();
    const rejected = await f.delegate(chief, 'unsafe-second', [f.writer.id], 'Do not save this.');
    assert.equal(rejected.error, true);
    assert.equal(checked, extra ? 1 : 0);
    assert.deepEqual(await f.delegate(chief, 'legacy-first', [f.writer.id], 'Read the live log.'), first);
    assert.deepEqual(f.book(), accepted);
    assert.equal(f.getSession(f.writer.id), undefined);
    finish(chief, 'Waiting for the log.');
    await tick();
    await f.restart();
    assert.deepEqual(f.book().batches, accepted.batches);
  });
}

test('additional delegation reserves summary slots within the round limit', async t => {
  const f = fixture(t);
  f.post('Check the artifacts.');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  // 1 caller + 16 child calls + 15 reserved summaries = 32.
  for (let i = 0; i < 15; i++) {
    const targets = i === 0 ? [f.writer.id, f.tester.id] : [f.writer.id];
    const accepted = await f.delegate(chief, `check-${i}`, targets, `Inspect artifact ${i}.`);
    assert.equal(accepted.error, false, accepted.text);
    await tick();
    for (const id of targets) {
      const child = f.session(id);
      if (i === 0) child.init();
      finish(child, `Artifact ${i} verified by ${id}.`, `check-result-${i}`);
    }
    await tick();
  }
  const full = f.book();
  assert.equal(full.round?.slots.length, 17);
  assert.equal(full.batches.length, 15);
  assert.equal(full.batches.every(batch => !batch.summary && batch.pending.length === 0 && batch.results.length > 0), true);
  const overflow = await f.delegate(chief, 'check-overflow', [f.writer.id], 'This would exceed capacity.');
  assert.equal(overflow.error, true);
  assert.match(overflow.text, /delegation limit/);
  assert.deepEqual(f.book(), full);
  assert.equal(f.session(f.writer.id).sent.length, 15);
  f.setOtherActive(4);
  finish(chief, 'Collect the results.');
  await tick();
  const combined = f.book();
  const summaries = combined.round?.slots.filter(slot => slot.summary);
  assert.equal(summaries?.length, 1, 'ready work can share one unsent wake');
  assert.equal(summaries?.[0].status, 'waiting');
  assert.deepEqual([...new Set(combined.batches.map(batch => batch.summary))], [summaries?.[0].callId]);
  await f.restart();
  assert.deepEqual(f.book().batches, combined.batches);
  assert.equal(f.getSession(f.chief.id), undefined);
  f.setOtherActive(0);
  await tick();
  const wake = f.session(f.chief.id);
  assert.equal(wake.sent.length, 1);
  const results = combined.events.filter(row => row.kind === 'result' && row.memberId !== f.chief.id);
  assert.equal(results.length, 16);
  for (const result of results) assert.equal(occurrences(wake.sent[0].text, String(result.text)), 1);
  wake.init();
  finish(wake, 'All artifacts verified.');
  await tick();
  assert.equal(f.read().round?.status, 'done');
  assert.deepEqual(f.read().events.filter(row => row.kind === 'summary').map(row => row.text), ['All artifacts verified.']);
});

test('additional delegation cannot call an ancestor or exceed delegation depth', async t => {
  const f = fixture(t);
  f.post('Inspect the build.');
  await tick();
  const ids = [f.chief.id, f.writer.id, f.tester.id, f.reviewer.id, f.auditor.id];
  for (let i = 0; i < 3; i++) {
    const caller = f.session(ids[i]);
    caller.init();
    const accepted = await f.delegate(caller, 'chain', [ids[i + 1]], `Review level ${i + 1}.`);
    assert.equal(accepted.error, false, accepted.text);
    await tick();
  }
  const reviewer = f.session(f.reviewer.id);
  reviewer.init();
  const before = f.book();
  for (const [caller, target] of [[f.session(f.writer.id), f.chief.id], [reviewer, f.auditor.id]] as const) {
    const rejected = await f.delegate(caller, 'out-of-bounds', [target], 'Do not start this call.');
    assert.equal(rejected.error, true);
    assert.match(rejected.text, /delegation limit/);
    assert.deepEqual(f.book(), before);
  }
  assert.equal(f.getSession(f.auditor.id), undefined);
  assert.equal(f.session(f.chief.id).sent.length, 1);
  await f.rpc('stop');
});

// DS-Bot L1258 and L1320: each completed @ step is visible before turn end,
// including a repeated line; the named peer is called only once in that turn.
test('speaking members publish @ steps immediately and name a peer only once per turn', async t => {
  const f = fixture(t, { speech: true });
  f.post('@Writer 整理文档');
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  const openingRound = f.read().round?.id;
  assert.ok(openingRound);
  const say = '收到，我先看看 docs/ 的结构。@Tester 你等下帮我验一下';
  toolStep(writer, 'step-one', say, 'list_bots');
  await tick();
  const source = f.threadEvents(writer);
  assert.ok(source.some(row => row.type === 'assistant.text' && row.narration && row.text === say));
  assert.ok(!source.some(row => row.type === 'turn.completed'));
  const live = f.read();
  const lines = () => f.read().events.filter(row => row.memberId === f.writer.id && row.text === say);
  assert.deepEqual(lines().map(row => row.roundId), [openingRound], 'show the step before Writer finishes');
  assert.deepEqual(live.round?.slots.filter(slot => slot.status === 'speaking').map(slot => slot.id).sort(),
    [f.writer.id, f.tester.id].sort());
  const tester = f.session(f.tester.id);
  assert.equal(occurrences(tester.sent[0].text, `Writer: ${say}`), 1);
  assert.equal(f.getSession(f.chief.id), undefined);
  tester.init();

  toolStep(writer, 'step-two', say, 'list_bots');
  await tick();
  assert.deepEqual(lines().map(row => row.roundId), [openingRound, openingRound]);
  finish(tester, '验过了。');
  await tick();
  finish(writer, '整理好了。');
  await tick();
  assert.deepEqual(f.read().events.filter(row => [f.writer.id, f.tester.id].includes(String(row.memberId)) &&
    typeof row.text === 'string').map(row => [row.memberId, row.text]), [
    [f.writer.id, say], [f.writer.id, say], [f.tester.id, '验过了。'], [f.writer.id, '整理好了。'],
  ]);
  assert.equal(tester.sent.length, 1);
  assert.equal(f.read().round?.status, 'done', 'a team-tool-only exchange does not wake a summary');
});

// DS-Bot L1283: coalesce ordinary status lines, flush at 30 seconds, and
// reset the previous-line comparison per turn. Closing text joins held lines.
test('Group steps throttle ordinary status lines and combine held text with the final', async t => {
  const f = fixture(t, { speech: true });
  f.post('@Writer 整理文档');
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  const lines = () => f.read().events.filter(row => row.memberId === f.writer.id && typeof row.text === 'string').map(row => row.text);
  toolStep(writer, 'first', '**Writer**：...');
  toolStep(writer, 'repeat', '...');
  toolStep(writer, 'different', '…');
  f.advanceTime(29_999);
  assert.deepEqual(lines(), ['...']);
  f.advanceTime(1);
  assert.deepEqual(lines(), ['...', '…']);
  toolStep(writer, 'held', 'buy rice');
  f.openGroups();
  finish(writer, '...');
  await tick();
  assert.deepEqual(lines(), ['...', '…', 'buy rice\n\n...']);
  f.advanceTime(30_000);
  assert.deepEqual(lines(), ['...', '…', 'buy rice\n\n...']);
  f.post('@Writer 再看一眼', 'next');
  await tick();
  toolStep(writer, 'new-turn', '...');
  finish(writer, '好了。', 'new-final');
  await tick();
  assert.deepEqual(lines(), ['...', '…', 'buy rice\n\n...', '...', '好了。']);
  f.post('@Tester 看一下', 'other-speaker');
  await tick();
  const tester = f.session(f.tester.id);
  tester.init();
  toolStep(tester, 'different-speaker', '...');
  finish(tester, '看过了。');
  await tick();
  assert.deepEqual(f.read().events.filter(row => row.memberId === f.tester.id).map(row => row.text), ['...', '看过了。']);
});

// DS-Bot L1409, L1381/L1395: an already shown turn is a posted reply, not
// a pass; a final that echoes the latest step is not a new Group row.
for (const final of [undefined, '我看一下。', '[PASS]']) {
  test(`Group steps count as posted without a new closing line (${final ?? 'no final'})`, async t => {
    const f = fixture(t, { speech: true });
    f.post('@Writer 看一下');
    await tick();
    const writer = f.session(f.writer.id);
    writer.init();
    toolStep(writer, 'opening', '我看一下。', 'list_bots');
    if (final !== undefined) writer.text('answer', final);
    writer.result();
    await tick();
    const view = f.read();
    assert.equal(view.round?.status, 'done');
    assert.equal(view.round?.slots.find(slot => slot.id === f.writer.id)?.status, 'done');
    assert.deepEqual(view.events.filter(row => row.memberId === f.writer.id && typeof row.text === 'string').map(row => row.text), ['我看一下。']);
    assert.ok(view.events.some(row => row.memberId === f.writer.id && row.outcome === 'done' && row.posted === true));
  });
}

test('Group steps use committed own events, reject replay across Groups and owners, and respect capacity', async t => {
  const f = fixture(t, { speech: true });
  const other = f.create('Other Group');
  f.post('@Writer Arrange a check.');
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  f.setOtherActive(3);
  const before = f.book();
  writer.delta('uncommitted', '@Tester should not start');
  assert.deepEqual(f.book(), before);
  assert.equal(f.ingest(writer, f.threadEvents(writer).at(-1)!.seq + 1, 'assistant.text'), false);
  toolStep(writer, 'committed', '@Tester Check the index.');
  await tick();
  const source = f.threadEvents(writer).find(row => row.type === 'assistant.text' && row.itemId === 'committed-text');
  assert.ok(source);
  assert.equal(f.read().round?.slots.find(slot => slot.id === f.tester.id)?.status, 'waiting');
  assert.equal(f.getSession(f.tester.id), undefined);
  const accepted = f.book();
  f.openGroups();
  assert.equal(f.ingest(writer, source.seq, 'assistant.text'), false);
  assert.equal(f.ingest(writer, source.seq, 'assistant.text', other.id), false);
  f.setSpeechOwner(false);
  toolStep(writer, 'old-owner', '@Auditor old owner');
  f.setSpeechOwner(true);
  assert.deepEqual(f.book(), accepted);
  f.setOtherActive(0);
  await tick();
  assert.equal(f.session(f.tester.id).sent.length, 1);
  assert.equal(f.getSession(f.auditor.id), undefined);
  await f.rpc('stop');
  const stopped = f.book();
  assert.equal(f.ingest(writer, source.seq, 'assistant.text'), false);
  f.advanceTime(30_000);
  assert.deepEqual(f.book(), stopped);
});

test('the original first look and unread window use the offer’s sequence before new arrivals', () => {
  const log: GroupHistoryLine[] = Array.from({ length: 75 }, (_, index) => ({
    seq: index + 1, botId: index % 3 === 0 ? 'speaker' : 'peer',
  }));
  const first = groupHistoryFor(log, 'speaker', undefined, 65, 70);
  assert.deepEqual([...first.earlier, ...first.current].map(row => row.seq), [59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70]);
  assert.ok(first.earlier.some(row => row.botId === 'speaker'), 'first look takes the original last twelve');
  const later = groupHistoryFor(log, 'speaker', 20, 65, 70);
  assert.equal(later.earlier.length, 8);
  assert.deepEqual(later.current.map(row => row.seq), [65, 66, 68, 69]);
  assert.ok([...later.earlier, ...later.current].every(row => row.botId !== 'speaker' && row.seq <= 70));
});

test('a second owner post joins a running round without starting the same member twice', async t => {
  const f = fixture(t, { reading: true });
  f.post('@Writer Check the first title.');
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  const round = f.read().round?.id;
  assert.ok(round);
  f.post('@Tester Check attachments while Writer works.', 'another');
  f.post('@Tester Check attachments while Writer works.', 'another');
  await tick();
  const tester = f.session(f.tester.id);
  assert.equal(f.read().round?.id, round);
  assert.equal(f.read().queued, 0);
  assert.equal(tester.sent.length, 1);
  assert.equal(occurrences(tester.sent[0].text, 'Check attachments while Writer works.'), 1);
  assert.equal(writer.sent.length, 1);
});

test('an owner post received during the final summary starts the next round', async t => {
  const f = fixture(t, { reading: true });
  f.post('@Chief Open the review.');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  const first = f.read().round?.id;
  const accepted = await f.delegate(chief, 'proofread-title', [f.writer.id], 'Proofread the opening title.');
  assert.equal(accepted.error, false, accepted.text);
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  finish(chief, 'I will collate the review.');
  await tick();
  finish(writer, 'The title needs one shorter word.');
  await tick();
  assert.equal(f.read().round?.status, 'finalizing');
  f.post('@Tester Review the final changes.', 'after-summary');
  f.post('@Chief Start a separate review.', 'third-round');
  await tick();
  assert.equal(f.read().round?.id, first);
  assert.equal(f.read().queued, 2);
  assert.equal(f.getSession(f.tester.id), undefined);
  finish(f.session(f.chief.id), 'Here is the summary.');
  await tick();
  assert.notEqual(f.read().round?.id, first);
  const tester = f.session(f.tester.id);
  const prompt = tester.sent[0].text;
  assert.match(prompt, /Review the final changes/);
  assert.match(prompt, /Earlier in the group, before this round \(context only\):[^]*Here is the summary\./);
  assert.doesNotMatch(prompt, /This round so far[^]*Here is the summary\.|Start a separate review/);
});

test('a completed delegated call hands its intermediate result back even without a closing reply', async t => {
  const f = fixture(t, { speech: true, reading: true });
  f.post('@Chief Check the editorial draft.');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  const accepted = await f.delegate(chief, 'check-titles', [f.writer.id], 'Check the titles in the draft.');
  assert.equal(accepted.error, false, accepted.text);
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  const answer = 'The three titles fit.';
  toolStep(writer, 'reading-titles', answer);
  await tick();
  finish(chief, 'I will wait for the titles.');
  await tick();
  finish(writer, '[PASS]');
  await tick();
  const recap = f.session(f.chief.id).sent.at(-1)?.text ?? '';
  assert.equal(occurrences(recap, answer), 1);
  assert.equal(f.read().events.filter(row => row.memberId === f.writer.id && row.text === answer).length, 1);
});

// DS-Bot unseenLines / roomTurn: after a delivery lands, the next prompt omits
// the member's own replies and lines it already saw, but includes later peer lines.
test('each Group member sees earlier unread lines once, across rounds and reopen', async t => {
  const f = fixture(t, { reading: true });
  const firstLine = 'Writer first reports a missing index.';
  const ownLine = 'Tester has checked the index.';
  const newLine = 'Chief later finds the missing checksum.';
  f.post('@Writer Inspect the index.');
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  finish(writer, firstLine);
  await tick();
  f.post('@Tester Check the index.', 'tester-first');
  await tick();
  const tester = f.session(f.tester.id);
  tester.init();
  assert.equal(occurrences(tester.sent[0].text, `Writer: ${firstLine}`), 1);
  f.acknowledge(tester, 'another input');
  await tick();
  assert.equal(f.book().seen?.[f.tester.id], undefined);
  f.acknowledge(tester);
  await tick();
  assert.ok(f.book().seen?.[f.tester.id]?.through);
  assert.equal(f.read().round?.slots.some(slot => 'reading' in slot), false);
  assert.equal('seen' in f.read(), false);
  finish(tester, ownLine);
  await tick();
  f.post('@Chief Inspect the checksum.', 'chief-post');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  finish(chief, newLine);
  await tick();
  await f.restart();
  f.post('@Tester Confirm the checksum.', 'tester-second');
  await tick();
  const prompt = f.session(f.tester.id).sent[0].text;
  assert.equal(occurrences(prompt, `Chief: ${newLine}`), 1);
  assert.ok(!prompt.includes(firstLine));
  assert.ok(!prompt.includes(ownLine));
});

test('a completed Group turn without an adapter receipt leaves earlier lines unread', async t => {
  const f = fixture(t, { reading: true });
  f.post('@Writer Check the first title.');
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  finish(writer, 'Writer kept a line for the reviewer.');
  await tick();
  f.post('@Tester Look at that title.', 'first-try');
  await tick();
  const tester = f.session(f.tester.id);
  tester.init();
  assert.match(tester.sent[0].text, /Writer kept a line for the reviewer/);
  finish(tester, 'Done');
  await tick();
  assert.equal(f.book().seen?.[f.tester.id], undefined);
  await f.restart();
  f.post('@Tester Look at the next title.', 'second-try');
  await tick();
  assert.match(f.session(f.tester.id).sent[0].text, /Writer kept a line for the reviewer/);
});

test('a saved input receipt advances the same reading window when the Group is reopened', async t => {
  const f = fixture(t, { reading: true });
  f.post('@Writer Check the first title.');
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  finish(writer, 'Writer passed along the first title.');
  await tick();
  f.post('@Tester Look at that title.', 'first-try');
  await tick();
  const tester = f.session(f.tester.id);
  tester.init();
  const offered = f.book().round?.slots.find(slot => slot.id === f.tester.id)?.reading?.through;
  assert.ok(offered);
  const unavailable = t.mock.method(f.groupStore(), 'change', () => { throw new Error('Group file unavailable'); });
  f.acknowledge(tester);
  await tick();
  assert.ok(f.receipt(tester));
  assert.equal(f.book().seen?.[f.tester.id], undefined);
  await f.restart();
  unavailable.mock.restore();
  assert.equal(f.book().seen?.[f.tester.id]?.through, offered);
  f.post('@Tester Look at the next title.', 'second-try');
  await tick();
  const next = f.session(f.tester.id);
  assert.equal(next.sent.length, 1);
  assert.doesNotMatch(next.sent[0].text, /Writer passed along the first title/);
});

// DS-Bot L2260/L2289/L2489: the summary gets each completed child result once,
// oldest first, and actual full text, not the group row's truncated preview.
test('the summary receives full child text exactly once even when the Group row is a preview', async t => {
  const f = fixture(t);
  const full = `TESTER-START：${'长'.repeat(5000)}：TESTER-END`;
  const writerResult = 'WRITER-RESULT：日志已核对。';
  f.post('排查一下构建');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  const batch = await f.delegate(chief, 'long-batch', [f.writer.id, f.tester.id], 'Read the log and run the tests');
  assert.equal(batch.error, false, batch.text);
  await tick();
  const writer = f.session(f.writer.id);
  const tester = f.session(f.tester.id);
  writer.init();
  tester.init();
  toolStep(tester, 'tool-tests');
  finish(chief, 'Waiting for the checks.');
  finish(tester, full);
  await tick();
  const testerRow = f.read().events.find(row => row.kind === 'result' && row.memberId === f.tester.id);
  assert.ok(testerRow);
  assert.ok(typeof testerRow.text === 'string' && testerRow.text.startsWith('TESTER-START') && !testerRow.text.includes('TESTER-END'));
  assert.deepEqual(f.result(testerRow.seq), { text: full, whole: true });
  assert.equal(chief.sent.length, 1, 'the other member has not finished');

  toolStep(writer, 'tool-log');
  finish(writer, writerResult);
  await tick();
  assert.equal(chief.sent.length, 2);
  const prompt = chief.sent[1].text;
  assert.equal(occurrences(prompt, 'TESTER-START'), 1, 'one reference to Tester’s result');
  assert.equal(occurrences(prompt, full), 1, 'the summary must receive the end beyond the preview');
  assert.equal(occurrences(prompt, writerResult), 1);
  assert.ok(prompt.indexOf(full) < prompt.indexOf(writerResult));
  finish(chief, 'Both checks are complete.', 'summary');
  await tick();
  await f.restart();
  const reopened = f.read();
  assert.equal(reopened.round?.status, 'done');
  assert.deepEqual(reopened.events.filter(row => row.kind === 'summary').map(row => row.text), ['Both checks are complete.']);
  assert.equal(f.getSession(f.chief.id), undefined, 'no second summary opened on restart');
  assert.deepEqual(f.result(testerRow.seq), { text: full, whole: true });
});

// DS-Bot L1101: stop the round and its pending calls without stopping work
// elsewhere or letting a late completion wake the stopped caller.
test('stopping a Group keeps finished work but prevents pending and late work from waking it after restart', async t => {
  const f = fixture(t);
  const other = f.create('Independent');
  f.post('Check the build.');
  f.post('@Chief Keep working here.', 'other-post', other.id);
  await tick();
  const chief = f.session(f.chief.id);
  const separate = f.session(f.chief.id, other.id);
  chief.init();
  separate.init();
  const batch = await f.delegate(chief, 'stop-batch', [f.tester.id, f.writer.id], 'Check the log and tests');
  assert.equal(batch.error, false, batch.text);
  await tick();
  const tester = f.session(f.tester.id);
  const writer = f.session(f.writer.id);
  tester.init();
  writer.init();
  toolStep(tester, 'tests');
  finish(tester, 'Completed tests before the stop.');
  await tick();
  const complete = f.read().events.find(row => row.kind === 'result' && row.memberId === f.tester.id);
  assert.ok(complete);
  const stoppedRound = f.read().round?.id;
  assert.ok(stoppedRound);
  const extra = await f.delegate(chief, 'stop-follow-up', [f.writer.id], 'Read the archived log as well.');
  assert.equal(extra.error, false, extra.text);
  const followUp = f.read().round?.slots.findLast(slot => slot.id === f.writer.id);
  assert.equal(followUp?.status, 'waiting');
  assert.equal(writer.sent.length, 1);

  await f.rpc('stop');
  assert.equal(chief.killed, true);
  assert.equal(writer.killed, true);
  assert.equal(separate.killed, false);
  finish(writer, 'A late result must not appear.');
  finish(separate, 'Independent work finished.');
  await tick();
  await f.restart();
  const stopped = f.read();
  assert.equal(stopped.frozen, true);
  assert.equal(stopped.round?.status, 'stopped');
  assert.equal(stopped.round.slots.some(slot => slot.status === 'waiting' || slot.status === 'speaking'), false);
  assert.equal(stopped.round.slots.find(slot => slot.callId === followUp?.callId)?.status, 'stopped');
  assert.deepEqual(stopped.events.filter(row => row.kind === 'result' || row.kind === 'summary'), [complete]);
  assert.deepEqual(f.result(complete.seq), { text: 'Completed tests before the stop.', whole: true });
  assert.equal(f.getSession(f.chief.id), undefined);
  assert.equal(f.getSession(f.writer.id), undefined);
  assert.deepEqual(f.read(other.id).events.filter(row => row.kind === 'result').map(row => row.text), ['Independent work finished.']);

  f.rpc('resume');
  f.post('@Chief Start a new check.', 'after-stop');
  await tick();
  assert.notEqual(f.read().round?.id, stoppedRound);
  const resumed = f.session(f.chief.id);
  assert.equal(resumed.sent.length, 1);
  assert.ok(resumed.sent[0].text.includes('Start a new check.'));
  assert.equal(f.getSession(f.writer.id), undefined);
  assert.deepEqual(f.read().events.filter(row => row.roundId === stoppedRound && (row.kind === 'result' || row.kind === 'summary')), [complete]);
});

// DS-Bot L2067: stopping before the pending call runs must not leave work
// that starts when capacity becomes available or when the user resumes.
test('stopping before admission does not deliver the waiting batch after capacity returns', async t => {
  const f = fixture(t);
  f.post('Check the build.');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  f.setOtherActive(4);
  const batch = await f.delegate(chief, 'stop-waiting-batch', [f.writer.id], 'Read the log');
  assert.equal(batch.error, false, batch.text);
  await tick();
  assert.equal(f.read().round?.slots.find(slot => slot.id === f.writer.id)?.status, 'waiting');
  assert.equal(f.getSession(f.writer.id), undefined);
  await f.rpc('stop');
  f.setOtherActive(0);
  await f.restart();
  f.rpc('resume');
  await tick();
  assert.equal(f.read().round?.slots.find(slot => slot.id === f.writer.id)?.status, 'stopped');
  assert.equal(f.read().round?.status, 'stopped');
  assert.equal(Boolean(f.getSession(f.writer.id)), false);
  assert.equal(Boolean(f.getSession(f.chief.id)), false);
  assert.equal(f.read().events.some(row => row.kind === 'summary'), false);
});

// DS-Bot L2727/L2745: after restart an interrupted member that has no queued
// pick-up is no longer owed; wake only if actual work finished before restart.
for (const completedChild of [true, false]) {
  test(`restart with an interrupted batch ${completedChild ? 'wakes once with the completed child' : 'does not wake when nobody finished'}`, async t => {
    const f = fixture(t);
    f.post('Check the build.');
    await tick();
    const chief = f.session(f.chief.id);
    chief.init();
    const members = completedChild ? [f.writer.id, f.tester.id] : [f.writer.id];
    const batch = await f.delegate(chief, 'restart-batch', members, 'Verify the build');
    assert.equal(batch.error, false, batch.text);
    await tick();
    const writer = f.session(f.writer.id);
    writer.init();
    toolStep(writer, 'log');
    finish(chief, 'I asked for the build checks.');
    const answer = 'TESTER-RESULT：测试全过。';
    if (completedChild) {
      const tester = f.session(f.tester.id);
      tester.init();
      toolStep(tester, 'tests');
      finish(tester, answer);
    }
    await tick();
    assert.equal(f.read().round?.slots.find(slot => slot.id === f.writer.id)?.status, 'speaking');
    const completed = f.read().events.filter(row => row.kind === 'result' && row.memberId === f.tester.id);
    assert.deepEqual(completed.map(row => row.text), completedChild ? [answer] : []);
    assert.equal(chief.sent.length, 1);

    await f.restart();
    const after = f.read();
    assert.equal(f.getSession(f.writer.id), undefined, 'no delivery remained queued for the interrupted call');
    assert.equal(after.round?.slots.some(slot => slot.id === f.writer.id && (slot.status === 'waiting' || slot.status === 'speaking')), false);
    if (completedChild) {
      const wake = f.session(f.chief.id);
      assert.equal(wake.sent.length, 1);
      assert.equal(occurrences(wake.sent[0].text, answer), 1);
      wake.init();
      finish(wake, 'The test result is confirmed.');
      await tick();
      assert.deepEqual(f.read().events.filter(row => row.kind === 'summary').map(row => row.text), ['The test result is confirmed.']);
    } else {
      assert.deepEqual(f.getSession(f.chief.id)?.sent.map(input => input.text) ?? [], [], 'do not wake the caller on an interruption alone');
      assert.equal(after.round?.slots.some(slot => slot.summary), false);
      assert.equal(after.events.some(row => row.kind === 'summary'), false);
    }
    assert.equal(f.read().round?.status, 'done');
    await f.restart();
    assert.equal(f.getSession(f.chief.id), undefined);
    assert.deepEqual(f.read().events.filter(row => row.kind === 'result' && row.memberId === f.tester.id), completed);
  });
}

// DS-Bot L2876: a pending pick-up is still owed after restart; capacity turning
// available later admits it with the same call ID before any summary.
test('restart preserves a capacity-held member, its brief and the wake barrier', async t => {
  const f = fixture(t);
  f.post('Check the build.');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  f.setOtherActive(2); // Only two Group slots, including the caller's.
  const brief = 'Check the log and test output';
  const batch = await f.delegate(chief, 'queued-batch', [f.tester.id, f.writer.id], brief);
  assert.equal(batch.error, false, batch.text);
  await tick();
  const tester = f.session(f.tester.id);
  tester.init();
  toolStep(tester, 'tests');
  const answer = 'Tests were already completed.';
  // Keep Writer waiting even after Chief and Tester finish.
  f.setOtherActive(4);
  finish(chief, 'Waiting for the checks.');
  finish(tester, answer);
  await tick();
  const waiting = f.read().round?.slots.find(slot => slot.id === f.writer.id);
  assert.equal(waiting?.status, 'waiting');
  assert.equal(f.read().round?.slots.some(slot => slot.summary), false);

  await f.restart();
  assert.deepEqual(f.read().round?.slots.find(slot => slot.id === f.writer.id), waiting);
  assert.equal(f.getSession(f.writer.id), undefined);
  assert.equal(f.getSession(f.chief.id), undefined);
  f.setOtherActive(0);
  await tick();
  const writer = f.session(f.writer.id);
  assert.equal(f.read().round?.slots.find(slot => slot.id === f.writer.id)?.callId, waiting?.callId);
  assert.equal(writer.sent.length, 1);
  assert.ok(writer.sent[0].text.includes(brief));
  assert.equal(f.getSession(f.chief.id), undefined);
  writer.init();
  toolStep(writer, 'log');
  finish(writer, 'The build log was also checked.');
  await tick();
  const wake = f.session(f.chief.id);
  assert.equal(wake.sent.length, 1);
  assert.equal(occurrences(wake.sent[0].text, answer), 1);
  assert.equal(occurrences(wake.sent[0].text, 'The build log was also checked.'), 1);
  wake.init();
  finish(wake, 'Both build checks are complete.');
  await tick();
  assert.deepEqual(f.read().events.filter(row => row.kind === 'summary').map(row => row.text), ['Both build checks are complete.']);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { GroupStore, readGroupBook } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

const at = '2026-11-27T00:00:00Z';

function savedGroup() {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const writer = repo.create({ name: 'Writer' });
  const chief = repo.create({ name: 'Chief' });
  const tester = repo.create({ name: 'Tester' });
  const draft = { title: 'Ops', teamId: repo.workspaceId(), memberIds: [writer.id, chief.id, tester.id], adminId: chief.id, ceiling: 'plan' as const };
  const log: string[] = [];
  const open = (protectOptionalAdmin?: () => true) => new GroupStore(root, repo, () => {}, (path, body, mode) => {
    log.push('write');
    atomicWriteFileSync(path, body, mode);
  }, protectOptionalAdmin);
  const openProtected = () => open(() => { log.push('protect'); return true; });
  const legacy = open();
  const group = legacy.create(draft);
  const bookFile = join(root, 'groups', `${group.id}.jsonl`);
  const disk = () => readFileSync(bookFile, 'utf8');
  return { home, repo, writer, chief, tester, draft, legacy, group, bookFile, disk, log, open, openProtected };
}

test('creation and old Group books require a UUID; only a guarded update can save null', () => {
  const f = savedGroup();
  const before = f.legacy.update(f.group.id, f.group.revision, { mode: 'everyone' });
  const { id, revision } = before;
  const old = f.disk();
  assert.equal(readGroupBook(id, old).group.adminId, f.chief.id);
  for (const adminId of [undefined, 'corrupt']) {
    const row = JSON.parse(old);
    row.state.group.adminId = adminId;
    assert.throws(() => readGroupBook(id, `${JSON.stringify(row)}\n`), /adminId/);
  }
  for (const adminId of [undefined, null]) {
    assert.throws(() => f.legacy.create({ ...f.draft, adminId } as unknown as typeof f.draft), /adminId/);
  }
  f.log.length = 0;
  assert.throws(() => f.legacy.update(id, revision, { adminId: null }), /updated.*supervisor/i);
  assert.throws(() => f.legacy.update(id, revision, { memberIds: [f.writer.id] }), /updated.*supervisor/i);
  assert.throws(() => f.legacy.change(id, book => { book.group.adminId = null; }), /updated.*supervisor/i);
  const refused = f.open(() => { throw new Error('Format protection refused'); });
  assert.throws(() => refused.update(id, revision, { adminId: null }), /Format protection refused/);
  assert.equal(refused.get(id).group.adminId, f.chief.id);
  assert.deepEqual(f.log, []);
  assert.equal(f.disk(), old);

  const store = f.openProtected();
  const unset = store.update(id, revision, { adminId: null });
  assert.deepEqual(unset, { ...before, adminId: null, revision: revision + 1 });
  assert.deepEqual(f.log, ['protect', 'write']);
  assert.equal(readGroupBook(id, f.disk()).group.adminId, null);
  const stored = f.disk();
  const unprotected = f.open();
  assert.throws(() => unprotected.post(id, 'unprotected', 'Should not be saved', at), /updated.*supervisor/i);
  assert.throws(() => unprotected.update(id, unset.revision, { adminId: f.writer.id }), /updated.*supervisor/i);
  assert.equal(f.disk(), stored);
  assert.throws(() => store.update(id, revision, { adminId: f.writer.id }), /Group changed/);
  assert.throws(() => store.update(id, unset.revision, { adminId: randomUUID() }), /admin from those members/);
  const reassigned = store.update(id, unset.revision, { adminId: f.tester.id });
  assert.deepEqual(f.open().get(id).group, { ...unset, adminId: f.tester.id, revision: reassigned.revision });
});

test('fixing an inconsistent saved admin UUID requires an explicit admin change', () => {
  const f = savedGroup();
  const { id, revision, memberIds } = f.group;
  const row = JSON.parse(f.disk());
  row.state.group.memberIds = [f.writer.id, f.tester.id];
  const inconsistent = `${JSON.stringify(row)}\n`;
  atomicWriteFileSync(f.bookFile, inconsistent, 0o600);
  const store = f.openProtected();
  assert.equal(store.get(id).group.adminId, f.chief.id);
  assert.throws(() => store.update(id, revision, { title: 'Renamed' }), /admin from those members/);
  assert.throws(() => store.update(id, revision, { memberIds }), /admin from those members/);
  assert.equal(f.disk(), inconsistent);
  assert.equal(store.update(id, revision, { adminId: f.writer.id }).adminId, f.writer.id);
});

test('unset changes new recipients, not saved posts or accepted rounds', () => {
  const f = savedGroup();
  const { id, revision, memberIds } = f.group;
  const store = f.openProtected();
  const first = store.post(id, 'first', 'Open', at);
  assert.deepEqual(first.calleeIds, [f.chief.id]);
  const round = store.startNext(id);
  const queued = store.post(id, 'second', 'Keep these accepted recipients', at);

  const unset = store.update(id, revision, { adminId: null });
  assert.deepEqual(store.get(id).round, round);
  assert.deepEqual(store.get(id).posts, [queued]);
  assert.deepEqual(store.post(id, 'second', queued.text, at), queued);

  const plain = store.post(id, 'plain', '次の依頼', at);
  assert.deepEqual([plain.calleeIds, plain.ordered], [memberIds, true]);
  const named = store.post(id, 'named', '@Tester and @Tester, not "@Writer"', at);
  assert.deepEqual([named.calleeIds, named.ordered], [[f.tester.id], false]);
  const everyone = store.post(id, 'all', '@all 次の依頼', at);
  assert.deepEqual([everyone.calleeIds, everyone.ordered], [memberIds, false]);

  const reopened = f.openProtected();
  reopened.update(id, unset.revision, { adminId: f.tester.id });
  assert.deepEqual(reopened.get(id).posts, [queued, plain, named, everyone]);
  assert.deepEqual(reopened.post(id, 'after', 'After reassigning', at).calleeIds, [f.tester.id]);
});

test('an ineligible saved admin routes plain posts in eligible saved order, without rewriting its UUID', () => {
  const f = savedGroup();
  f.repo.archive(f.chief.id, f.chief.revision, at);
  const { id } = f.group;
  const plain = f.legacy.post(id, 'plain', 'Next request', at);
  assert.deepEqual([plain.calleeIds, plain.ordered], [[f.writer.id, f.tester.id], true]);
  assert.equal(f.open().get(id).group.adminId, f.chief.id);

  // A role-only edit leaves the roster as saved. Only newly added or appointed
  // members have to pass the current eligibility checks.
  const store = f.openProtected();
  const unset = store.update(id, f.group.revision, { adminId: null });
  assert.deepEqual(unset.memberIds, f.group.memberIds);
  assert.throws(() => store.update(id, unset.revision, { adminId: f.chief.id }), /active non-Private/);
  const reassigned = store.update(id, unset.revision, { adminId: f.tester.id });
  assert.deepEqual(reassigned.memberIds, f.group.memberIds);
  const removed = store.update(id, reassigned.revision, { memberIds: [f.writer.id, f.tester.id] });
  assert.throws(() => store.update(id, removed.revision, { memberIds: f.group.memberIds }), /active non-Private/);
});

function talkingGroup(t: TestContext, step: boolean) {
  const f = savedGroup();
  const store = f.openProtected();
  const taskStops: string[][] = [];
  const h = makeHarness(f.home, {}, {
    botContext: rec => { groups.threads.check(rec); return 'Group fixture instructions'; },
    botGroupQueue: (...args) => groups.queue(...args),
  });
  const groups: BotGroups = new BotGroups({ runner: h.runner, store, owns: () => true,
    stopTasks: async (_id, ids) => { taskStops.push([...(ids ?? [])]); return true; },
    ...(step && { protectStepSpeech: () => {} }) });
  t.after(async () => { groups.stopStepSpeech(); await h.runner.shutdown(); });
  const { id } = f.group;
  const book = () => store.get(id);
  const session = (botId: string) => {
    const session = h.adapter.sessions.find(s => s.opts.threadId === book().threads[botId]?.threadId);
    assert.ok(session, 'expected a speaking Group member');
    return session;
  };
  const stepEvent = (threadId: string, eventType: 'assistant.text' | 'tool.call') => {
    const log = h.store.log(threadId);
    const event = log.read(1, log.lastSeq).findLast(row => row.type === eventType);
    assert.ok(event);
    return groups.recordStepSpeech({ groupId: id, threadId, eventType, eventSeq: event.seq });
  };
  return { ...f, store, groups, h, book, session, stepEvent, taskStops };
}

for (const step of [false, true]) {
  test(`the former admin has named calls but not @all in ${step ? 'step speech and its completion' : 'legacy completion'}`, async t => {
    const f = talkingGroup(t, step);
    const { id, revision } = f.group;
    f.groups.post(id, 'ask', 'Open this round');
    await tick();
    const chief = f.session(f.chief.id);
    chief.init();
    const round = f.book().round;
    assert.ok(round);
    if (step) {
      chief.out({ kind: 'event', event: { type: 'assistant.text', itemId: 'progress', text: '@all This is a progress line.', narration: true } });
      assert.equal(f.stepEvent(chief.opts.threadId, 'assistant.text'), false);
    }
    const { group } = await f.groups.update(id, revision, { adminId: null });
    assert.equal(group.adminId, null);
    assert.deepEqual(f.book().round, round);
    if (step) {
      chief.out({ kind: 'event', event: { type: 'tool.call', itemId: 'read', name: 'Read', kind: 'read', title: 'Read', input: {} } });
      assert.equal(f.stepEvent(chief.opts.threadId, 'tool.call'), true);
      assert.deepEqual(f.book().round?.slots.map(slot => slot.id), [f.chief.id]);
      assert.ok(f.book().events.some(row => row.outcome === 'step' && row.text === '@all This is a progress line.'));
    }
    chief.text('closing', '@all @Writer check the draft.');
    if (step) f.stepEvent(chief.opts.threadId, 'assistant.text');
    chief.result();
    await tick();
    f.groups.recover();
    assert.deepEqual(f.book().round?.slots.map(slot => [slot.id, slot.by]), [[f.chief.id, undefined], [f.writer.id, f.chief.id]]);

    // The first saved member is the first ordinary recipient, not an acting admin.
    await tick();
    const writer = f.session(f.writer.id);
    writer.init();
    writer.text('broadcast', '@all The draft is checked.');
    if (step) f.stepEvent(writer.opts.threadId, 'assistant.text');
    writer.result();
    await tick();
    f.groups.recover();
    assert.ok(!f.book().round?.slots.some(slot => slot.id === f.tester.id));
  });
}

test('a reassigned eligible admin can call everyone in a new round', async t => {
  const f = talkingGroup(t, false);
  const { id, revision } = f.group;
  const { group: unset } = await f.groups.update(id, revision, { adminId: null });
  await f.groups.update(id, unset.revision, { adminId: f.writer.id });
  f.groups.post(id, 'ask', 'Open with the new admin');
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  writer.text('broadcast', '@all Check the revised draft.');
  writer.result();
  await tick();
  f.groups.recover();
  assert.deepEqual(f.book().round?.slots.map(slot => [slot.id, slot.by]), [
    [f.writer.id, undefined], [f.chief.id, f.writer.id], [f.tester.id, f.writer.id],
  ]);
});

test('an accepted batch still returns to its original caller; removing a member stops their work', async t => {
  const f = talkingGroup(t, false);
  const { id, revision } = f.group;
  f.groups.post(id, 'ask', 'Open this round');
  await tick();
  const chief = f.session(f.chief.id);
  chief.init();
  const request = f.groups.delegate(chief.opts.threadId, 'review', [f.writer.id], 'Review the draft');
  await tick();
  const writer = f.session(f.writer.id);
  writer.init();
  const accepted = f.book().round;
  const { group: unset } = await f.groups.update(id, revision, { adminId: null });
  assert.deepEqual(f.book().round, accepted);
  chief.text('waiting', 'I will wait for review.');
  chief.result();
  writer.text('reviewed', 'The draft passed review.');
  writer.result();
  await tick();
  f.groups.recover();
  await tick();
  const summaries = () => f.book().round?.slots.filter(slot => slot.summary).map(slot => slot.id);
  assert.deepEqual(summaries(), [f.chief.id]);
  assert.ok(f.book().batches.find(batch => batch.key === request.key)?.summary);
  f.groups.recover();
  assert.deepEqual(summaries(), [f.chief.id]);

  const ref = f.book().round;
  const summary = ref?.slots.find(slot => slot.summary);
  assert.ok(ref && summary?.threadId);
  const queueRef = { groupId: id, roundId: ref.id, callId: summary.callId };
  assert.equal(f.groups.queue(summary.threadId, queueRef), 'allow');
  const reassigned = await f.groups.update(id, unset.revision, { adminId: f.chief.id });
  const removed = await f.groups.update(id, reassigned.group.revision, { memberIds: [f.writer.id, f.tester.id] });
  assert.equal(removed.group.adminId, null);
  assert.deepEqual(removed.stopped, { stopped: [chief.opts.threadId], failed: [] });
  assert.deepEqual(f.taskStops, [[chief.opts.threadId]]);
  assert.equal(f.groups.queue(summary.threadId, queueRef), 'drop');
  assert.equal(f.book().round?.slots.find(slot => slot.callId === summary.callId)?.status, 'stopped');
  const added = await f.groups.update(id, removed.group.revision, { memberIds: f.group.memberIds });
  assert.equal(added.group.adminId, null);
});

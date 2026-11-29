import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { keepResult } from '../../../src/bots/handoff-result.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import type { PersistedEvent } from '../../../src/protocol.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

const whole = 'Start: ' + '文'.repeat(2200) + ' approved tail';

async function fixture(t: TestContext, merged = false) {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'runner');
  const writer = repo.create({ name: 'Writer' });
  const editor = repo.create({ name: 'Editor' });
  const store = new GroupStore(root, repo, () => {});
  let groups: BotGroups;
  let owns = true;
  const h = makeHarness(home, {}, {
    botContext: rec => { groups.threads.check(rec); return 'Synthetic Group context.'; },
    botGroupQueue: (threadId, ref) => groups.queue(threadId, ref),
  });
  t.after(() => h.runner.shutdown());
  groups = new BotGroups({ runner: h.runner, store, owns: () => owns });
  const draft = { title: 'Desk', teamId: repo.workspaceId(), adminId: writer.id, memberIds: [writer.id, editor.id] };
  const group = groups.create(draft);
  groups.post(group.id, 'initial', 'Write a reply');
  await tick();
  const session = h.adapter.last;
  session.init();
  const threadId = session.opts.threadId;
  const state = h.runner.threads.get(threadId)!;
  const slot = store.get(group.id).round!.slots[0];
  const log = h.store.log(threadId);
  session.text('first', merged ? `Writer: ${whole}` : whole);
  if (merged) session.text('second', 'Writer: A second public line.');
  session.result();
  await tick();
  groups.recover();
  const events = log.read(1, log.lastSeq);
  const input = events.find(event => event.type === 'user.message' && event.turnId === slot.turnId)!;
  const parts = events.filter(event => event.type === 'assistant.text' && event.turnId === slot.turnId);
  assert.equal(parts.length, merged ? 2 : 1);
  const row = merged ? store.change(group.id, book => {
    // Use the production writer's normalization and exact sequence list.
    const result = groups.threads.speechResult(slot, parts.map(event => event.seq))!;
    return store.append(book, 'result', h.runner.isoNow(), {
      outcome: 'step', roundId: book.round!.id, memberId: writer.id, callId: slot.callId,
      threadId, result, text: result.text,
    });
  }) : store.get(group.id).events.find(row => row.kind === 'result')!;
  assert.ok(row.text && row.result);
  const read = (groupId = group.id, eventId = row.id, seq = row.seq) => groups.readExactReply(groupId, eventId, seq);
  const retained = () => assert.deepEqual(store.get(group.id).events.find(other => other.id === row.id), row);
  return { draft, editor, events, group, groups, h, input, log, parts, read, repo, retained, row, state, store,
    loseOwner: () => { owns = false; },
    rewrite: (rows: PersistedEvent[]) => writeFileSync(log.file, rows.map(event => JSON.stringify(event)).join('\n') + '\n') };
}

test('reads the exact completed Group row, not later assistant text, and never repairs the log', async t => {
  const f = await fixture(t);
  f.log.append({ type: 'assistant.text', seq: f.log.lastSeq + 1, ts: f.h.runner.isoNow(),
    threadId: f.state.rec.id, turnId: 'another-turn', itemId: 'later', text: 'Not the selected reply' });
  appendFileSync(f.log.file, '{'); // No read-side log repair.
  const bytes = readFileSync(f.log.file);
  assert.deepEqual(f.read(), { text: whole, whole: true });
  assert.deepEqual(readFileSync(f.log.file), bytes);
  assert.equal(f.read(f.group.id, randomUUID(), f.row.seq), undefined);
  assert.equal(f.read(f.group.id, f.row.id, f.row.seq + 1), undefined);
  f.retained();
});

test('unavailable exact evidence does not remove or replace the saved preview', async t => {
  const f = await fixture(t);
  const last = f.events.find(event => event.type === 'turn.completed' && event.turnId === f.input.turnId)!;
  const cases: [string, PersistedEvent[]][] = [
    ['missing assistant event', f.events.filter(event => event !== f.parts[0])],
    ['same length but corrupt body', f.events.map(event => event === f.parts[0] && event.type === 'assistant.text'
      ? { ...event, text: 'X' + event.text.slice(1) } : event)],
    ['same body but wrong assistant turn', f.events.map(event => event === f.parts[0] ? { ...event, turnId: 'another-turn' } : event)],
    ['same body but wrong event Thread', f.events.map(event => event === f.parts[0] ? { ...event, threadId: randomUUID() } : event)],
    ['wrong Group call', f.events.map(event => event === f.input && event.type === 'user.message' && event.botInput?.group
      ? { ...event, botInput: { ...event.botInput, group: { ...event.botInput.group, callId: randomUUID() } } } : event)],
    ['wrong conversation', f.events.map(event => event === f.input && event.type === 'user.message' && event.botInput
      ? { ...event, botInput: { ...event.botInput, conversationId: randomUUID() } } : event)],
    ['unacknowledged completion', f.events.map(event => event === last && event.type === 'turn.completed'
      ? { ...event, botInputDelivery: 'notDispatched' } : event)],
    ['shared turn', [...f.events, { ...f.input, seq: f.events.length + 1 }]],
  ];
  for (const [reason, events] of cases) {
    f.rewrite(events);
    assert.equal(f.read(), undefined, reason);
    f.retained();
  }
});

test('cross-Group and other-member source collisions are refused before any Thread log read', async t => {
  const f = await fixture(t);
  const other = f.groups.create(f.draft); // Same name and members; clone even the reservation and row keys.
  f.store.change(other.id, book => {
    book.threads = f.store.get(f.group.id).threads;
    book.events.push(f.row);
  });
  const wrongMember = f.store.change(f.group.id, book => {
    book.threads[f.editor.id] = book.threads[String(f.row.memberId)];
    return f.store.append(book, 'result', f.h.runner.isoNow(), { ...f.row, memberId: f.editor.id });
  });
  const opened = t.mock.method(f.h.store, 'peerLog');
  assert.equal(f.read(other.id), undefined);
  assert.equal(f.read(f.group.id, wrongMember.id, wrongMember.seq), undefined);
  assert.equal(opened.mock.callCount(), 0);
  f.retained();
});

test('current Group, member, ownership and Thread restrictions are applied without changing the row', async t => {
  const f = await fixture(t);
  for (const record of [{ copied: true as const }, { privateBotId: randomUUID() }, { archivedAt: f.h.runner.isoNow() }]) {
    const original = f.state.rec;
    f.state.rec = { ...original, ...record };
    assert.equal(f.read(), undefined);
    f.state.rec = original;
  }
  f.state.rt.deleted = true;
  assert.equal(f.read(), undefined);
  f.state.rt.deleted = false;
  f.h.store.save({ ...f.state.rec, archivedAt: f.h.runner.isoNow() });
  assert.equal(f.read(), undefined, 'an archived durable record cannot be revived by stale in-memory metadata');
  f.h.store.save(f.state.rec);
  f.store.update(f.group.id, f.group.revision, { memberIds: [f.editor.id], adminId: f.editor.id });
  assert.equal(f.read(), undefined);
  f.store.update(f.group.id, f.group.revision + 1, { memberIds: f.draft.memberIds, adminId: f.draft.adminId });
  assert.deepEqual(f.read(), { text: whole, whole: true });
  f.store.change(f.group.id, book => { book.group.archivedAt = f.h.runner.isoNow(); });
  assert.equal(f.read(), undefined);
  f.loseOwner();
  assert.equal(f.read(), undefined);
  f.retained();
});

test('merged speech requires uncut exact input and every referenced assistant sequence', async t => {
  const f = await fixture(t, true);
  assert.deepEqual(f.read(), { text: whole + '\n\nA second public line.', whole: true });
  for (const seq of [f.input.seq, ...f.parts.map(event => event.seq)]) {
    f.state.rec.withheldSeqs = [seq];
    assert.equal(f.read(), undefined, `withheld seq ${seq}`);
    f.retained();
  }
  delete f.state.rec.withheldSeqs;
  f.h.store.save({ ...f.state.rec, withheldSeqs: [f.parts[1].seq] });
  assert.equal(f.read(), undefined, 'also checks disk cuts');
  f.retained();
});

test('a Group task result is unavailable without exact Group task journal proof', async t => {
  const f = await fixture(t);
  const taskId = randomUUID();
  const threadId = f.state.rec.id;
  f.state.rec.botLink!.taskId = taskId;
  f.h.store.save(f.state.rec);
  const row = f.store.change(f.group.id, book => {
    const result = keepResult({ threadId, seq: f.parts[0].seq }, whole);
    return f.store.append(book, 'task-result', f.h.runner.isoNow(), { ...f.row, taskId, outcome: 'completed', result });
  });
  const opened = t.mock.method(f.h.store, 'peerLog');
  assert.equal(f.read(f.group.id, row.id, row.seq), undefined);
  assert.equal(opened.mock.callCount(), 0);
  assert.deepEqual(f.store.get(f.group.id).events.at(-1), row);
});

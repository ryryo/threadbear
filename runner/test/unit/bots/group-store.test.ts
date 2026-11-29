import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { GroupStore, type GroupBook, type GroupSchedule } from '../../../src/bots/group-store.ts';
import { BotRepository } from '../../../src/bots/repository.ts';

const now = '2026-11-27T00:00:00Z';
function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'threadbear-groups-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = new BotRepository(join(home, 'bots'), 'runner');
  const editor = repo.create({ name: 'Editor' });
  const writer = repo.create({ name: 'Writer' });
  const tester = repo.create({ name: 'Tester' });
  let fail = false;
  let loseReply = false;
  const open = () => new GroupStore(join(home, 'bots'), repo, () => {}, (file, text, mode) => {
    if (fail) throw new Error('ENOSPC');
    atomicWriteFileSync(file, text, mode);
    if (loseReply) {
      loseReply = false;
      throw new Error('write response lost');
    }
  });
  const store = open();
  const create = (title: string) => store.create({
    title, teamId: repo.workspaceId(), memberIds: [editor.id, writer.id, tester.id], adminId: editor.id, mode: 'admin', ceiling: 'ask',
  });
  return { repo, editor, writer, tester, store, open, create,
    failWrites: () => { fail = true; }, loseNextWriteReply: () => { loseReply = true; } };
}

test('a Group post persists the mentioned IDs before work starts and queues the next post in order', t => {
  const { store, create, editor, writer, tester, repo, open } = setup(t);
  const group = create('Editorial');
  const first = store.post(group.id, 'first', '@Writer @Tester 見出し案', now);
  assert.deepEqual(first.calleeIds, [writer.id, tester.id]);
  assert.deepEqual(store.post(group.id, 'first', '@Writer @Tester 見出し案', now), first);
  assert.throws(() => store.post(group.id, 'first', '別の依頼', now), /different post/);
  store.startNext(group.id);
  repo.update(writer.id, writer.revision, { name: 'Copy editor' });
  const second = store.post(group.id, 'second', '別の記事', now);
  assert.deepEqual(second.calleeIds, [editor.id]);
  const saved = open().get(group.id);
  assert.deepEqual(saved.round?.slots.map(slot => slot.id), [writer.id, tester.id]);
  assert.deepEqual(saved.posts, [second]);
  assert.deepEqual(saved.events.map(event => event.seq), [1, 2]);
});

test('stopping one Group persists before cancelling its calls, and leaves the other Group alone', t => {
  const { store, create, open } = setup(t);
  const one = create('Editorial');
  const two = create('Research');
  for (const group of [one, two]) {
    store.post(group.id, 'a', '作業を開始', now);
    store.startNext(group.id);
  }
  store.post(one.id, 'b', '次の計画', now);
  const before = store.get(two.id);
  store.freeze(one.id, now);
  const restarted = open();
  assert.equal(restarted.get(one.id).round?.status, 'stopped');
  assert.equal(restarted.get(one.id).posts.length, 1);
  assert.equal(restarted.startNext(one.id), undefined);
  assert.deepEqual(restarted.get(two.id), before);
});

test('a failed write admits no visible post and a Group rejects a Private Bot', t => {
  const { store, create, repo, writer, open, failWrites } = setup(t);
  const group = create('Editorial');
  repo.setPrivate(writer.id, writer.revision, '/private-fixture', 'private', [], () => {});
  assert.throws(() => create('Cannot include a Private Bot'), /non-Private/);
  failWrites();
  assert.throws(() => store.post(group.id, 'failed', 'draft', now), /ENOSPC/);
  assert.deepEqual(store.get(group.id).events, []);
  assert.deepEqual(open().get(group.id).events, []);
});

test('a Group reloads the landed post after a write error and preserves it during later writes', t => {
  const { store, create, open, loseNextWriteReply } = setup(t);
  const group = create('Editorial');
  const other = create('Research');
  store.post(other.id, 'first', '別のグループの投稿', now);
  const otherBefore = store.get(other.id);
  loseNextWriteReply();
  assert.throws(() => store.post(group.id, 'committed', '@Writer 下書きを確認', now), /write response lost/);
  const saved = open().get(group.id).posts[0];
  assert.ok(saved, 'the atomic save landed');
  assert.deepEqual(store.get(group.id).posts, [saved]);
  assert.deepEqual(store.post(group.id, 'committed', '@Writer 下書きを確認', now), saved);
  const later = store.post(group.id, 'later', '次の投稿', now);
  assert.deepEqual(open().get(group.id).posts, [saved, later]);
  assert.deepEqual(open().get(group.id).events.map(event => event.id), [saved.eventId, later.eventId]);
  assert.deepEqual(store.get(other.id), otherBefore);
});

test('a saved Group is independent of a draft, prior rows and nested results retained by its writer', t => {
  const { store, create, open, editor } = setup(t);
  const group = create('Editorial');
  const posts = Array.from({ length: 22 }, () => store.post(group.id, randomUUID(), '別の投稿', now));
  const result = { text: '保存済み' };
  let draft: GroupBook | undefined;
  const detached = store.change(group.id, book => {
    draft = book;
    book.events[0].optional = undefined;
    book.group.title = '保存中の変更';
    return store.append(book, 'result', now, { memberId: editor.id, outcome: 'done', text: result.text, result });
  });
  const page = (source: GroupStore, cursor?: Parameters<GroupStore['readPairedPage']>[3]) =>
    source.readPairedPage(group.id, new Set(), value => value, cursor);
  const saved = page(open());
  assert.ok(saved?.older);
  const older = page(open(), saved.older);
  assert.deepEqual(older?.events.map(row => row.id), posts.slice(0, 3).map(post => post.eventId));
  assert.equal(saved.events.at(-1)?.id, detached.id);
  assert.equal(saved.info.title, '保存中の変更');
  assert.ok(draft);
  draft.events[0].text = '未保存の古い投稿';
  const edge = draft.events.find(row => row.id === saved.older?.beforeId);
  assert.ok(edge);
  edge.id = randomUUID();
  result.text = '未保存の結果';
  draft.group.title = '未保存の設定';
  detached.text = '返却値の変更';

  assert.deepEqual(page(store), saved);
  assert.deepEqual(page(store, saved.older), older);
  assert.equal(Object.hasOwn(store.get(group.id).events[0], 'optional'), true);
  assert.equal(Object.hasOwn(open().get(group.id).events[0], 'optional'), false);
  store.post(group.id, randomUUID(), '次の投稿', now);
  assert.deepEqual(open().get(group.id).events.slice(0, posts.length).map(row => row.id), posts.map(post => post.eventId));
  assert.doesNotMatch(JSON.stringify(open().get(group.id)), /未保存|返却値/);
});

test('a scheduled Group row owns its saved schedule even when the caller reuses its input', t => {
  const { store, create, open } = setup(t);
  const group = create('Editorial');
  const schedule: GroupSchedule = { id: randomUUID(), ceiling: 'ask', settingsRevision: 1 };
  const saved = store.post(group.id, randomUUID(), '予約投稿', now, schedule);
  schedule.settingsRevision = 2;
  const retained = store.get(group.id).events[0];
  assert.deepEqual(retained.schedule, saved.schedule);
  assert.deepEqual(open().get(group.id).events[0].schedule, saved.schedule);
  assert.equal(store.readPairedPage(group.id, new Set(), text => text)?.events[0].kind, 'scheduled');
});

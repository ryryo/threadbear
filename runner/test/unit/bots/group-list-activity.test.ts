import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { lastUserPostAtMs } from '../../../src/bots/group-list-activity.ts';
import { GroupStore, readGroupBook, type GroupEvent } from '../../../src/bots/group-store.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { tmpDir } from '../../helpers/fakes.ts';

function setup() {
  const root = join(tmpDir(), 'bots');
  const repo = new BotRepository(root, 'runner');
  const { id: adminId } = repo.create({ name: 'Editor' });
  const saved = new Map<string, string>();
  let fail = false;
  const store = new GroupStore(root, repo, () => {}, (file, body) => {
    if (fail) throw new Error('Save failed');
    saved.set(file, body);
  });
  const { id } = store.create({ title: 'Editorial', adminId, memberIds: [adminId], teamId: repo.workspaceId() });
  const readSaved = () => readGroupBook(id, saved.get(join(root, 'groups', `${id}.jsonl`))!);
  return { store, id, readSaved, failWrites: () => { fail = true; } };
}

test('a saved queued user post moves recency before admission, but a retry or failure does not', () => {
  const { store, id, readSaved, failWrites } = setup();
  const at = '2026-11-27T00:00:00.123Z';
  const later = '2026-11-28T00:00:00Z';
  assert.equal(lastUserPostAtMs(readSaved().events), undefined);

  store.post(id, 'first', 'Start work', '2026-11-26T00:00:00Z');
  assert.ok(store.startNext(id));
  const post = store.post(id, 'queued', 'Schedule: check the draft', at);
  const saved = readSaved();
  assert.deepEqual(saved.posts, [post]);
  assert.equal(lastUserPostAtMs(saved.events), Date.parse(at));
  assert.deepEqual(store.post(id, 'queued', post.text, later), post);
  assert.deepEqual(readSaved().events, saved.events);

  failWrites();
  assert.throws(() => store.post(id, 'not-saved', 'Try again later', later), /Save failed/);
  assert.equal(lastUserPostAtMs(store.get(id).events), Date.parse(at));
  assert.equal(lastUserPostAtMs(readSaved().events), Date.parse(at));
});

test('schedule markers and event kinds distinguish authors and activity, not labels', () => {
  const { store, id, readSaved } = setup();
  const at = '2026-11-27T00:00:00.004Z';
  const later = '2026-11-28T00:00:00Z';
  store.post(id, 'manual', 'Sent by a person', at);
  // The scheduled text and operation ID are not how readers recognize its origin.
  store.post(id, 'timer', 'Sent by a person', later, { id: randomUUID(), ceiling: 'ask', settingsRevision: 1 });
  store.change(id, book => {
    for (const kind of ['result', 'summary', 'task-result', 'notice', 'post-admitted']) {
      store.append(book, kind, later, { who: 'User', text: 'Sent by a person' });
    }
  });
  store.update(id, 1, { title: 'User' });
  store.freeze(id, later);
  assert.equal(lastUserPostAtMs(readSaved().events), Date.parse(at));
  assert.equal(lastUserPostAtMs(readSaved().events.slice(1)), undefined);
});

function oldPost(seq: number, at: string): GroupEvent {
  return { seq, at, id: `post-${seq}`, kind: 'post', operationId: `legacy-${seq}`, text: 'Old post', calleeIds: [], ordered: false };
}

test('legacy posts use the last valid timestamp in saved order and equal times stay equal', () => {
  const at = '2026-11-27T00:00:00.000Z';
  const olderClock = '2026-11-26T00:00:00Z';
  assert.equal(lastUserPostAtMs([oldPost(1, at)]), lastUserPostAtMs([oldPost(42, '2026-11-27T00:00:00Z')]));
  assert.equal(lastUserPostAtMs([oldPost(1, at), oldPost(2, olderClock), oldPost(3, '2026-02-30T00:00:00Z')]), Date.parse(olderClock));
  assert.equal(lastUserPostAtMs([oldPost(1, '2026-11-27'), oldPost(2, 'not a date')]), undefined);
  assert.equal(lastUserPostAtMs([oldPost(1, '1970-01-01T00:00:00Z')]), 0);
});

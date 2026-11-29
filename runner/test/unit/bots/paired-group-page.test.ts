import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { readPairedGroupPage } from '../../../src/bots/paired-group-page.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { tmpDir } from '../../helpers/fakes.ts';

const at = '2026-11-29T04:00:00.000Z';
function fixture() {
  const root = join(tmpDir(), 'bots');
  const repo = new BotRepository(root, 'owner');
  const first = repo.create({ name: 'Same name', role: 'First role', instructions: 'private instructions' });
  const second = repo.create({ name: 'Second Bot', role: 'Second role', instructions: 'second secret' });
  const other = repo.create({ name: 'Former member' });
  const store = new GroupStore(root, repo, () => {}, undefined, () => true);
  const group = store.create({ title: 'Same title', teamId: repo.workspaceId(), adminId: first.id,
    memberIds: [second.id, first.id], mode: 'admin' }, undefined, at);
  const post = (text: string) => store.post(group.id, randomUUID(), text, at);
  const append = (kind: string, fields: Record<string, unknown>) =>
    store.change(group.id, book => store.append(book, kind, at, fields));
  const members = new Map(repo.list().map(bot => [bot.id, bot]));
  members.set(second.id, { ...second, name: first.name });
  const page = (cursor?: Parameters<typeof readPairedGroupPage>[3]) =>
    readPairedGroupPage(store.get(group.id), members, text => text.replaceAll('fixture-path', '[redacted]'), cursor);
  return { first, second, other, store, group, members, post, append, page };
}

test('the public Group head uses stored member order and does not expose routing, error or removed member data', () => {
  const f = fixture();
  f.store.change(f.group.id, book => { book.group.notice = 'Notice fixture-path'; });
  f.members.set(f.first.id, { ...f.first, color: 'kimi', avatar: { shape: 'moon', image: 'fixture-avatar-private' } });
  const owner = f.post('Owner fixture-path');
  const body = f.append('result', {
    outcome: 'done', memberId: f.second.id, threadId: 'unexported-thread', callId: 'unexported-call',
    text: 'Member fixture-path', result: { text: 'Member fixture-path', source: { threadId: 'unexported-thread', seq: 8 } },
  });
  f.append('result', { outcome: 'failed', memberId: f.second.id, text: 'Do not show local provider error' });
  f.append('result', { outcome: 'step', memberId: f.other.id, text: 'Do not show departed member text',
    result: { text: 'Do not show departed member text' } });
  f.append('task-result', { outcome: 'completed', memberId: f.second.id, text: 'Do not show local task output' });
  const stopped = f.append('stopped', { text: 'local stop diagnostics', threadId: 'unexported-thread' });
  const page = f.page();
  assert.ok(page);
  const { info, events } = page;
  assert.deepEqual(info, { id: f.group.id, title: 'Same title', notice: 'Notice [redacted]', adminId: f.first.id, mode: 'admin',
    status: 'idle', queued: 1, members: [
    { id: f.second.id, name: 'Same name', role: 'Second role' },
    { id: f.first.id, name: 'Same name', role: 'First role', color: 'charcoal', shape: 'moon' },
  ] });
  assert.deepEqual(events, [
    { id: owner.eventId, seq: owner.seq, at, kind: 'owner', text: 'Owner [redacted]' },
    { id: body.id, seq: body.seq, at, kind: 'member', memberId: f.second.id, text: 'Member [redacted]' },
    { id: stopped.id, seq: stopped.seq, at, kind: 'stopped' },
  ]);
  assert.doesNotMatch(JSON.stringify(page), /fixture-avatar-private|private instructions|unexported|Do not show|teamId|operationId|local stop/);
  f.members.delete(f.second.id);
  assert.equal(f.page(), undefined, 'withholding a current member revokes the Group');
});

test('scheduled text and the Group without an admin use explicit projection states', () => {
  const f = fixture();
  f.store.update(f.group.id, f.group.revision, { adminId: null });
  const scheduled = f.store.post(f.group.id, randomUUID(), 'Scheduled copy', at, { id: randomUUID(), ceiling: 'ask', settingsRevision: 1 });
  const page = f.page();
  assert.ok(page);
  assert.equal(page.info.adminId, null);
  assert.equal(page.info.mode, 'everyone');
  assert.deepEqual(page.events, [{ id: scheduled.eventId, seq: scheduled.seq, at, kind: 'scheduled', text: 'Scheduled copy' }]);
});

test('paging is bounded by visible events, rejects wrong anchors and keeps the original high-water mark', () => {
  const f = fixture();
  const posted = Array.from({ length: 46 }, (_, n) => {
    for (let i = 0; i < 4; i++) f.append('internal-tool', { text: 'hidden' });
    return f.post(n % 2 ? '同じ投稿' : '別の投稿');
  });
  const head = f.page();
  assert.ok(head?.older);
  assert.equal(head.events.length, 20);
  assert.deepEqual(head.events.map(row => row.id), posted.slice(-20).map(post => post.eventId));
  const sameText = f.post('同じ投稿');
  const middle = f.page(head.older);
  assert.ok(middle?.older);
  assert.equal(middle.through, head.through);
  assert.equal(middle.events.length, 20);
  assert.deepEqual(middle.events.map(row => row.id), posted.slice(6, 26).map(post => post.eventId));
  const oldest = f.page(middle.older);
  assert.ok(oldest);
  assert.deepEqual(oldest.events.map(row => row.id), posted.slice(0, 6).map(post => post.eventId));
  assert.equal(oldest.older, undefined);
  assert.equal(f.page({ ...head.older, beforeId: sameText.eventId }), undefined);
  assert.equal(f.page({ ...head.older, through: head.through + 900 }), undefined);
  assert.equal(f.page()?.events.at(-1)?.id, sameText.eventId);
});

test('removing a member revokes an older cursor anchored to that member', () => {
  const f = fixture();
  f.post('Older public message');
  const former = f.append('result', { outcome: 'done', memberId: f.second.id, text: 'Former message', result: { text: 'Former message' } });
  for (let i = 0; i < 19; i++) f.post('Later public message');
  const head = f.page();
  assert.ok(head?.older);
  assert.equal(head.older.beforeId, former.id);

  f.store.update(f.group.id, f.group.revision, { memberIds: [f.first.id] });
  assert.equal(f.page(head.older), undefined);
  const fresh = f.page();
  assert.equal(fresh?.events.length, 20);
  assert.doesNotMatch(JSON.stringify(fresh), /Former message/);
});

test('an older cursor does not scan the intervening history to find its exact visible row', () => {
  const f = fixture();
  const book = f.store.get(f.group.id);
  const tail = book.events.at(-1)?.seq ?? 0;
  const rows = Array.from({ length: 8_192 }, (_, index) => ({
    seq: tail + (index + 1) * 2, id: randomUUID(), at, kind: 'stopped',
  }));
  const boundary = rows[4_096];
  const through = rows[5_000].seq;
  let inspected = 0;
  book.events = new Proxy([...book.events, ...rows], {
    get(events, key) {
      if (typeof key === 'string' && /^\d+$/.test(key)) inspected++;
      return Reflect.get(events, key);
    },
  });
  const page = readPairedGroupPage(book, f.members, text => text, { through, beforeSeq: boundary.seq, beforeId: boundary.id });
  assert.deepEqual(page?.events.map(row => row.id), rows.slice(4_076, 4_096).map(row => row.id));
  assert.equal(page?.older?.through, through);
  assert.ok(inspected < 64, `older boundary seek and page inspected ${inspected} rows`);
  assert.equal(readPairedGroupPage(book, f.members, text => text,
    { through, beforeSeq: boundary.seq + 1, beforeId: boundary.id }), undefined, 'a sparse sequence cannot stand in for the cursor');
  assert.equal(readPairedGroupPage(book, f.members, text => text,
    { through, beforeSeq: boundary.seq, beforeId: rows[4_095].id }), undefined, 'a matching sequence does not replace its exact ID');
});

test('the store renders a detached page with the same title, row order and strict scrub', () => {
  const f = fixture();
  f.store.change(f.group.id, book => { book.group.named = false; book.group.title = 'old saved title'; });
  f.post('Synthetic fixture-path');
  const members = new Map([[f.first.id, f.first], [f.second.id, f.second]]);
  const redact = (text: string) => text.replaceAll('fixture-path', '[redacted]');
  const expected = readPairedGroupPage(f.store.get(f.group.id), members, redact);
  const page = f.store.readPairedPage(f.group.id, new Set(), redact);
  assert.deepEqual(page, expected);
  assert.ok(page);
  assert.equal(page.info.title, 'You, Second Bot, Same name');
  page.info.members[0].name = 'changed result';
  page.events[0].id = randomUUID();
  assert.deepEqual(f.store.readPairedPage(f.group.id, new Set(), redact), expected);
  assert.equal(f.store.readPairedPage(f.group.id, new Set([f.second.id]), redact), undefined);
  assert.throws(() => f.store.readPairedPage(f.group.id, new Set(), () => { throw new Error('strict scrub error'); }), /strict scrub error/);
});

test('the UTF-8 budget never drops or splits a visible event between pages', () => {
  const f = fixture();
  const posted = Array.from({ length: 25 }, () => f.post('漢'.repeat(1999) + '😀 and remaining'));
  let page = f.page();
  const ids: string[] = [];
  let pages = 0;
  while (page) {
    pages++;
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 64 * 1024);
    for (const row of page.events) if ('text' in row) assert.equal(row.text, '漢'.repeat(1999));
    ids.unshift(...page.events.map(row => row.id));
    page = page.older ? f.page(page.older) : undefined;
  }
  assert.ok(pages >= 3);
  assert.deepEqual(ids, posted.map(post => post.eventId));
});

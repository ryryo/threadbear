import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MemoryPanel } from '../../../src/bots/memory-panel.ts';
import { memoryRules } from '../../../src/bots/ported/memory-copy.js';
import { memoryRecall } from '../../../src/bots/ported/memory-recall.js';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
import { ProfilePanelServer } from '../../../src/bots/profile-panel.ts';
import { tmpDir } from '../../helpers/fakes.ts';

const now = '2026-11-28T00:00:00.000Z';

test('memory guidance points the Bot to the current conversation history tool', () => {
  const empty = { tag: 'yours', label: 'your memory', mainLimit: 4000, main: '', topics: [] };
  const texts = [memoryRules(false), memoryRecall([empty], { query: 'headlines' })];
  for (const text of texts) {
    assert.match(text, /read_thread without a thread id/);
    assert.doesNotMatch(text, /read_own_chat|read_group_chat/);
  }
});

test('the Memory panel pins and unpins the selected note', () => {
  const own = new PersonalMemory(join(tmpDir(), 'own'));
  const note = own.add('Use case labels.', { pin: false }, now);
  const panel = new MemoryPanel({ name: 'Editor', language: 'en', open: () => ({ own }), now: () => now,
    redact: String, ask: async () => '' });
  const id = 'panel';
  for (const pinned of [true, false]) {
    panel.change({ pageContext: panel.pageContext(id), scope: 'own', expectedRevision: own.revision(),
      operationId: randomUUID(), mutation: { op: 'pin', entryId: note.id, pinned } }, id);
    assert.deepEqual(panel.entrySections()[0]?.notes.map(row => [row.id, row.text, row.pinned]), [[note.id, note.text, pinned]]);
  }
});

test('the Memory panel switches a Team note between resident and available on demand', () => {
  const team = new PersonalMemory(join(tmpDir(), 'team'), { scope: 'team' });
  const note = team.add('Use sentence case.', { pin: false }, now);
  const panel = new MemoryPanel({ name: 'Editor', language: 'en', open: () => ({ team }), now: () => now,
    redact: String, ask: async () => '' });
  const id = 'panel';
  for (const always of [false, true]) {
    panel.change({ pageContext: panel.pageContext(id), scope: 'team', expectedRevision: team.revision(),
      operationId: randomUUID(), mutation: { op: 'layer', entryId: note.id, always } }, id);
    assert.deepEqual(team.list(now.slice(0, 10)), [{ ...note, ...(!always && { topic: 'shared' }) }]);
  }
});

test('the model parser from DS-Bot accepts JSON fences and treats ordinary replies as read-only', async () => {
  const { parseAsk } = await import('../../../src/bots/ported/memory-entries.js');
  assert.deepEqual(parseAsk('```json\n{"reply": "Done.", "changes": [{"op": "add", "text": "x"}]}\n```'), { reply: 'Done.', changes: [{ op: 'add', text: 'x' }] });
  assert.deepEqual(parseAsk('I could not do that.'), { reply: 'I could not do that.', changes: [] });
  assert.deepEqual(parseAsk('{"reply": 3}'), { reply: '3', changes: [] });
});

test('the original memory prompts summarize and answer from the selected scopes', async () => {
  const own = new PersonalMemory(join(tmpDir(), 'own'));
  const team = new PersonalMemory(join(tmpDir(), 'team'), { scope: 'team' });
  own.add('青い箱を使う。', {}, now);
  team.add('共有分は水曜日に確認する。', {}, now);
  const requests: string[] = [];
  const panel = new MemoryPanel({ name: '校正Bot', language: 'ja', open: () => ({ own, team }), now: () => now,
    redact: String, ask: async (system, prompt) => {
      assert.match(prompt, /青い箱/);
      assert.match(prompt, /水曜日/);
      assert.match(prompt, /Japanese/);
      requests.push(system);
      return requests.length === 1 ? '## 覚書\n青い箱を使います。' : '```json\n{"reply":"黄色い付箋を覚えました。","changes":[{"op":"add","text":"黄色い付箋を使う。"}]}\n```';
    } });
  const authorize = () => {};
  assert.equal((await panel.summary(authorize)).text, '## 覚書\n青い箱を使います。');
  const result = await panel.ask('黄色い付箋も覚えて。', 'first-ask', authorize);
  assert.equal(result.reply, '黄色い付箋を覚えました。');
  assert.deepEqual(result.changes.map(change => change.ok), [true]);
  assert.ok(own.list(now.slice(0, 10)).some(note => note.text === '黄色い付箋を使う。'));
  assert.equal(team.list(now.slice(0, 10)).length, 1);
});

test('the owner view reuses a question response and refuses stale or cross-Bot copies', async t => {
  const own = new PersonalMemory(join(tmpDir(), 'own'));
  let calls = 0;
  const repo = new ProfilePanelServer({ read: id => ({ id, name: 'Editor', role: '', instructions: '', revision: 1 }),
    countMemory: () => own.list(now.slice(0, 10)).length, update: () => assert.fail('profile change'),
    memoryPanel: (id, language) => {
      assert.equal(id, 'selected');
      return new MemoryPanel({ name: 'Editor', language, open: () => ({ own }), now: () => now, redact: String,
        ask: async () => { calls++; return '{"reply":"Kept it.","changes":[{"op":"add","text":"The box is blue."}]}'; } });
    },
  });
  t.after(() => repo.dispose());
  const lease = await repo.open('selected', () => true, () => {});
  const url = new URL('/api/memory-question', lease.url);
  const request = (value: object, origin = url.origin) => fetch(url, { method: 'POST', body: JSON.stringify(value),
    headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Threadbear-Profile': lease.id } });
  const input = { language: 'en', text: 'Remember the box color', operationId: randomUUID() };
  assert.equal((await request(input, 'https://example.invalid')).status, 403);
  assert.equal((await request({ ...input, botId: 'other' })).status, 400);
  const [first, second] = await Promise.all([request(input), request(input)]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.deepEqual(await first.json(), await second.json());
  assert.equal(calls, 1);
  const [note] = own.list(now.slice(0, 10));
  own.erase(note.id, 'delete-box', own.revision(), now, () => {});
  const replay = await request(input);
  assert.equal(replay.status, 409);
  assert.doesNotMatch(await replay.text(), /box is blue/);
  assert.equal(calls, 1);
});

test('a deleted note or closed panel invalidates an in-flight model reply before it can return or write', async () => {
  for (const invalidation of ['erase', 'close'] as const) {
    const own = new PersonalMemory(join(tmpDir(), 'own'));
    const note = own.add('青い箱を使う。', {}, now);
    const entered = Promise.withResolvers<void>();
    const complete = Promise.withResolvers<string>();
    let active = true;
    const panel = new MemoryPanel({ name: 'Editor', language: 'en', open: () => ({ own }), now: () => now,
      redact: String, ask: () => { entered.resolve(); return complete.promise; } });
    const reply = panel.ask('Keep this', 'late-ask', () => { if (!active) throw new Error('Panel closed'); });
    await entered.promise;
    if (invalidation === 'erase') own.erase(note.id, 'erase-now', own.revision(), now, () => {});
    else active = false;
    complete.resolve('{"reply":"青い箱","changes":[{"op":"add","text":"Use a yellow note."}]}');
    await assert.rejects(reply, invalidation === 'erase' ? /changed/ : /closed/);
    assert.equal(own.list(now.slice(0, 10)).some(entry => entry.text.includes('yellow')), false);
  }
});

test('the conversation memory view shows a committed tidy and undoes it in the same dialog', async t => {
  const own = new PersonalMemory(join(tmpDir(), 'tidied'));
  const ended = own.add('Use the old blue packaging.', { until: '2026-11-27', pin: false }, now);
  const pinned = own.add('Keep the product name.', { pin: true }, now);
  const input = own.tidyInput('2026-11-28');
  assert.ok(input);
  const sorted = own.tidy(input, '{"changes":[]}', 'test-tidy', now);

  const server = new ProfilePanelServer({ read: id => ({ id, name: 'Editor', role: '', instructions: '', revision: 1 }),
    countMemory: () => 0, update: () => assert.fail('profile change') });
  t.after(() => server.dispose());
  const lease = await server.openConversationMemory('/bot-memory', { owner: Symbol(), closed: () => {} }, () => true,
    () => ({ id: 'editor', name: 'Editor' }),
    () => new MemoryPanel({ name: 'Editor', language: 'en', open: () => ({ own }), now: () => now, redact: String, ask: async () => '' }));
  const request = async (path: string, body: object) => {
    const url = new URL(path, lease.url);
    const response = await fetch(url, { method: 'POST', body: JSON.stringify({ language: 'en', ...body }),
      headers: { 'Content-Type': 'application/json', Origin: url.origin, 'X-Threadbear-Profile': lease.id } });
    assert.equal(response.status, 200);
    return await response.json() as { pageContext: string; tidy: ReturnType<MemoryPanel['latestTidy']>;
      sections: ReturnType<MemoryPanel['entrySections']> };
  };
  const before = await request('/api/memory-view', { entries: true });
  assert.ok(before.tidy);
  assert.deepEqual(before.tidy, { scope: 'own', revision: sorted.revision, changeId: sorted.revision,
    merged: 0, moved: 0, retired: 1, items: [{ text: ended.text }] });
  assert.deepEqual(before.sections[0].notes.map(row => row.id), [pinned.id]);

  await request('/api/memory-change', { pageContext: before.pageContext, scope: before.tidy.scope,
    expectedRevision: before.tidy.revision, operationId: randomUUID(), mutation: { op: 'restore', changeId: before.tidy.changeId } });
  const after = await request('/api/memory-view', { entries: true });
  assert.equal(after.tidy, null);
  assert.deepEqual(new Set(after.sections[0].notes.map(row => row.id)), new Set([pinned.id, ended.id]));
});

test('the selected conversation can inspect and decide its pending memory proposals', async t => {
  const nowPending = new Set([0, 1, 8]);
  const reportId = randomUUID();
  const actions: unknown[] = [];
  const own = new PersonalMemory(join(tmpDir(), 'reviews'));
  const server = new ProfilePanelServer({ read: () => undefined, countMemory: () => 0,
    update: () => assert.fail('A proposal must not update the profile') });
  t.after(() => server.dispose());
  let connected = true;
  const confirm = (input: { index: number; decision: 'accept' | 'reject'; text?: string }) => {
    if (!nowPending.delete(input.index)) throw new Error('This proposal is already decided.');
    actions.push([input.index, input.decision, input.text]);
    if (input.decision === 'accept') own.add(input.text ?? 'An approved note.', {}, now);
  };
  const lease = await server.openConversationMemory('/bot-memory', { owner: Symbol(), closed: () => {} }, () => connected,
    () => ({ id: 'editor', name: 'Editor' }),
    () => new MemoryPanel({ name: 'Editor', language: 'en', canSummarize: false, open: () => ({ own }),
      now: () => now, redact: String, ask: async () => '' }),
    { list: () => [...nowPending].map(index => ({ reportId, index, op: 'add', text: `Note ${index + 1}` })),
      decide: confirm });
  const request = (path: string, body?: object) => {
    const url = new URL(path, lease.url);
    return fetch(url, { method: body ? 'POST' : 'GET', ...(body && { body: JSON.stringify(body) }),
      headers: { 'Content-Type': 'application/json', Origin: url.origin, 'X-Threadbear-Profile': lease.id } });
  };
  const description = await request('/api/conversation-memory');
  assert.deepEqual(await description.json(), { id: 'editor', name: 'Editor', pendingReview: true });
  const list = async () => {
    const response = await request('/api/memory-proposals', { action: 'list' });
    assert.equal(response.status, 200);
    return await response.json() as { proposals: { index: number; text: string }[] };
  };
  assert.deepEqual((await list()).proposals.map(row => row.text), ['Note 1', 'Note 2', 'Note 9']);
  const input = { action: 'decide', reportId, index: 8, decision: 'accept', text: 'Approved ninth note.', operationId: randomUUID() };
  assert.equal((await request('/api/memory-proposals', { ...input, threadId: randomUUID() })).status, 400);
  assert.equal((await request('/api/memory-proposals', input)).status, 200);
  assert.equal((await request('/api/memory-proposals', { action: 'decide', reportId, index: 1,
    decision: 'reject', operationId: randomUUID() })).status, 200);
  assert.deepEqual((await list()).proposals.map(row => row.index), [0]);
  assert.deepEqual(actions, [[8, 'accept', 'Approved ninth note.'], [1, 'reject', undefined]]);
  assert.equal(own.list(now.slice(0, 10))[0].text, 'Approved ninth note.');
  connected = false;
  assert.equal((await request('/api/memory-proposals', { action: 'list' })).status, 403);
});

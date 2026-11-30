import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { MemoryPanel } from '../../../src/bots/memory-panel.ts';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
import { ProfilePanelServer } from '../../../src/bots/profile-panel.ts';
import { tmpDir } from '../../helpers/fakes.ts';

const now = '2026-11-28T00:00:00.000Z';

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

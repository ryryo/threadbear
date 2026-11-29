import assert from 'node:assert/strict';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { z } from 'zod';
import { MemoryPanel } from '../../../src/bots/memory-panel.ts';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
import { ProfilePanelServer } from '../../../src/bots/profile-panel.ts';
import { tmpDir } from '../../helpers/fakes.ts';

const now = '2026-11-28T00:00:00.000Z';

test('entry controls use real revisions, replay a pin once and undo it from the scoped history', () => {
  const own = new PersonalMemory(join(tmpDir(), 'own'));
  const team = new PersonalMemory(join(tmpDir(), 'team'), { scope: 'team' });
  const note = own.add('青い箱', { until: '2026-12-01' }, now);
  team.add('Team entry', {}, now);
  const panel = new MemoryPanel({ name: 'Editor', language: 'ja', open: () => ({ own, team }), now: () => now,
    redact: String, ask: async () => assert.fail('manual edits do not ask the model') });
  const [entry] = panel.entries().entries;
  assert.deepEqual({ id: entry.id, added: entry.added, until: entry.until, scope: entry.scope },
    { id: note.id, added: '2026-11-28', until: '2026-12-01', scope: 'own' });
  const pin = { scope: 'own' as const, operationId: randomUUID(), expectedRevision: entry.revision,
    mutation: { op: 'pin' as const, entryId: note.id, pinned: false } };
  panel.change(pin);
  panel.change(pin);
  assert.equal(own.history().length, 2);
  assert.deepEqual(own.list(now.slice(0, 10)), [{ ...note, pinned: false }]);
  assert.throws(() => panel.change({ ...pin, scope: 'group' }), /cannot change/);
  assert.throws(() => panel.change({ ...pin, operationId: randomUUID() }), /These notes changed/);
  const row = panel.history().rows.find(item => item.scope === 'own' && item.op === 'replace');
  assert.ok(row);
  assert.equal(row.text, '青い箱');
  assert.equal(row.before, '青い箱');
  panel.change({ scope: 'own', expectedRevision: row.revision, operationId: randomUUID(), mutation: { op: 'restore', changeId: row.changeId } });
  assert.deepEqual(own.list(now.slice(0, 10)), [note]);
  assert.equal(panel.history().rows.find(item => item.id === row.id)?.restored, true);
  assert.equal(team.history().length, 1);
});

test('the model parser from DS-Bot accepts JSON fences and treats ordinary replies as read-only', async () => {
  const { parseAsk } = await import('../../../src/bots/ported/memory-entries.js');
  assert.deepEqual(parseAsk('```json\n{"reply": "Done.", "changes": [{"op": "add", "text": "x"}]}\n```'), { reply: 'Done.', changes: [{ op: 'add', text: 'x' }] });
  assert.deepEqual(parseAsk('I could not do that.'), { reply: 'I could not do that.', changes: [] });
  assert.deepEqual(parseAsk('{"reply": 3}'), { reply: '3', changes: [] });
});

test('a numbered Team note in an unlinked topic changes only the selected raw row', async () => {
  const root = tmpDir();
  const team = new PersonalMemory(root, { scope: 'team' });
  writeFileSync(join(root, 'MEMORY.md'), '# Memory\n\n- First Team note [id: aaaa]\n');
  writeFileSync(join(root, 'unlinked.md'), '# Unlinked\n\n- Chosen Team note [id: aaaa]\n');
  const panel = new MemoryPanel({ name: 'Editor', language: 'en', open: () => ({ team }), now: () => now,
    redact: String, ask: async (_system, prompt) => {
      assert.match(prompt, /Chosen Team note/);
      return JSON.stringify({ reply: 'Changed', changes: [{ op: 'edit', entry: 2, text: 'Keep the chosen title short' }] });
    } });
  const result = await panel.ask('Shorten the second Team note.', randomUUID(), () => {});
  assert.equal(result.changes[0]?.ok, true);
  assert.match(readFileSync(join(root, 'MEMORY.md'), 'utf8'), /First Team note/);
  assert.match(readFileSync(join(root, 'unlinked.md'), 'utf8'), /Keep the chosen title short/);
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

test('a secret-shaped legacy line cannot reach either memory prompt or shift a numbered note', async () => {
  const folder = join(tmpDir(), 'own');
  const own = new PersonalMemory(folder);
  const first = own.add('公開できる手順', {}, now);
  const file = join(folder, 'MEMORY.md');
  writeFileSync(file, readFileSync(file, 'utf8').replace('# Memory\n', '# Memory\n\n- password: fixture-value [id: secret-line; added: 2026-11-28]\n'));
  assert.equal(own.list(now.slice(0, 10))[0].id, 'secret-line');
  const panel = new MemoryPanel({ name: 'Editor', language: 'ja', open: () => ({ own }), now: () => now, redact: String,
    ask: async (system, prompt) => {
      assert.match(prompt, /公開できる手順/);
      assert.doesNotMatch(prompt, /fixture-value|secret-line/);
      if (system.includes('summary')) return '保存された手順があります。';
      return '{"reply":"手順を消しました。","changes":[{"op":"remove","entry":1}]}';
    } });
  assert.equal(panel.entries().entries.length, 1);
  await panel.summary(() => {});
  const answer = await panel.ask('手順を取り消してください。', 'safe-numbered-note', () => {});
  assert.equal(answer.changes[0].ok, true);
  assert.equal(own.list(now.slice(0, 10)).some(note => note.id === first.id), false);
  assert.equal(own.list(now.slice(0, 10)).some(note => note.id === 'secret-line'), true);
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

test('entry and history routes keep real notes inside the current owner lease', async t => {
  const own = new PersonalMemory(join(tmpDir(), 'own'));
  const note = own.add('青い箱', { until: '2026-12-01' }, now);
  const expired = own.add('古いメモ', { until: '2026-11-27' }, '2026-11-20T00:00:00.000Z');
  const repo = new ProfilePanelServer({ read: id => ({ id, name: 'Editor', role: '', instructions: '', revision: 1 }),
    countMemory: () => own.list(now.slice(0, 10)).length, update: () => assert.fail('profile change'),
    memoryPanel: (id, language) => {
      assert.equal(id, 'selected');
      return new MemoryPanel({ name: 'Editor', language, open: () => ({ own }), now: () => now,
        redact: String, ask: async () => assert.fail('manual edits and history do not ask the model') });
    },
  });
  t.after(() => repo.dispose());
  const lease = await repo.open('selected', () => true, () => {});
  const origin = new URL(lease.url).origin;
  const request = (route: string, value: object, from = origin) => fetch(`${origin}/api/memory-${route}`, {
    method: 'POST', body: JSON.stringify({ language: 'ja', ...value }),
    headers: { 'Content-Type': 'application/json', Origin: from, 'X-Threadbear-Profile': lease.id },
  });
  const view = await (await request('view', {})).json() as ReturnType<MemoryPanel['entries']> & { activeCount: number };
  assert.equal(view.activeCount, 1);
  assert.equal(view.entries.find(row => row.id === expired.id)?.expired, true);
  const count = await fetch(`${origin}/api/memory-count`, { headers: { 'X-Threadbear-Profile': lease.id } });
  assert.deepEqual(await count.json(), { count: view.entries.length });
  const entry = view.entries.find(row => row.id === note.id);
  assert.ok(entry);
  const pin = { scope: 'own', operationId: randomUUID(), expectedRevision: entry.revision,
    mutation: { op: 'pin', entryId: entry.id, pinned: false } };
  assert.equal((await request('change', pin, 'https://example.invalid')).status, 403);
  assert.equal((await request('change', { ...pin, botId: 'other' })).status, 400);
  assert.equal((await request('change', { ...pin, scope: 'team' })).status, 409);
  const saved = await request('change', pin);
  assert.equal(saved.status, 200);
  const receipt = z.strictObject({ revision: z.string() }).parse(await saved.json());
  assert.deepEqual(await (await request('change', pin)).json(), receipt);
  assert.equal(own.history().length, 3);
  const history = await (await request('history', {})).json() as ReturnType<MemoryPanel['history']>;
  const changed = history.rows.find(row => row.op === 'replace');
  assert.ok(changed);
  assert.equal(changed.text, '青い箱');
  const undo = { scope: 'own', expectedRevision: changed.revision, operationId: randomUUID(),
    mutation: { op: 'restore', changeId: changed.changeId } };
  assert.equal((await request('change', undo)).status, 200);
  own.erase(note.id, 'erase-panel-note', own.revision(), now, () => {});
  assert.doesNotMatch(await (await request('history', {})).text(), /青い箱/);
  repo.close(lease.id);
  assert.equal((await request('history', {})).status, 403);
  assert.equal((await request('change', undo)).status, 403);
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

test('a profile can move one note only to a destination authorized for that lease', async t => {
  const own = new PersonalMemory(join(tmpDir(), 'own'));
  own.add('移動する覚書', {}, now);
  const moves: unknown[] = [];
  const panels = new ProfilePanelServer({
    read: id => ({ id, name: 'Editor', role: '', instructions: '', revision: 1 }),
    countMemory: () => 1, update: () => assert.fail('profile change'),
    memoryPanel: (id, language) => new MemoryPanel({ name: id, language, open: () => ({ own }), now: () => now,
      redact: String, move: {
        places: scope => scope === 'own' ? [{ key: 'authorized', kind: 'group', name: 'Desk' }] : [],
        execute: input => {
          if (input.destinationKey !== 'authorized') throw new Error('Choose a destination from this panel.');
          moves.push({ id, input });
          return { sourceRevision: randomUUID(), destinationRevision: randomUUID() };
        },
      },
    }),
  });
  t.after(() => panels.dispose());
  const lease = await panels.open('selected', () => true, () => {});
  const origin = new URL(lease.url).origin;
  const request = (route: string, value: object) => fetch(`${origin}/api/memory-${route}`, {
    method: 'POST', body: JSON.stringify({ language: 'ja', ...value }),
    headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Threadbear-Profile': lease.id },
  });
  const view = await (await request('view', {})).json() as ReturnType<MemoryPanel['entries']>;
  assert.deepEqual(view.movePlaces?.own, [{ key: 'authorized', kind: 'group', name: 'Desk' }]);
  const row = view.entries[0];
  assert.ok(row.target);
  const input = { operationId: randomUUID(), scope: 'own', expectedRevision: row.revision, target: row.target, destinationKey: 'authorized' };
  assert.equal((await request('move', { ...input, destinationKey: 'unrelated' })).status, 409);
  assert.equal((await request('move', { ...input, scope: 'group' })).status, 409);
  assert.equal((await request('move', input)).status, 200);
  assert.equal(moves.length, 1);
  panels.close(lease.id);
  assert.equal((await request('move', input)).status, 403);
  assert.equal(moves.length, 1);
});

test('a Group memory lease cannot read Bot settings or another scope, and can work without a keeper', async t => {
  const group = new PersonalMemory(join(tmpDir(), 'group'), { scope: 'group' });
  const note = group.add('水曜に引き継ぐ。', {}, now);
  const server = new ProfilePanelServer({ read: () => assert.fail('Group lease must not resolve a Bot'),
    update: () => assert.fail('Group lease must not edit a Bot'), countMemory: () => 0,
    memoryPanel: () => assert.fail('Group lease must not read Bot memory') });
  t.after(() => server.dispose());
  let available = true;
  const closed: string[] = [];
  const lease = await server.openGroupMemory('docs', () => available, () => '文書班', language =>
    new MemoryPanel({ name: '文書班', language, group: true, open: () => ({ group }), now: () => now, redact: String }),
    request => closed.push(request.id));
  const origin = new URL(lease.url).origin;
  const request = (path: string, body?: object) => fetch(origin + '/api/' + path, { method: body ? 'POST' : 'GET',
    headers: { 'X-Threadbear-Profile': lease.id, ...(body && { 'Content-Type': 'application/json', Origin: origin }) },
    ...(body && { body: JSON.stringify(body) }) });
  assert.equal(new URL(lease.url).pathname, '/group-memory');
  assert.equal((await request('profile')).status, 403);
  assert.equal((await request('open-memory', {})).status, 403);
  assert.deepEqual(await (await request('group-memory')).json(), { id: 'docs', name: '文書班', group: true });
  const input = { language: 'ja', summarize: true };
  const view = z.object({ canAsk: z.boolean(), summarizing: z.boolean(), entries: z.array(z.object({ scope: z.string(), text: z.string() })) })
    .parse(await (await request('memory-view', input)).json());
  assert.equal(view.canAsk, false);
  assert.equal(view.summarizing, false);
  assert.deepEqual(view.entries, [{ scope: 'group', text: '水曜に引き継ぐ。' }]);
  assert.equal((await request('memory-question', { language: 'ja', text: 'When?', operationId: randomUUID() })).status, 409);
  const change = { language: 'ja', expectedRevision: group.revision(), operationId: randomUUID(), mutation: { op: 'remove', entryId: note.id } };
  assert.equal((await request('memory-change', { ...change, scope: 'own' })).status, 409);
  assert.equal((await request('memory-change', { ...change, scope: 'group' })).status, 200);
  assert.match(await (await request('memory-history', { language: 'ja' })).text(), /水曜に引き継ぐ/);
  available = false;
  assert.equal((await request('memory-history', { language: 'ja' })).status, 403);
  available = true;
  assert.equal((await request('group-memory/close', {})).status, 200);
  assert.deepEqual(closed, [lease.id]);
  assert.equal((await request('memory-history', { language: 'ja' })).status, 403);
});

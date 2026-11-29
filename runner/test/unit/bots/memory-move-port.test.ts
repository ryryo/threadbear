// Cases adapted from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/test/memory.test.js:2002–2098, for the pure Runner plan.
// Copyright 2026 Fei2411 and the DS Bot contributors. SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { entryId, MAIN, MEMORY_LIMITS, parseMemory } from '../../../src/bots/ported/memory-entries.js';
import { planMemoryMove, type MemoryMoveSnapshot, type MemoryMoveStep } from '../../../src/bots/ported/memory-move.js';

const today = '2026-11-26';
const text = 'The user prefers one-page reports';
const line = `- ${text} [id: c0de; added: 2026-10-01; until: 2099-06-01; pinned: user]`;
const main = (lines: string[] = [], links: string[] = []) =>
  ['# Memory', '', ...(lines.length ? [...lines, ''] : []), '## Index', ...links.map(name => `- [[${name}]]`), ''].join('\n');
const topic = (name: string, ...lines: string[]) => `# ${name}\n\n${lines.join('\n')}\n`;
const snapshot = (scope: MemoryMoveSnapshot['scope'], files: Record<string, string> = {}, erasedIds: string[] = []): MemoryMoveSnapshot => Object.freeze({
  scope: Object.freeze(scope),
  files: Object.freeze([MAIN, ...Object.keys(files).filter(file => file !== MAIN).sort()]
    .map(file => Object.freeze({ file, content: files[file] ?? '' }))),
  erasedIds: Object.freeze(erasedIds.slice()),
});
const bot = (id: string, isPrivate = false) => ({ kind: 'bot' as const, id, private: isPrivate });
const group = { kind: 'group', id: 'r1' } as const;
const team = { kind: 'team', id: 't1' } as const;
const selected = (raw = line, file: string = MAIN) => ({
  file, entryId: entryId(parseMemory(raw).entries[0]!), fingerprint: createHash('sha256').update(raw).digest('hex'),
});
const options = { target: selected(), today };
const own = () => snapshot(bot('b2'), { [MAIN]: main([line]) });
const contents = (side: MemoryMoveSnapshot) => Object.fromEntries(side.files.map(({ file, content }) => [file, content]));

// Apply only to a new fixture object. This is not a journal, recovery or concurrency test.
function apply(side: MemoryMoveSnapshot, steps: readonly MemoryMoveStep[]) {
  const files = contents(side);
  for (const step of steps) {
    if (step.action === 'write') files[step.path] = step.text;
    else delete files[step.path];
  }
  return files;
}

// DS-Bot memory.test.js:2040: same text with different details does not remove the source.
test('different metadata, a nonidentical text variant, and ambiguous destinations leave both snapshots intact', () => {
  const from = own();
  const cases: Record<string, string>[] = [
    { [MAIN]: main([line.replace('pinned: user', 'pinned: yes')]) },
    { [MAIN]: main([line.replace('The user', 'the  user')]) },
    { [MAIN]: main([line]), 'unlinked.md': topic('unlinked', line) },
    { 'unlinked.md': topic('unlinked', line.replace('2099-06-01', '2099-07-01')) },
  ];
  for (const files of cases) {
    const to = snapshot(bot('b3'), files);
    assert.throws(() => planMemoryMove(from, to, options), /different details/);
    assert.deepEqual(from, own());
    assert.deepEqual(to, snapshot(bot('b3'), files));
  }
});

test('the matching ID in an unlinked file blocks copying, even beside an exact candidate', () => {
  const from = own();
  const collision = '- Unrelated note [id: c0de]';
  for (const entries of [[], [line]]) {
    const files = { [MAIN]: main(entries), 'unlinked.md': topic('unlinked', collision) };
    const to = snapshot(group, files);
    assert.throws(() => planMemoryMove(from, to, options), /already uses this entry id/);
    assert.deepEqual(from, own());
    assert.deepEqual(to, snapshot(group, files));
  }
  const legacy = '* Legacy note number 307';
  const other = '* Legacy note number 432';
  assert.equal(selected(legacy).entryId, '1528');
  assert.equal(selected(other).entryId, '1528');
  assert.throws(() => planMemoryMove(snapshot(bot('b2'), { [MAIN]: main([legacy]) }),
    snapshot(group, { 'unlinked.md': topic('unlinked', other) }), { target: selected(legacy), today }), /already uses this entry id/);
});

test('a Team resident exact copy and an erased ID on either side refuse a move', () => {
  const from = own();
  const resident = snapshot(team, { [MAIN]: main([line]) });
  assert.throws(() => planMemoryMove(from, resident, options), /different details/);
  assert.deepEqual(resident, snapshot(team, { [MAIN]: main([line]) }));
  const erased = ['c0de'];
  const to = snapshot(bot('b3'), { [MAIN]: main([line]) }, erased);
  assert.throws(() => planMemoryMove(from, to, options), { code: 'memory/erased' });
  const retained = snapshot(bot('b2'), { [MAIN]: main([line]) }, erased);
  assert.throws(() => planMemoryMove(retained, snapshot(group), options), { code: 'memory/erased' });
  assert.deepEqual(from, own());
  assert.deepEqual(to, snapshot(bot('b3'), { [MAIN]: main([line]) }, erased));
  assert.deepEqual(retained, snapshot(bot('b2'), { [MAIN]: main([line]) }, erased));
});

// DS-Bot memory.test.js:2030–2037,2055: the pure portion of no-op and stale selection.
test('same scope is a no-op; stale, missing or duplicate selected lines do not yield a second plan', () => {
  const from = own();
  assert.equal(planMemoryMove(from, snapshot(bot('b2')), options), undefined);
  const a = snapshot(bot('b3'));
  const b = snapshot(group);
  const first = planMemoryMove(from, a, options);
  assert.ok(first && first.destination.kind === 'add');
  const next = snapshot(from.scope, apply(from, first.source.steps));
  assert.throws(() => planMemoryMove(next, b, options), { code: 'memory/no-match' });
  for (const entries of [[line, line], [line.replace('pinned: user', 'pinned: yes')]]) {
    const invalid = snapshot(bot('b2'), { [MAIN]: main(entries) });
    assert.throws(() => planMemoryMove(invalid, b, options), { code: 'memory/no-match' });
    assert.deepEqual(invalid, snapshot(bot('b2'), { [MAIN]: main(entries) }));
  }
  const unknown = snapshot({ kind: 'project', id: 'unknown' } as unknown as MemoryMoveSnapshot['scope']);
  assert.throws(() => planMemoryMove(from, unknown, options), /Choose where/);
  assert.deepEqual(from, own());
  assert.deepEqual(a, snapshot(bot('b3')));
  assert.deepEqual(b, snapshot(group));
});

// DS-Bot memory.test.js:2002: Bot → Bot → Team → Bot, with the same ID, expiry and pin.
test('moves the whole entry between Bot scopes and the Team shared topic, then removes the empty topic and link', () => {
  const raw = '  * Coder drafts in plain words  [Extra-Note: keep this; Id: 41af; until: 2099-01-01; pinned: user; source: memory panel]  ';
  const canonical = '- Coder drafts in plain words [id: 41af; extra-note: keep this; until: 2099-01-01; pinned: user; source: memory panel]';
  const origin = snapshot(bot('b2'), { [MAIN]: main([raw]) });
  const emptyBot = snapshot(bot('b3'));
  const out = planMemoryMove(origin, emptyBot, { target: selected(raw), today });
  assert.ok(out && out.destination.kind === 'add');
  assert.equal(out.source.row.before, raw);
  assert.equal(out.destination.row.after, canonical);
  assert.deepEqual(apply(origin, out.source.steps), { [MAIN]: '# Memory\n\n\n## Index\n' });
  const there = apply(emptyBot, out.destination.steps);
  assert.deepEqual(there, { [MAIN]: main([canonical]) });
  assert.deepEqual(parseMemory(there[MAIN]).entries[0]?.meta, {
    id: '41af', 'extra-note': 'keep this', until: '2099-01-01', pinned: 'user', source: 'memory panel',
  });
  const nextBot = snapshot(bot('b3'), there);
  const emptyTeam = snapshot(team);
  const share = planMemoryMove(nextBot, emptyTeam, { target: selected(canonical), today });
  assert.ok(share && share.destination.kind === 'add');
  assert.equal(share.destination.row.file, 'shared.md');
  assert.deepEqual(apply(nextBot, share.source.steps), { [MAIN]: '# Memory\n\n\n## Index\n' });
  const shared = apply(emptyTeam, share.destination.steps);
  assert.deepEqual(shared, { [MAIN]: main([], ['shared']), 'shared.md': topic('shared', canonical) });
  assert.deepEqual(parseMemory(shared[MAIN]).entries, []);
  const back = planMemoryMove(snapshot(team, shared), snapshot(bot('b2')), { target: selected(canonical, 'shared.md'), today });
  assert.ok(back && back.destination.kind === 'add');
  assert.deepEqual(back.source.steps, [{ action: 'remove', path: 'shared.md' }, { action: 'write', path: MAIN, text: main() }]);
  assert.equal(back.source.row.removedTopic, true);
  assert.deepEqual(back.destination.steps, [{ action: 'write', path: MAIN, text: main([canonical]) }]);
  assert.equal(entryId(parseMemory(back.destination.row.after).entries[0]!), '41af');
  assert.deepEqual(origin, snapshot(bot('b2'), { [MAIN]: main([raw]) }));
  assert.deepEqual(nextBot, snapshot(bot('b3'), there));
  assert.deepEqual(emptyTeam, snapshot(team));
});

// DS-Bot memory.test.js:2068: exact adoption means no destination bytes or add row.
test('adopts the only complete match even in an unlinked topic, with the actual destination raw fingerprint', () => {
  const from = own();
  const raw = ` * ${line.slice(2)}  `;
  const saved = topic('unlinked', raw, '- Unrelated archived note [id: 0ff1]').replace(/\n/g, '\r\n');
  const to = snapshot(bot('b3'), { [MAIN]: main(), 'unlinked.md': saved });
  const plan = planMemoryMove(from, to, options);
  assert.ok(plan);
  assert.deepEqual(plan.destination, { kind: 'adopt', steps: [], target: selected(raw, 'unlinked.md') });
  assert.deepEqual(apply(to, plan.destination.steps), contents(to));
  assert.equal(contents(to)['unlinked.md'], saved);
  assert.deepEqual(apply(from, plan.source.steps), { [MAIN]: '# Memory\n\n\n## Index\n' });
  assert.deepEqual(from, own());
});

test('writes a legacy display ID and keeps a different raw row with that ID in the source', () => {
  const other = '- Legacy note number 307';
  const raw = '  * Legacy note number 432  ';
  const from = snapshot(group, { [MAIN]: main([other, raw]) });
  const to = snapshot(bot('b2'));
  const plan = planMemoryMove(from, to, { target: selected(raw), today });
  assert.ok(plan && plan.destination.kind === 'add');
  assert.equal(plan.source.row.before, raw);
  assert.deepEqual(apply(from, plan.source.steps), { [MAIN]: main([other]) });
  assert.equal(plan.destination.row.after, '- Legacy note number 432 [id: 1528]');
  assert.equal(entryId(parseMemory(plan.destination.row.after).entries[0]!), '1528');
});

// DS-Bot memory.test.js:2083: the selected private entry is the only thing the shared side sees.
test('keeps Private source rows and references out of the destination change', () => {
  const privateFact = '- A private fact [id: 4101]';
  const share = '- A fact to share [id: 4102; source: memory panel; by: user]';
  const privateBot = bot('private-bot', true);
  const from = snapshot(privateBot, { [MAIN]: main([privateFact]), 'private-topic.md': topic('private-topic', share) });
  const to = snapshot(team);
  const plan = planMemoryMove(from, to, { target: selected(share, 'private-topic.md'), today });
  assert.ok(plan && plan.destination.kind === 'add');
  assert.deepEqual(plan.destination.row, { op: 'add', file: 'shared.md', actor: 'user', actorName: 'user', after: share });
  assert.doesNotMatch(JSON.stringify(plan.destination), /A private fact|private-bot|private-topic|sourceThreadId|sourceTurnId|sourceSeq/);
  assert.deepEqual(apply(to, plan.destination.steps), { [MAIN]: main([], ['shared']), 'shared.md': topic('shared', share) });
  assert.deepEqual(apply(from, plan.source.steps), { [MAIN]: main([privateFact]) });
  assert.deepEqual(plan.source.row, { op: 'remove', file: 'private-topic.md', actor: 'user', actorName: 'user', before: share, removedTopic: true });
  for (const meta of ['source: part 2 #7', 'by: Private Bot', 'source-thread-id: private-thread', 'extra: private-bot']) {
    const unsafe = `- A fact to share [id: 4102; ${meta}]`;
    const before = snapshot(privateBot, { [MAIN]: main([privateFact, unsafe]) });
    const existing = snapshot(team, { 'shared.md': topic('shared', unsafe) });
    assert.throws(() => planMemoryMove(before, to, { target: selected(unsafe), today }), /Private.*source/i);
    assert.throws(() => planMemoryMove(before, existing, { target: selected(unsafe), today }), /Private.*source/i);
    assert.deepEqual(before, snapshot(privateBot, { [MAIN]: main([privateFact, unsafe]) }));
    assert.deepEqual(existing, snapshot(team, { 'shared.md': topic('shared', unsafe) }));
  }
  assert.deepEqual(from, snapshot(privateBot, { [MAIN]: main([privateFact]), 'private-topic.md': topic('private-topic', share) }));
  assert.deepEqual(to, snapshot(team));
});

test('keeps a handwritten topic and its link; moves to the first Team topic with room without changing residents', () => {
  const prose = '> Keep the topic description.';
  const from = snapshot(group, { [MAIN]: main([], ['notes']), 'notes.md': topic('notes', prose, line) });
  const resident = '- Always answer in Japanese [id: 8765]';
  const parts = { [MAIN]: main([resident], ['shared']), 'shared.md': topic('shared', 'x'.repeat(16_000)) };
  const to = snapshot(team, parts);
  const plan = planMemoryMove(from, to, { target: selected(line, 'notes.md'), today, residentLimit: 1 });
  assert.ok(plan && plan.destination.kind === 'add');
  assert.equal(plan.source.row.removedTopic, undefined);
  assert.deepEqual(apply(from, plan.source.steps), { [MAIN]: main([], ['notes']), 'notes.md': topic('notes', prose) });
  assert.deepEqual(apply(to, plan.destination.steps), { ...parts, [MAIN]: main([resident], ['shared', 'shared-2']), 'shared-2.md': topic('shared-2', line) });
  assert.deepEqual(to, snapshot(team, parts));
});

test('writes to an already linked Team topic without rewriting the Index, then adopts a unique copy there', () => {
  const raw = '- 発版前に実機確認 [id: 7ace; until: 2099-01-01; pinned: user; source: memory panel]';
  const from = snapshot(group, { 'orphan.md': topic('orphan', raw) });
  const files = { [MAIN]: main([], ['shared']).replace(/\n/g, '\r\n'), 'shared.md': topic('shared', line) };
  const to = snapshot(team, files);
  const options = { target: selected(raw, 'orphan.md'), today };
  const add = planMemoryMove(from, to, options);
  assert.ok(add && add.destination.kind === 'add');
  assert.deepEqual(add.source.steps, [{ action: 'remove', path: 'orphan.md' }]);
  assert.deepEqual(add.destination.steps, [{ action: 'write', path: 'shared.md', text: topic('shared', line, raw) }]);
  const after = snapshot(team, apply(to, add.destination.steps));
  const adopt = planMemoryMove(from, after, options);
  assert.ok(adopt);
  assert.deepEqual(adopt.destination, { kind: 'adopt', target: selected(raw, 'shared.md'), steps: [] });
  assert.equal(contents(after)[MAIN], files[MAIN]);
  assert.deepEqual(from, snapshot(group, { 'orphan.md': topic('orphan', raw) }));
  assert.deepEqual(to, snapshot(team, files));
});

test('Bot and Group resident overflow keeps the new row and pins and moves expired then oldest raw rows', () => {
  const from = own();
  const pinned = '- Stay [id: f001; added: 2020-01-01; pinned: user]';
  const newer = '- Newer [id: f002; added: 2026-10-02]';
  const oldest = '- Oldest [id: f003; added: 2026-10-01]';
  const expired = '* Ended [id: f004; added: 2026-11-25; until: 2026-11-25]';
  const saved = '- Already there [id: f005]';
  const files = {
    [MAIN]: main([pinned, newer, oldest, expired], ['earlier']),
    'earlier.md': topic('earlier', 'x'.repeat(16_000)),
    'earlier-2.md': topic('earlier-2', saved),
  };
  for (const scope of [bot('b3'), group]) {
    const to = snapshot(scope, files);
    const plan = planMemoryMove(from, to, { ...options, residentLimit: 'StayNewer'.length + text.length });
    assert.ok(plan && plan.destination.kind === 'add');
    assert.deepEqual(plan.destination.row.moved, [expired, oldest]);
    assert.deepEqual(plan.destination.row.movedTo, ['earlier-2.md']);
    assert.deepEqual(apply(to, plan.destination.steps), {
      ...files, [MAIN]: main([pinned, newer, line], ['earlier', 'earlier-2']), 'earlier-2.md': topic('earlier-2', saved, expired, oldest),
    });
    assert.deepEqual(to, snapshot(scope, files));
  }
  const tooSmall = planMemoryMove(from, snapshot(group, { [MAIN]: main([pinned]) }), { ...options, residentLimit: 1 });
  assert.ok(tooSmall && tooSmall.destination.kind === 'add');
  assert.deepEqual(tooSmall.destination.steps, [{ action: 'write', path: MAIN, text: main([pinned, line]) }]);
  assert.equal(tooSmall.destination.row.moved, undefined);
});

test('uses the scope resident defaults rather than the Team budget for Bot and Group moves', () => {
  const from = own();
  for (const kind of ['bot', 'group'] as const) {
    const cap = MEMORY_LIMITS[kind];
    const payload = '字'.repeat(cap - text.length);
    const old = `- ${payload} [id: 1234; added: 2026-11-26]`;
    const scope = kind === 'bot' ? bot('b3') : group;
    const before = snapshot(scope, { [MAIN]: main([old]) });
    const limit = planMemoryMove(from, before, options);
    assert.ok(limit && limit.destination.kind === 'add');
    assert.deepEqual(apply(before, limit.destination.steps), { [MAIN]: main([old, line]) });
    const extra = old.replace(payload, `${payload}字`);
    const over = snapshot(scope, { [MAIN]: main([extra]) });
    const spill = planMemoryMove(from, over, options);
    assert.ok(spill && spill.destination.kind === 'add');
    assert.deepEqual(apply(over, spill.destination.steps), { [MAIN]: main([line], ['earlier']), 'earlier.md': topic('earlier', extra) });
  }
});

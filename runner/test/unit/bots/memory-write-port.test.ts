// Cases adapted from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/test/memory.test.js L19–61, L219–257, L894–939, L1825–1843,
// L1930–1940, L1964–2000, and L2389–2423.
// Copyright 2026 Fei2411 and the DS Bot contributors. SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanTopic, MAIN, MEMORY_LIMITS, parseMemory } from '../../../src/bots/ported/memory-entries.js';
import { planMemoryWrite, type MemoryWriteChange, type MemoryWriteOptions, type MemoryWriteSnapshot } from '../../../src/bots/ported/memory-write.js';

const born = { today: '2026-10-09', source: 'part 1 #10', newId: 'a001', residentLimit: MEMORY_LIMITS.bot };
const main = (content = '# Memory\n\n## Index\n') => ({ file: MAIN, content });
const topic = (name: string, content: string) => ({ file: `${name}.md`, content });

function planned(snapshot: MemoryWriteSnapshot, change: MemoryWriteChange, options: MemoryWriteOptions = born) {
  const plan = planMemoryWrite(snapshot, change, options);
  assert.ok(plan.changed, plan.message);
  return plan;
}

function apply(snapshot: MemoryWriteSnapshot, plan: ReturnType<typeof planned>): MemoryWriteSnapshot {
  const files = new Map(snapshot.map(({ file, content }) => [file, content]));
  for (const step of plan.steps) {
    if (step.action === 'write') files.set(step.path, step.text);
    else files.delete(step.path);
  }
  return [...files].map(([file, content]) => ({ file, content }));
}

const entriesIn = (snapshot: MemoryWriteSnapshot, file: string = MAIN) => parseMemory(snapshot.find(item => item.file === file)?.content ?? '').entries;

test('remember saves one note with its born source, date and user pin; replace refreshes source, date and expiry, not its ID, pin or slot', () => {
  const snapshot = [main()];
  const add = planned(snapshot, { op: 'add', text: '  - * User prefers  short\nreplies [source: forged] ', until: '2026-11-01', pin: true });
  const before = '- User prefers short replies [id: a001; source: part 1 #10; added: 2026-10-09; until: 2026-11-01; pinned: user]';
  assert.deepEqual(add.row, { op: 'add', file: MAIN, after: before });
  assert.match(add.message, /^Saved to your memory, in MEMORY\.md/);
  const saved = apply(snapshot, add);
  const duplicate = planMemoryWrite(saved, { op: 'add', text: 'user prefers  SHORT replies', topic: 'Travel' }, born);
  assert.equal(duplicate.changed, false);
  assert.match(duplicate.message, /Already in your memory \(MEMORY\.md\).*Nothing changed/);
  assert.ok(!('steps' in duplicate) && !('row' in duplicate));

  const replace = planned(saved, { op: 'replace', entry: 'A001', text: 'User prefers detailed replies' },
    { ...born, source: 'part 2 #14', today: '2026-10-10' });
  const [note] = entriesIn(apply(saved, replace));
  assert.equal(note.line, 2);
  assert.equal(note.text, 'User prefers detailed replies');
  assert.deepEqual(note.meta, { id: 'a001', source: 'part 2 #14', added: '2026-10-10', pinned: 'user' });
  assert.deepEqual(replace.row, { op: 'replace', file: MAIN, before,
    after: '- User prefers detailed replies [id: a001; source: part 2 #14; added: 2026-10-10; pinned: user]' });
  const removed = planned(apply(saved, replace), { op: 'remove', entry: 'detailed' });
  assert.deepEqual(removed.row, { op: 'remove', file: MAIN, before: replace.row.after });
  assert.match(removed.message, /The change log keeps a copy/);
  assert.equal(entriesIn(apply(apply(saved, replace), removed)).length, 0);
  assert.deepEqual(snapshot, [main()]);
});

test('selectors prioritize ID and exact text; colliding IDs and exact text fail unless narrowed', () => {
  const snapshot = [main('- Likes tea [id: a001]\n- a001 [id: ffff]\n- Likes green tea\n'),
    topic('travel', '- Window seat [id: a001]\n- likes  tea [id: b001]\n')];
  for (const entry of ['a001', 'LIKES tea', 'tea', '   ', 'no match']) {
    assert.throws(() => planMemoryWrite(snapshot, { op: 'remove', entry }, born), { code: 'memory/no-match' });
    assert.throws(() => planMemoryWrite(snapshot, { op: 'replace', entry, text: 'new' }, born), { code: 'memory/no-match' });
  }
  assert.throws(() => planMemoryWrite(snapshot, { op: 'remove', entry: 'tea', topic: 'work' }, born), /no topic \[\[work\]\]/);
  const replace = planned(snapshot, { op: 'replace', entry: 'a001', topic: ' [[Travel.md]] ', text: 'Aisle seat', until: '2026-12-01' });
  const [note] = entriesIn(apply(snapshot, replace), 'travel.md');
  assert.deepEqual(note.meta, { id: 'a001', source: born.source, added: born.today, until: '2026-12-01' });
  assert.equal(replace.row.before, '- Window seat [id: a001]');
  assert.equal(planned(snapshot.slice(0, 1), { op: 'remove', entry: 'a001' }).row.before, '- Likes tea [id: a001]');
  assert.equal(planned(snapshot.slice(0, 1), { op: 'remove', entry: 'likes tea' }).row.before, '- Likes tea [id: a001]');
  const legacy = planned([main('- legacy text\n')], { op: 'replace', entry: 'legacy', text: 'amended' });
  const id = legacy.entryId;
  assert.match(id, /^[a-f0-9]{4}$/);
  assert.equal(entriesIn(apply([main('- legacy text\n')], legacy))[0].meta?.id, id);
  assert.equal(planned(apply([main('- legacy text\n')], legacy), { op: 'remove', entry: id }).row.before, legacy.row.after);
});

test('remember links a fresh topic in the same intent; unlinked topics still deduplicate', () => {
  const snapshot = [main(), topic('old', '- Flies from Hangzhou [id: a002]\n')];
  const duplicate = planMemoryWrite(snapshot, { op: 'add', text: 'Flies from  Hangzhou', topic: 'Travel' }, born);
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.file, 'old.md');
  const add = planned(snapshot, { op: 'add', text: 'Prefers window seats', topic: 'Travel' });
  assert.deepEqual(add.steps, [
    { action: 'write', path: 'travel.md', text: `# travel\n\n${add.row.after}\n` },
    { action: 'write', path: MAIN, text: '# Memory\n\n## Index\n- [[travel]]\n' },
  ]);
  assert.throws(() => planMemoryWrite(snapshot, { op: 'add', text: 'A note', topic: '../up' }, born), { code: 'memory/refused' });
  assert.throws(() => planMemoryWrite(snapshot, { op: 'add', text: '  \n  ' }, born), { code: 'memory/empty' });
  assert.throws(() => planMemoryWrite(snapshot, { op: 'add', text: '🚆'.repeat(151) }, born), { code: 'memory/refused' });
  assert.throws(() => planMemoryWrite(snapshot, { op: 'add', text: 'pwd: fixture' }, born), { code: 'memory/refused' });
});

test('ordinary forget plans topic deletion and Index unlink together, preserving prose and non-Index links', () => {
  const original = '# Memory\n\nHandwritten main prose.\n- [[travel]]\n\n## Index\n- [[travel]]\n* [[ travel ]]\n- [[work]]\n- Read about [[travel]] here, then see [[work]].\n';
  const before = '* Window seats [id: a001; source: part 1 #10]';
  const snapshot = [main(original), topic('travel', `# Travel\n\n${before}\n\n## Notes\n`), topic('work', '# Work\n')];
  const remove = planned(snapshot, { op: 'remove', entry: 'window' });
  assert.deepEqual(remove.steps, [
    { action: 'remove', path: 'travel.md' },
    { action: 'write', path: MAIN, text: '# Memory\n\nHandwritten main prose.\n- [[travel]]\n\n## Index\n- [[work]]\n- Read about  here, then see [[work]].\n' },
  ]);
  assert.deepEqual(remove.row, { op: 'remove', file: 'travel.md', before, removedTopic: true });
  assert.equal(snapshot[0].content, original);
  assert.ok(!apply(snapshot, remove).some(file => file.file === 'travel.md'));

  const prose = [main(original), topic('travel', `# Travel\n\n${before}\n\nHandwritten itinerary.\n`)];
  const kept = planned(prose, { op: 'remove', entry: 'window', topic: 'travel' });
  assert.deepEqual(kept.steps, [{ action: 'write', path: 'travel.md', text: '# Travel\n\n\nHandwritten itinerary.\n' }]);
  assert.deepEqual(kept.row, { op: 'remove', file: 'travel.md', before });
});

test('Team defaults to shared, always permits a resident replacement but never moves a topic, and forget has no always gate', () => {
  const team = { ...born, team: true, residentLimit: MEMORY_LIMITS.team };
  const snapshot = [main('- Resident note [id: a003]\n')];
  const shared = planned(snapshot, { op: 'add', text: 'Find this in recall' }, team);
  assert.equal(shared.file, 'shared.md');
  assert.throws(() => planned(snapshot, { op: 'replace', entry: 'resident', text: 'New resident' }, team), { code: 'memory/denied' });
  assert.equal(planned(snapshot, { op: 'replace', entry: 'resident', text: 'New resident', always: true }, team).file, MAIN);
  assert.equal(planned(snapshot, { op: 'remove', entry: 'resident' }, team).row.op, 'remove');
  assert.equal(planned(snapshot, { op: 'add', text: 'New resident', topic: 'ignored', always: true }, team).file, MAIN);
  assert.equal(planned(apply(snapshot, shared), { op: 'replace', entry: 'recall', text: 'Still in recall', always: true }, team).file, 'shared.md');
});

test('full topics continue until the non-Team cap; resident overflow protects pins and moves the oldest in one plan', () => {
  const full = topic('travel', `# travel\n${'x'.repeat(16_000)}\n`);
  const snapshot = [main(), full];
  assert.equal(planned(snapshot, { op: 'add', text: 'One fact', topic: 'travel' }).file, 'travel-2.md');
  const capped = [...snapshot, ...Array.from({ length: 39 }, (_, at) => topic(`other-${at}`, ''))];
  assert.equal(planned(capped, { op: 'add', text: 'One fact', topic: 'travel' }).file, MAIN);
  assert.equal(planned(capped, { op: 'add', text: 'One fact', topic: 'travel' }, { ...born, team: true }).file, 'travel-2.md');

  const oldest = '- Old note [id: a002; added: 2025-01-01]';
  const pinned = '- Pin [id: a003; added: 2024-01-01; pinned: yes]';
  const small = [main(`# Memory\n\n${oldest}\n${pinned}\n\n## Index\n`)];
  const add = planned(small, { op: 'add', text: 'New note' }, { ...born, residentLimit: 11 });
  assert.deepEqual(add.steps.map(step => step.path), [MAIN, 'earlier.md']);
  const live = apply(small, add);
  assert.deepEqual(entriesIn(live).map(entry => entry.text), ['Pin', 'New note']);
  assert.deepEqual(entriesIn(live, 'earlier.md').map(entry => entry.text), ['Old note']);
  assert.deepEqual(add.row, { op: 'add', file: MAIN, after: add.row.after, moved: [oldest], movedTo: ['earlier.md'] });
});

test('long full topics with the same prefix do not share a continuation', () => {
  const prefix = '旅'.repeat(46);
  const travel = `${prefix}-a`;
  const work = `${prefix}-b`;
  const snapshot = [main(), topic(travel, 'x'.repeat(16_000)), topic(work, 'x'.repeat(16_000))];
  const first = planned(snapshot, { op: 'add', text: 'Itinerary', topic: travel });
  const saved = apply(snapshot, first);
  const second = planned(saved, { op: 'add', text: 'Work plan', topic: work }, { ...born, newId: 'a002' });
  assert.notEqual(second.file, first.file);
  assert.equal(`${cleanTopic(first.file)}.md`, first.file);
  assert.equal(`${cleanTopic(second.file)}.md`, second.file);
  const third = planned(apply(saved, second), { op: 'add', text: 'Reservation', topic: travel }, { ...born, newId: 'a003' });
  assert.equal(third.file, first.file);
});

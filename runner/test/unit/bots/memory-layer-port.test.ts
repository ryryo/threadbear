// Cases adapted from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/test/memory.test.js and test/memory-pending.test.js, for the pure Runner plan.
// Copyright 2026 Fei2411 and the DS Bot contributors. SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { entryId, MAIN, parseMemory } from '../../../src/bots/ported/memory-entries.js';
import { planTeamMemoryLayer, teamLayerEntryFingerprint } from '../../../src/bots/ported/memory-layer.js';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
// @ts-expect-error The original journal module has no declaration.
import { MemoryJournal } from '../../../src/bots/ported/memory-journal.js';
import type { MemoryLayerPlan } from '../../../src/bots/ported/memory-layer.js';
// @ts-expect-error The existing JS pending-record codec has no declaration.
import { record, serialize } from '../../../src/bots/ported/memory-pending.js';

const today = '2026-11-26';
const text = 'Coder knows the build';
const line = `  * ${text}  [AnNote: keep this; until: 2099-01-01; pinned: user; id: c0de]  `;
const other = '- Reviews go through Coder [id: abcd]';
const main = (entries: string[] = [], links: string[] = []) =>
  ['# Memory', '', ...(entries.length ? [...entries, ''] : []), '## Index', ...links.map(topic => `- [[${topic}]]`), ''].join('\n');
// Removing the last resident bullet in DS Bot leaves both surrounding blank lines.
const emptiedMain = (links: string[]) => main([], links).replace('# Memory\n\n', '# Memory\n\n\n');
const topic = (name: string, ...lines: string[]) => `# ${name}\n\n${lines.join('\n')}\n`;
const snapshot = (files: Record<string, string>) => Object.freeze([
  MAIN, ...Object.keys(files).filter(file => file !== MAIN).sort(),
].map(file => Object.freeze({ file, content: files[file] })));
const linesOf = (content: string) => {
  const { lines, entries } = parseMemory(content);
  return entries.map(entry => lines[entry.line]);
};

test('Team layer journals a selected unlinked note once and recovers it after publication is interrupted', t => {
  const home = mkdtempSync(join(tmpdir(), 'tb-team-layer-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, MAIN), main([]));
  writeFileSync(join(home, 'unlinked.md'), topic('unlinked', line));
  const time = today + 'T15:00:00Z';
  const memory = new PersonalMemory(home, { scope: 'team' });
  const selected = memory.panelEntries(today).entries.find(entry => entry.id === 'c0de');
  assert.deepEqual(selected?.target, { file: 'unlinked.md', entryId: 'c0de', fingerprint: teamLayerEntryFingerprint(line) });
  assert.equal(memory.panelEntries(today).size, 0);
  const target = selected!.target!;
  const input = { op: 'layer' as const, target, always: true };
  let protect = 0;
  const guarded = () => { protect++; };
  assert.throws(() => memory.changeLayer(input, 'promote', 'empty', time, () => { throw new Error('old supervisor'); }), /old supervisor/);
  assert.equal(existsSync(join(home, 'pending.json')), false);
  const fault = t.mock.method(MemoryJournal.prototype, 'finish', () => { throw new Error('interruption'); });
  assert.throws(() => memory.changeLayer(input, 'promote', 'empty', time, guarded), /interruption/);
  assert.ok(existsSync(join(home, 'pending.json')));
  fault.mock.restore();
  const reopened = new PersonalMemory(home, { scope: 'team' });
  const first = reopened.changeLayer(input, 'promote', 'empty', time, guarded);
  assert.equal(protect, 1);
  assert.equal(existsSync(join(home, 'pending.json')), false);
  assert.equal(existsSync(join(home, 'unlinked.md')), false);
  assert.deepEqual(linesOf(readFileSync(join(home, MAIN), 'utf8')), [line]);
  assert.equal(reopened.panelEntries(today).size, text.length);
  assert.equal(reopened.history().length, 1);
  assert.equal(reopened.history()[0]?.op, 'move');
  assert.throws(() => reopened.restore(first.revision, time), /not in the memory history/i);
  assert.throws(() => reopened.changeLayer({ ...input, always: false }, 'promote', 'empty', time, guarded), /different change/);
  const resident = reopened.panelEntries(today).entries[0]!.target!;
  assert.throws(() => reopened.changeLayer({ op: 'layer', target: resident, always: false }, 'demote', 'empty', time, guarded), /Reload/);
  const second = reopened.changeLayer({ op: 'layer', target: resident, always: false }, 'demote', first.revision, time, guarded);
  assert.equal(reopened.panelEntries(today).entries[0]?.topic, 'shared');
  reopened.erase('c0de', 'erase', second.revision, time, guarded);
  assert.doesNotMatch(readFileSync(join(home, 'journal.jsonl'), 'utf8'), /Coder knows the build/);
  assert.throws(() => new PersonalMemory(home).changeLayer(input, 'wrong-scope', 'empty', time, guarded), /Only Team/);
});

test('exact selection moves the chosen raw row even when another file has the same legacy id', () => {
  const earlier = '- A different note [id: 1528]';
  const chosen = '- The note the owner chose [id: 1528]';
  const before = { [MAIN]: main([earlier], ['shared']), 'shared.md': topic('shared', chosen) };
  const target = { file: 'shared.md', entryId: '1528', fingerprint: createHash('sha256').update(chosen).digest('hex') };
  const promoted = planTeamMemoryLayer(snapshot(before), { target, always: true, today });
  assert.ok(promoted);
  assert.deepEqual(linesOf(apply(before, promoted)[MAIN]), [earlier, chosen]);
  assert.throws(() => planTeamMemoryLayer(snapshot(before), { target: { ...target, file: 'missing.md' }, always: true, today }), /selected/i);
  assert.throws(() => planTeamMemoryLayer(snapshot({ ...before, 'shared.md': topic('shared', chosen, chosen) }),
    { target, always: true, today }), /selected/i);
  assert.throws(() => planTeamMemoryLayer(snapshot(before), { topic: '../shared', text: '1528', always: true, today }), /topic/i);
});

// An in-memory stand-in for applying the planned steps, not Journal recovery or a live update.
function apply(files: Record<string, string>, plan: MemoryLayerPlan) {
  const after = { ...files };
  for (const step of plan.steps) {
    if (step.action === 'write') after[step.path] = step.text;
    else delete after[step.path];
  }
  return after;
}

// DS-Bot memory.test.js:1825,1916,1964 (only the saved layer and its resident delta).
test('promotion and demotion keep the raw row and report exact resident deltas', () => {
  const resident = '- Always answer in Chinese [id: a123]';
  const unrelated = topic('notes', '- Launch is on Friday');
  const before = {
    [MAIN]: main([resident], ['shared', 'notes']),
    'shared.md': topic('shared', line, other),
    'notes.md': unrelated,
  };
  const up = planTeamMemoryLayer(snapshot(before), { topic: ' [[Shared.md]] ', text, always: true, today });
  assert.ok(up);
  assert.deepEqual(up.steps.map(({ action, path }) => [action, path]), [['write', 'shared.md'], ['write', MAIN]]);
  assert.deepEqual(up.row, {
    op: 'move', scope: 'team', file: 'shared.md', to: MAIN, actor: 'user', actorName: 'user', after: line,
    mainChanges: [{ after: line }],
  });
  const promoted = apply(before, up);
  assert.deepEqual(promoted, { [MAIN]: main([resident, line], ['shared', 'notes']), 'shared.md': topic('shared', other), 'notes.md': unrelated });
  const entry = parseMemory(promoted[MAIN]).entries[1];
  assert.equal(entryId(entry), 'c0de');
  assert.deepEqual(entry.meta, { annote: 'keep this', until: '2099-01-01', pinned: 'user', id: 'c0de' });
  const down = planTeamMemoryLayer(snapshot(promoted), { text: 'c0de', always: false, today });
  assert.ok(down);
  assert.deepEqual(down.steps.map(({ action, path }) => [action, path]), [['write', 'shared.md'], ['write', MAIN]]);
  assert.deepEqual(down.row, {
    op: 'move', scope: 'team', file: MAIN, to: 'shared.md', actor: 'user', actorName: 'user', after: line,
    mainChanges: [{ before: line }],
  });
  assert.deepEqual(apply(promoted, down), { ...before, 'shared.md': topic('shared', other, line) });
});

// DS-Bot memory.test.js:1964,2002 (same-layer no-op, last line and link).
test('promotion removes only an empty source topic and its link; repeat does not write', () => {
  const before = { [MAIN]: main([], ['shared', 'notes']), 'shared.md': topic('shared', line), 'notes.md': topic('notes', other) };
  const files = snapshot(before);
  assert.equal(planTeamMemoryLayer(files, { topic: 'shared', text, always: false, today }), undefined);
  const up = planTeamMemoryLayer(files, { topic: 'shared', text, always: true, today });
  assert.ok(up);
  assert.deepEqual(up.steps, [{ action: 'remove', path: 'shared.md' }, { action: 'write', path: MAIN, text: main([line], ['notes']) }]);
  const promoted = apply(before, up);
  assert.deepEqual(promoted, { [MAIN]: main([line], ['notes']), 'notes.md': before['notes.md'] });
  assert.equal(planTeamMemoryLayer(snapshot(promoted), { text, always: true, today }), undefined);
  const down = planTeamMemoryLayer(snapshot(promoted), { text, always: false, today });
  assert.ok(down);
  assert.deepEqual(apply(promoted, down), { ...before, [MAIN]: emptiedMain(['notes', 'shared']) });
});

test('a topic with hand-written prose is not empty after its last entry moves', () => {
  const prose = '> Build details go here.';
  const before = { [MAIN]: main([], ['shared']), 'shared.md': topic('shared', prose, line) };
  const up = planTeamMemoryLayer(snapshot(before), { topic: 'shared', text, always: true, today });
  assert.ok(up);
  assert.deepEqual(apply(before, up), { [MAIN]: main([line], ['shared']), 'shared.md': topic('shared', prose) });
});

// DS-Bot memory.test.js:1930,2409: full names roll over; team does not use the 40-topic cap.
test('demotion checks unlinked same-name files and uses the first numbered topic with room', () => {
  const sameNames = {
    'shared.md': topic('shared', 'x'.repeat(16_000)),
    'shared-2.md': topic('shared-2', other),
    'shared-3.md': topic('shared-3', '- A later topic'),
  };
  const extras = Object.fromEntries(Array.from({ length: 40 }, (_, at) => [`topic-${at}.md`, topic(`topic-${at}`, `- Kept ${at}`)]));
  const before = { [MAIN]: main([line], ['shared-3']), ...sameNames, ...extras };
  const down = planTeamMemoryLayer(snapshot(before), { text, always: false, today });
  assert.ok(down);
  assert.deepEqual(apply(before, down), { ...before, [MAIN]: emptiedMain(['shared-3', 'shared-2']), 'shared-2.md': topic('shared-2', other, line) });

  const saturated = { ...before, 'shared-2.md': topic('shared-2', 'y'.repeat(16_000)), 'shared-3.md': topic('shared-3', 'z'.repeat(16_000)) };
  const next = planTeamMemoryLayer(snapshot(saturated), { text, always: false, today });
  assert.ok(next);
  assert.deepEqual(apply(saturated, next), { ...saturated, [MAIN]: emptiedMain(['shared-3', 'shared-4']), 'shared-4.md': topic('shared-4', line) });
});

// DS-Bot memory.test.js:1825,1795,2389: body text only; expired first, then oldest non-pinned.
test('promotion spends the resident budget on text and moves only the oldest eligible raw rows', () => {
  const pinned = '- Stay [id: f001; added: 2020-01-01; pinned: user]';
  const newer = '- Newer [id: f002; added: 2026-10-02]';
  const oldest = '- Oldest [id: f003; added: 2026-10-01]';
  const expired = '* Ended [id: f004; added: 2026-11-25; until: 2026-11-25]';
  const residentLimit = 'StayNewer'.length + text.length;
  const before = {
    [MAIN]: main([pinned, newer, oldest, expired], ['shared', 'earlier', 'notes']),
    'shared.md': topic('shared', line, other),
    'earlier.md': topic('earlier', 'x'.repeat(16_000)),
    'earlier-2.md': topic('earlier-2', '- Already there [id: f005]'),
    'notes.md': topic('notes', '- Launch is on Friday'),
  };
  const up = planTeamMemoryLayer(snapshot(before), { topic: 'shared', text, always: true, today, residentLimit });
  assert.ok(up);
  assert.deepEqual(apply(before, up), {
    ...before,
    [MAIN]: main([pinned, newer, line], ['shared', 'earlier', 'notes', 'earlier-2']),
    'shared.md': topic('shared', other),
    'earlier-2.md': topic('earlier-2', '- Already there [id: f005]', expired, oldest),
  });
  assert.deepEqual(up.row.mainChanges, [{ before: oldest }, { before: expired }, { after: line }]);
  // With a row ending today it is not expired; one eviction is enough in this case.
  const sameDay = planTeamMemoryLayer(snapshot(before), {
    topic: 'shared', text, always: true, today: '2026-11-25', residentLimit: residentLimit + 'Ended'.length,
  });
  assert.ok(sameDay);
  assert.deepEqual(linesOf(apply(before, sameDay)[MAIN]), [pinned, newer, expired, line]);
});

test('the only eligible source in earlier can be replaced by overflow without losing its link', () => {
  const old = '- Old resident [added: 2026-10-01]';
  const before = { [MAIN]: main([old], ['earlier', 'notes']), 'earlier.md': topic('earlier', line), 'notes.md': topic('notes', other) };
  const up = planTeamMemoryLayer(snapshot(before), { topic: 'earlier', text, always: true, today, residentLimit: text.length });
  assert.ok(up);
  const after = apply(before, up);
  assert.deepEqual(linesOf(after[MAIN]), [line]);
  assert.deepEqual(parseMemory(after[MAIN]).links.sort(), ['earlier', 'notes']);
  assert.deepEqual(linesOf(after['earlier.md']), [old]);
  assert.equal(after['notes.md'], before['notes.md']);
});

test('the resident budget is soft when only pinned or incoming rows remain', () => {
  const pinned = '- Resident [pinned: user]';
  const before = { [MAIN]: main([pinned], ['shared']), 'shared.md': topic('shared', line) };
  const up = planTeamMemoryLayer(snapshot(before), { topic: 'shared', text, always: true, today, residentLimit: 1 });
  assert.ok(up);
  assert.deepEqual(apply(before, up), { [MAIN]: main([pinned, line]) });
});

// DS-Bot memory.test.js:1901: distinct old notes with the same derived id.
test('a promoted legacy row keeps its derived id without marking a colliding resident row changed', () => {
  const resident = '- Legacy note number 307';
  const waiting = '* Legacy note number 432';
  const before = { [MAIN]: main([resident], ['shared']), 'shared.md': topic('shared', waiting) };
  const up = planTeamMemoryLayer(snapshot(before), { topic: 'shared', text: 'Legacy note number 432', always: true, today });
  assert.ok(up);
  const after = apply(before, up);
  assert.deepEqual(after, { [MAIN]: main([resident, waiting]) });
  assert.deepEqual(parseMemory(after[MAIN]).entries.map(entryId), ['1528', '1528']);
  assert.deepEqual(up.row.mainChanges, [{ after: waiting }]);
});

test('a vanished or ambiguous target yields no plan and leaves the snapshot intact', () => {
  const before = { [MAIN]: main(['- Green tea'], ['shared']), 'shared.md': topic('shared', '- Black tea') };
  const files = snapshot(before);
  assert.throws(() => planTeamMemoryLayer(files, { topic: 'missing', text: 'Black tea', always: true, today }), { code: 'memory/no-match', message: /has no topic/ });
  assert.throws(() => planTeamMemoryLayer(files, { topic: 'shared', text: 'Green tea', always: true, today }), { code: 'memory/no-match', message: /No entry/ });
  assert.throws(() => planTeamMemoryLayer(files, { text: 'tea', always: true, today }), { code: 'memory/no-match', message: /matches 2 entries/ });
  assert.deepEqual(files, snapshot(before));
});

// DS-Bot memory-pending.test.js:321. Use the real codec, without publishing to disk.
test('the existing intent size check refuses a large layer plan before any step is accepted', () => {
  const huge = '字'.repeat(360_000); // below the byte cap in characters, not UTF-8 bytes
  const before = { [MAIN]: `# Memory\n\n${huge}\n\n## Index\n- [[shared]]\n`, 'shared.md': topic('shared', line), 'notes.md': topic('notes', other) };
  const files = snapshot(before);
  const plan = planTeamMemoryLayer(files, { topic: 'shared', text, always: true, today });
  assert.ok(plan);
  const intent = (layer: MemoryLayerPlan) => record({ id: 'op-1', time: `${today}T00:00:00Z`, op: layer.row.op, scope: layer.row.scope, ...layer });
  assert.throws(() => serialize(intent(plan)), { code: 'memory/too-large' });
  assert.deepEqual(files, snapshot(before));
  const small = planTeamMemoryLayer(snapshot({ ...before, [MAIN]: main([], ['shared']) }), { topic: 'shared', text, always: true, today });
  assert.ok(small);
  assert.deepEqual(JSON.parse(serialize(intent(small))).steps, small.steps);
});

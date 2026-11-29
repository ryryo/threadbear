// Cases adapted from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/test/memory.test.js:1694–1793. Copyright 2026 Fei2411 and the DS Bot contributors.
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewSystem } from '../../../src/bots/ported/memory-copy.js';
import { cleanEntry, MEMORY_LIMITS, parseReview } from '../../../src/bots/ported/memory-entries.js';
import { collectReviewProposals, shouldRereadReview } from '../../../src/bots/ported/review-proposals.js';

function parse(changes: readonly unknown[]) {
  const parsed = parseReview(JSON.stringify({ changes }));
  assert.ok(parsed);
  return parsed;
}

function adds(count: number) {
  return Array.from({ length: count }, (_, at) => ({ op: 'add', text: `The user likes thing ${at + 1}` }));
}

function addProposals(reply: readonly unknown[]) {
  return collectReviewProposals(parse(reply), change => {
    const text = cleanEntry(change.text);
    return change.op === 'add' && text && text.length <= MEMORY_LIMITS.entry ? text : undefined;
  });
}

// Stand-in for the memory writer in the DS-Bot tests, not for Threadbear's approval path.
// A duplicate add is kept by DS-Bot but reports changed: false.
function keepAdds(memory: Set<string>, proposals: readonly string[]) {
  const before = memory.size;
  for (const text of proposals) memory.add(text);
  return { kept: proposals.length, changed: memory.size - before };
}

test('all nine proposals survive the soft limit; a repeated note changes nothing', () => {
  const many = adds(9);
  assert.match(reviewSystem({}), /At most 8 changes in one answer/);
  const first = addProposals(many);
  assert.deepEqual(first, { changes: many.map(row => row.text), rejected: 0 });
  const memory = new Set<string>();
  assert.equal(shouldRereadReview(keepAdds(memory, first.changes), 0), true);
  const second = addProposals([many[8]]);
  const repeated = keepAdds(memory, second.changes);
  assert.deepEqual(repeated, { kept: 1, changed: 0 });
  assert.equal(shouldRereadReview(repeated, 1), false);
  assert.deepEqual([...memory], many.map(row => row.text));
});

test('exactly eight kept proposals with changes qualify for a pass that can find a ninth', () => {
  const many = adds(9);
  const memory = new Set<string>();
  const first = keepAdds(memory, addProposals(many.slice(0, 8)).changes);
  assert.deepEqual(first, { kept: 8, changed: 8 });
  assert.equal(shouldRereadReview(first, 0), true);
  const second = keepAdds(memory, addProposals([many[8]]).changes);
  assert.deepEqual(second, { kept: 1, changed: 1 });
  assert.equal(shouldRereadReview(second, 1), false);
  assert.deepEqual([...memory], many.map(row => row.text));
});

test('an invalid eighth candidate does not hide the ninth', () => {
  const many = adds(9);
  const expected = [...many.slice(0, 7), many[8]].map(row => row.text);
  const proposals = addProposals([...many.slice(0, 7), { op: 'add', text: `The user tells ${'a long story '.repeat(30)}` }, many[8]]);
  assert.deepEqual(proposals, { changes: expected, rejected: 1 });
  const memory = new Set<string>();
  const first = keepAdds(memory, proposals.changes);
  assert.deepEqual(first, { kept: 8, changed: 8 });
  assert.equal(shouldRereadReview(first, 0), true);
  assert.equal(shouldRereadReview(keepAdds(memory, addProposals([]).changes), 1), false);
  assert.deepEqual([...memory], expected);
});

test('malformed and invalid candidates do not turn seven kept changes into a full answer', () => {
  const many = adds(7);
  const proposals = addProposals([...many.slice(0, 6), { op: 'add' }, { op: 'remove', entry: 99 }, many[6]]);
  assert.deepEqual(proposals, { changes: many.map(row => row.text), rejected: 2 });
  assert.equal(shouldRereadReview(keepAdds(new Set(), proposals.changes), 0), false);
});

test('removals run before edits and adds, with model order within each operation', () => {
  const [addA, addB] = adds(2);
  const removeA = { op: 'remove', entry: 3 };
  const removeB = { op: 'remove', entry: 1 };
  const editA = { op: 'edit', entry: 4, text: 'Use short headings' };
  const editB = { op: 'edit', entry: 2, text: 'Use large labels' };
  const original = [addA, editA, removeA, addB, removeB, editB];
  const parsed = parse(original);
  const visited: typeof parsed.changes = [];
  const proposals = collectReviewProposals(parsed, change => {
    visited.push(change);
    return change;
  });
  const ordered = [removeA, removeB, editA, editB, addA, addB];
  assert.deepEqual(visited, ordered);
  assert.deepEqual(proposals, { changes: ordered, rejected: 0 });
  assert.deepEqual(parsed.changes, original);
});

test('no reread without a change even at the soft limit, and at most four rereads with changes', () => {
  const many = adds(9);
  const memory = new Set(many.slice(0, 8).map(row => row.text));
  const duplicateOnly = keepAdds(memory, addProposals(many.slice(0, 8)).changes);
  assert.deepEqual(duplicateOnly, { kept: 8, changed: 0 });
  assert.equal(shouldRereadReview(duplicateOnly, 0), false);

  const oneNew = keepAdds(memory, addProposals(many.slice(1)).changes);
  assert.deepEqual(oneNew, { kept: 8, changed: 1 });
  assert.deepEqual([0, 1, 2, 3, 4].map(passes => shouldRereadReview(oneNew, passes)), [true, true, true, true, false]);
});

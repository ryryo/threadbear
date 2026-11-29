import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { applyGroupReviewChange } from '../../../src/bots/group-review-apply.ts';
import type { ReviewChange } from '../../../src/bots/memory-review.ts';
import { MEMORY_LIMITS, parseMemory } from '../../../src/bots/ported/memory-entries.js';
// @ts-expect-error The original JavaScript journal does not declare its test hooks.
import { MemoryJournal } from '../../../src/bots/ported/memory-journal.js';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';

const time = '2026-11-27T08:00:00.000Z';
const today = time.slice(0, 10);
const reject = { outcome: 'rejected', revision: 'empty' };

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'tb-group-review-apply-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'group');
  mkdirSync(root);
  const memory = new PersonalMemory(root, { scope: 'group' });
  const file = (name: string) => join(root, name);
  const write = (name: string, body: string) => writeFileSync(file(name), body);
  const read = (name: string) => readFileSync(file(name), 'utf8');
  const apply = (change: ReviewChange, id: string, at = time) => applyGroupReviewChange(memory, change, id, at);
  return { home, root, memory, file, write, read, apply };
}

test('Group-only review journals one bodyless operation, recovers it after restart, and refuses a changed proposal', t => {
  const { home, root, memory, apply, read } = fixture(t);
  const team = join(home, 'team');
  mkdirSync(team);
  writeFileSync(join(team, 'pending.json'), 'unreadable');
  const change = { op: 'add', text: 'The user wants one page', until: '2026-12-15' } as const;
  assert.deepEqual(applyGroupReviewChange(new PersonalMemory(team, { scope: 'team' }), change, 'auto-1', time), reject);
  assert.equal(existsSync(join(team, 'journal.jsonl')), false);

  const result = apply(change, 'auto-1');
  assert.equal(result.outcome, 'changed');
  if (result.outcome !== 'changed') return;
  assert.match(result.entryId, /^[0-9a-f]{4}$/, 'original Group memory uses the same short IDs as ordinary notes');
  assert.deepEqual(memory.list(today), [{ id: result.entryId, text: change.text, pinned: false, until: change.until }]);
  const [row] = memory.history();
  assert.equal(row.id, result.revision);
  assert.equal(row.entryId, result.entryId);
  assert.equal(row.sourceThreadId, undefined);
  assert.equal(row.sourceTurnId, undefined);
  assert.equal(row.sourceSeq, undefined);
  assert.equal(row.transaction?.operationId, 'auto-1');
  assert.equal(row.transaction?.source, 'group-review');
  assert.match(row.transaction?.hash ?? '', /^[a-f0-9]{64}$/);
  assert.equal(row.transaction?.note, undefined);
  assert.equal(read('journal.jsonl').split(change.text).length - 1, 1);

  assert.equal(apply({ op: 'add', text: 'Other proposal' }, 'auto-2').outcome, 'changed');
  const reopened = new PersonalMemory(root, { scope: 'group' });
  assert.deepEqual(applyGroupReviewChange(reopened, { until: change.until, text: change.text, op: 'add' }, 'auto-1', '2026-11-28T00:00:00Z'), result);
  assert.throws(() => applyGroupReviewChange(reopened, { ...change, until: '2026-12-16' }, 'auto-1', time), /operation id/i);
  assert.equal(reopened.history().length, 2);

  reopened.erase(result.entryId, 'erase-1', reopened.revision(), time, () => {});
  assert.doesNotMatch(read('journal.jsonl'), /The user wants one page/);
  assert.deepEqual(applyGroupReviewChange(reopened, change, 'auto-1', time), { ...reject, revision: reopened.revision() });
  assert.throws(() => applyGroupReviewChange(reopened, { ...change, text: 'Different text' }, 'auto-1', time), /operation id/i);
  assert.equal(reopened.list(today).some(note => note.id === result.entryId), false);
});

test('duplicate adds keep an unlinked topic note without writing; old proofs must still identify one live note', t => {
  const { memory, write, read, apply, file } = fixture(t);
  const body = '# Unlinked\n\n- Keep one page [id: a111; pinned: yes; until: 2026-12-01]\n- Expired fact [id: a222; until: 2026-01-01]\n';
  write('unlinked.md', body);
  assert.deepEqual(apply({ op: 'add', text: 'KEEP  ONE page', until: '2027-01-01' }, 'keep-1'), { outcome: 'kept', revision: 'empty', entryId: 'a111' });
  assert.deepEqual(apply({ op: 'add', text: 'Expired fact', matchedEntryId: 'a222' }, 'expired-add'), reject);
  assert.deepEqual(apply({ op: 'add', text: 'Different fact', matchedEntryId: 'a111' }, 'stale-add'), reject);
  assert.deepEqual(apply({ op: 'edit', id: 'a111', before: 'Keep one page', text: 'One more page' }, 'pinned-edit'), reject);
  assert.deepEqual(apply({ op: 'remove', id: 'a222', before: 'Expired fact' }, 'expired-remove'), reject);
  assert.deepEqual(apply({ op: 'remove', id: 'gone', before: 'Keep one page' }, 'missing-remove'), reject);
  assert.equal(read('unlinked.md'), body);
  assert.equal(existsSync(file('journal.jsonl')), false);
  assert.equal(existsSync(file('MEMORY.md')), false);

  write('second.md', '# Other\n\n- Keep one page [id: a333]\n- Before edit [id: a444]\n');
  assert.deepEqual(apply({ op: 'add', text: 'Keep one page', matchedEntryId: 'a111' }, 'ambiguous-add'), reject);
  assert.deepEqual(apply({ op: 'edit', id: 'a444', before: 'Stale edit', text: 'After edit' }, 'stale-edit'), reject);
  assert.deepEqual(apply({ op: 'edit', id: 'a444', before: 'Before edit', text: 'Keep one page' }, 'conflict-edit'), reject);
  const result = apply({ op: 'edit', id: 'a444', before: 'Before edit', text: 'After edit' }, 'edit-topic');
  assert.equal(result.outcome, 'changed');
  if (result.outcome !== 'changed') return;
  assert.equal(result.entryId, 'a444');
  assert.equal(memory.history()[0].file, 'second.md');
  assert.match(read('second.md'), /After edit \[id: a444/);
});

test('remove frees a topic, then edit and add use the current Group notes and size budget', t => {
  const { memory, file, write, read, apply } = fixture(t);
  const filler = Array.from({ length: 40 }, (_, index) => `- ${String(index).padStart(2, '0')}${'x'.repeat(298)} [id: ${String(index).padStart(4, '0')}; added: 2026-01-01]`);
  write('MEMORY.md', `# Memory\n\n${filler.join('\n')}\n\n## Index\n- [[old-topic]]\n`);
  write('old-topic.md', '# Old topic\n\n- Move this fact to main [id: a111]\n');
  const remove = { op: 'remove', id: 'a111', before: 'Move this fact to main' } as const;
  const removed = apply(remove, 'remove-topic');
  assert.equal(removed.outcome, 'changed');
  assert.equal(existsSync(file('old-topic.md')), false);
  assert.doesNotMatch(read('MEMORY.md'), /\[\[old-topic\]\]/);
  assert.deepEqual(apply(remove, 'remove-topic'), removed);
  const edit = apply({ op: 'edit', id: '0039', before: `39${'x'.repeat(298)}`, text: 'New text' }, 'edit-main');
  assert.equal(edit.outcome, 'changed');
  const added = apply({ op: 'add', text: 'Move this fact to main' }, 'add-main');
  assert.equal(added.outcome, 'changed');
  if (added.outcome !== 'changed') return;
  assert.equal(existsSync(file('earlier.md')), false, 'a shorter edit already made room');
  assert.equal(apply({ op: 'add', text: 'A'.repeat(300) }, 'overflow').outcome, 'changed');
  const residentLength = parseMemory(read('MEMORY.md')).entries.reduce((length, note) => length + note.text.length, 0);
  assert.ok(residentLength <= MEMORY_LIMITS.group);
  assert.match(read('earlier.md'), /id: 0000/);
  assert.ok(memory.list(today, true).some(note => note.id === '0000'));
  if (removed.outcome !== 'changed') return;
  assert.throws(() => memory.restore(removed.revision, time), /already exists/);
  assert.equal(apply({ op: 'remove', id: added.entryId, before: remove.before }, 'remove-main').outcome, 'changed');
  memory.restore(removed.revision, time);
  assert.match(read('old-topic.md'), /id: a111/);
});

test('interrupted IO propagates, and the next instance finishes the same pending transaction', t => {
  const { root, apply, read, file } = fixture(t);
  const change = { op: 'add', text: 'The launch is on Friday' } as const;
  const io = Object.assign(new Error('simulated failed write'), { code: 'EIO' });
  t.mock.method(MemoryJournal.prototype, 'finish', () => { throw io; }, { times: 1 });
  assert.throws(() => apply(change, 'interrupted'), error => error === io);
  assert.equal(existsSync(file('pending.json')), true);
  const reopened = new PersonalMemory(root, { scope: 'group' });
  const result = applyGroupReviewChange(reopened, change, 'interrupted', time);
  assert.equal(result.outcome, 'changed');
  assert.equal(existsSync(file('pending.json')), false);
  assert.equal(reopened.history().length, 1);
  assert.match(read('MEMORY.md'), /The launch is on Friday/);
});

test('secret or oversized proposals are rejected without copies or diagnostics', t => {
  const { root, apply, file } = fixture(t);
  assert.deepEqual(apply({ op: 'add', text: 'I use fake-example as my password' }, 'secret'), reject);
  assert.deepEqual(apply({ op: 'add', text: 'x'.repeat(MEMORY_LIMITS.entry + 1) }, 'long'), reject);
  const redacted = new PersonalMemory(root, { scope: 'group', redact: value => value.replaceAll('fixture-secret', '[redacted]') });
  assert.deepEqual(applyGroupReviewChange(redacted, { op: 'add', text: 'fixture-secret' }, 'redacted', time), reject);
  assert.equal(existsSync(file('pending.json')), false);
  assert.equal(existsSync(file('journal.jsonl')), false);
  assert.equal(existsSync(file('MEMORY.md')), false);
});

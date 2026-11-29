import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
import { tmpDir } from '../../helpers/fakes.ts';

const time = '2026-11-28T11:00:00.000Z';
const source = { actor: 'writer', sourceThreadId: 'thread', sourceTurnId: 'turn', sourceSeq: 9 };
const add = { op: 'add', text: 'Prefers window seats', topic: 'travel', pin: true } as const;
const unexpectedBind = () => assert.fail('an accepted receipt must not be rebound');

test('a Bot topic write, replacement, forget and owner restore keep one entry and its complete history', () => {
  const root = tmpDir();
  const memory = new PersonalMemory(root);
  const first = memory.changeFromBot(add, 'first', time, source, () => {});
  assert.match(first.message, /new topic \[\[travel\]\]/);
  const [note] = memory.list(time.slice(0, 10), true);
  assert.ok(note.pinned);
  assert.match(fs.readFileSync(join(root, 'MEMORY.md'), 'utf8'), /- \[\[travel\]\]/);
  const replace = { op: 'replace', text: 'Prefers aisle seats', entry: note.id, topic: 'travel' } as const;
  const updated = memory.changeFromBot(replace, 'replace', time, { ...source, sourceSeq: 11 }, () => {});
  assert.equal(memory.history()[0].sourceSeq, 11);
  assert.deepEqual(memory.list('2026-11-28', true), [{ ...note, text: replace.text }]);
  assert.equal(memory.changeFromBot(replace, 'replace', time, { ...source, sourceSeq: 13 }, unexpectedBind).revision, updated.revision);
  assert.throws(() => memory.changeFromBot({ ...replace, text: 'Other note' }, 'replace', time, source, unexpectedBind), /different change/);
  const forgotten = memory.changeFromBot({ op: 'remove', entry: 'aisle', topic: 'travel' }, 'forget', time, source, () => {});
  assert.match(forgotten.message, /The change log keeps a copy/);
  assert.equal(fs.existsSync(join(root, 'travel.md')), false);
  assert.doesNotMatch(fs.readFileSync(join(root, 'MEMORY.md'), 'utf8'), /travel/);
  const reopened = new PersonalMemory(root);
  reopened.change({ op: 'restore', changeId: forgotten.revision }, 'restore', forgotten.revision, time);
  assert.match(fs.readFileSync(join(root, 'MEMORY.md'), 'utf8'), /- \[\[travel\]\]/);
  assert.deepEqual(reopened.list('2026-11-28', true), [{ ...note, text: replace.text }]);
  assert.deepEqual(reopened.history().map(row => row.op), ['add', 'remove', 'replace', 'add']);
});

test('a failed topic link publication recovers exactly one authorized operation, including its first source', t => {
  const root = tmpDir();
  const memory = new PersonalMemory(root);
  const rename = fs.renameSync;
  const stub = t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    if (to === join(root, 'MEMORY.md')) throw new Error('could not save the topic link');
    return rename(from, to);
  });
  assert.throws(() => memory.changeFromBot(add, 'reply-lost', time, source, () => {}), /topic link/);
  assert.equal(fs.existsSync(join(root, 'pending.json')), true);
  assert.equal(fs.existsSync(join(root, 'travel.md')), true);
  stub.mock.restore();
  const reopened = new PersonalMemory(root);
  const settled = reopened.changeFromBot(add, 'reply-lost', time, { ...source, sourceSeq: 40 }, unexpectedBind);
  assert.equal(settled.revision, reopened.revision());
  assert.equal(fs.existsSync(join(root, 'pending.json')), false);
  assert.equal(reopened.history().length, 1);
  assert.equal(reopened.history()[0].sourceSeq, 9);
});

test('erasure removes prior Bot write content and the retry gives no old body', () => {
  const root = tmpDir();
  const memory = new PersonalMemory(root);
  const accepted = memory.changeFromBot(add, 'accepted', time, source, () => {});
  const [entry] = memory.list('2026-11-28', true);
  memory.erase(entry.id, 'erasure', accepted.revision, time, () => {});
  const after = memory.changeFromBot(add, 'accepted', time, source, unexpectedBind);
  assert.doesNotMatch(JSON.stringify(after), /window seats/);
  assert.doesNotMatch(fs.readFileSync(join(root, 'journal.jsonl'), 'utf8'), /window seats/);
  assert.deepEqual(memory.list('2026-11-28', true), []);
});

test('a pre-publication interruption cannot replan the same write against different files', () => {
  const memory = new PersonalMemory(tmpDir());
  let expected: string | undefined;
  assert.throws(() => memory.changeFromBot(add, 'interrupted', time, source, ({ snapshot }) => {
    expected = snapshot;
    throw new Error('stop before publication');
  }), /stop before publication/);
  assert.ok(expected);
  const initial = memory.changeFromBot({ op: 'add', text: 'Another note' }, 'new', time, source, () => {});
  assert.throws(() => memory.changeFromBot(add, 'interrupted', time, source, unexpectedBind, expected), /changed before/);
  const duplicate = memory.changeFromBot({ op: 'add', text: 'another note' }, 'duplicate', time, source, stored => {
    assert.equal(stored.unchangedRevision, initial.revision);
  });
  assert.equal(duplicate.changed, false);
  assert.equal(memory.history().length, 1);
});

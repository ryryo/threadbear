import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertMemoryErasureIsIndependent, BotMemoryMoves, verifyMemoryMoveArchive } from '../../../src/bots/memory-moves.ts';
import { BOT_MEMORY_MOVE_FORMAT } from '../../../src/bots/format.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotWorkspaceTransfer } from '../../../src/bots/workspace-transfer.ts';
import { teamLayerEntryFingerprint } from '../../../src/bots/ported/memory-layer.js';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
// @ts-expect-error The original JavaScript journal does not declare its test hooks.
import { MemoryJournal } from '../../../src/bots/ported/memory-journal.js';
import { tmpDir } from '../../helpers/fakes.ts';

const time = '2026-11-28T00:00:00.000Z';
const note = '- 移動する覚書 [id: abcd]';
const main = '# Memory\n\n' + note + '\n';

function fixture() {
  const root = tmpDir();
  const from = { kind: 'bot' as const, id: randomUUID() };
  const to = { kind: 'bot' as const, id: randomUUID() };
  const book = { workspaceId: randomUUID(), ownerRunnerId: 'mac', epoch: 1 };
  const sourcePath = join(root, 'source');
  const destinationPath = join(root, 'destination');
  const source = new PersonalMemory(sourcePath);
  const destination = new PersonalMemory(destinationPath);
  source.add('Seed', {}, time);
  writeFileSync(join(sourcePath, 'MEMORY.md'), main);
  const input = { operationId: randomUUID(), from, to, sourceRevision: source.revision(), destinationRevision: destination.revision(),
    target: { file: 'MEMORY.md', entryId: 'abcd', fingerprint: teamLayerEntryFingerprint(note) } };
  const open: ConstructorParameters<typeof BotMemoryMoves>[2] = scope => ({
    memory: scope.id === from.id ? source : destination, scope: { kind: 'bot', id: scope.id, private: false },
  });
  const start = (epoch = book.epoch, protect = () => {}) => new BotMemoryMoves(root, () => ({ ...book, epoch }), open, protect);
  return { root, input, start, source, destination, sourcePath, destinationPath, book };
}

test('a restart after destination publication reuses it, then removes the selected source once', t => {
  const f = fixture();
  const failure = t.mock.method(f.source, 'publishMove', () => { throw new Error('interrupted'); });
  assert.throws(() => f.start().move(f.input, time), /interrupted/);
  assert.equal(f.destination.list('2026-11-28').length, 1);
  assert.equal(f.source.list('2026-11-28').length, 1);
  const file = join(f.root, 'memory-moves.json');
  const pending = readFileSync(file, 'utf8');
  assert.doesNotMatch(pending, /移動する覚書/);
  assert.throws(() => verifyMemoryMoveArchive(pending, f.book), /pending memory move/);
  failure.mock.restore();
  assert.throws(() => f.start(2).move(f.input, time), /owner/i);
  const receipt = f.start().move(f.input, time);
  assert.deepEqual(f.start().move(f.input, time), receipt);
  assert.equal(f.destination.history().length, 1);
  assert.equal(f.source.history().filter(row => row.op === 'remove').length, 1);
  assert.deepEqual(f.source.list('2026-11-28'), []);
  assert.doesNotThrow(() => verifyMemoryMoveArchive(readFileSync(file, 'utf8'), f.book));
});

test('a completed move proves the exact row at each end, not just the shared note ID', () => {
  const f = fixture();
  const caller = f.start();
  caller.move(f.input, time);
  const row = JSON.parse(readFileSync(join(f.root, 'memory-moves.json'), 'utf8'))[0];
  const raw = readFileSync(join(f.destinationPath, 'MEMORY.md'), 'utf8').split('\n').find(line => line.includes('移動する覚書'));
  assert.ok(raw);
  assert.deepEqual(row.target, { file: 'MEMORY.md', entryId: 'abcd', fingerprint: teamLayerEntryFingerprint(raw) });
  assert.deepEqual(f.start().linkedRows({ scope: f.input.from, target: f.input.target }), [
    { scope: f.input.from, target: f.input.target }, { scope: f.input.to, target: row.target },
  ]);
  const different = { scope: f.input.to, target: { ...row.target, fingerprint: 'a'.repeat(64) } };
  assert.deepEqual(caller.linkedRows(different), [different]);
  assert.throws(() => verifyMemoryMoveArchive(JSON.stringify([{ ...row, target: { ...row.target, entryId: 'wrong' } }]), f.book), /different note/);
});

test('an interrupted move fences both selected scopes until an authorized startup recovery finishes it', t => {
  const f = fixture();
  const failure = t.mock.method(f.source, 'publishMove', () => { throw new Error('interrupted'); });
  assert.throws(() => f.start().move(f.input, time), /interrupted/);
  for (const scope of [f.input.from, f.input.to]) {
    assert.throws(() => f.start().assertSettled(scope), /pending move/);
  }
  assert.doesNotThrow(() => f.start().assertSettled({ kind: 'team', id: randomUUID() }));
  failure.mock.restore();
  const refusals: unknown[] = [];
  f.start(2).recover(error => refusals.push(error));
  assert.equal(refusals.length, 1);
  f.start().recover(error => { throw error; });
  for (const scope of [f.input.from, f.input.to]) f.start().assertSettled(scope);
  assert.equal(f.destination.list('2026-11-28').length, 1);
  assert.equal(f.source.list('2026-11-28').length, 0);
});

test('single-scope erasure refuses either side of a move but keeps unrelated notes with matching IDs eligible', t => {
  const f = fixture();
  const check = (scope: typeof f.input.from, entryId = 'abcd') => assertMemoryErasureIsIndependent(f.root, f.book, { scope, entryId });
  check(f.input.from);
  const failure = t.mock.method(f.source, 'publishMove', () => { throw new Error('interrupted'); });
  assert.throws(() => f.start().move(f.input, time), /interrupted/);
  assert.throws(() => check(f.input.from), /linked memory/);
  assert.throws(() => check(f.input.to), /linked memory/);
  assert.doesNotThrow(() => check({ kind: 'bot', id: randomUUID() }));
  assert.doesNotThrow(() => check(f.input.from, '5678'));
  failure.mock.restore();
  f.start().recover(error => { throw error; });
  assert.throws(() => check(f.input.to), /linked memory/);
});

test('the real move journal and a later edit resolve a bodyless plan for both managed copies', () => {
  const root = tmpDir();
  const from = { kind: 'bot' as const, id: randomUUID() };
  const to = { kind: 'bot' as const, id: randomUUID() };
  const identity = { workspaceId: randomUUID(), ownerRunnerId: 'owner', epoch: 1 };
  const source = new PersonalMemory(join(root, from.id));
  const destination = new PersonalMemory(join(root, to.id));
  const service = new BotMemoryMoves(root, () => identity, scope => ({
    scope: { kind: 'bot', id: scope.id, private: false }, memory: scope.id === from.id ? source : destination,
  }), () => {});
  const original = source.add('The original note', {}, time);
  const originalRow = source.panelEntries(time.slice(0, 10), true).entries.find(row => row.id === original.id)?.target;
  assert.ok(originalRow);
  service.move({ from, to, operationId: randomUUID(), sourceRevision: source.revision(), destinationRevision: 'empty', target: originalRow }, time);
  destination.replace(original.id, 'The edited note', time);
  const editedRow = destination.panelEntries(time.slice(0, 10), true).entries.find(row => row.id === original.id)?.target;
  assert.ok(editedRow);
  const plan = service.historyForErasure({ scope: to, target: editedRow });
  assert.equal(plan.status, 'exact');
  if (plan.status !== 'exact') return;
  assert.ok(plan.rows.some(row => row.scope.id === from.id && row.target.fingerprint === originalRow.fingerprint));
  assert.ok(plan.rows.some(row => row.scope.id === to.id && row.target.fingerprint === editedRow.fingerprint));
  assert.doesNotMatch(JSON.stringify(plan), /The (?:edited|original) note/);
});

test('adopting an exact destination adds no history and rejects a manual replacement before source removal', t => {
  const f = fixture();
  f.destination.add('Seed', {}, time);
  writeFileSync(join(f.destinationPath, 'MEMORY.md'), main);
  const input = { ...f.input, destinationRevision: f.destination.revision() };
  const failure = t.mock.method(f.source, 'publishMove', () => { throw new Error('interrupted'); });
  assert.throws(() => f.start().move(input, time), /interrupted/);
  failure.mock.restore();
  writeFileSync(join(f.destinationPath, 'MEMORY.md'), main.replace('移動する覚書', '別の覚書'));
  assert.throws(() => f.start().move(input, time), /changed/i);
  assert.match(readFileSync(join(f.sourcePath, 'MEMORY.md'), 'utf8'), /移動する覚書/);
  writeFileSync(join(f.destinationPath, 'MEMORY.md'), main);
  f.start().move(input, time);
  assert.equal(f.destination.history().length, 1);
  assert.deepEqual(f.source.list('2026-11-28'), []);
});

test('recovery cannot overwrite a memory file edited after the destination journal was staged', t => {
  const f = fixture();
  const fault = t.mock.method(MemoryJournal.prototype, 'finish', () => { throw new Error('stopped before writing'); });
  assert.throws(() => f.start().move(f.input, time), /stopped before writing/);
  fault.mock.restore();
  const file = join(f.destinationPath, 'MEMORY.md');
  writeFileSync(file, '# Memory\n\n- Manual change [id: 1234]\n');
  assert.throws(() => f.start().move(f.input, time), /memory file changed/);
  assert.match(readFileSync(file, 'utf8'), /Manual change/);
  assert.equal(f.source.list('2026-11-28').length, 1);
});

test('Undo recreates a moved-from topic and its index without changing the destination', () => {
  const f = fixture();
  const index = join(f.sourcePath, 'MEMORY.md');
  const topic = join(f.sourcePath, 'selected.md');
  writeFileSync(index, '# Memory\n\n## Index\n- [[selected]]\n');
  writeFileSync(topic, '# selected\n\n' + note + '\n');
  f.start().move({ ...f.input, target: { ...f.input.target, file: 'selected.md' } }, time);
  assert.equal(existsSync(topic), false);
  assert.doesNotMatch(readFileSync(index, 'utf8'), /\[\[selected\]\]/);
  const added = readFileSync(join(f.destinationPath, 'MEMORY.md'), 'utf8');
  f.source.restore(f.source.revision(), time);
  assert.match(readFileSync(topic, 'utf8'), /移動する覚書/);
  assert.match(readFileSync(index, 'utf8'), /\[\[selected\]\]/);
  assert.equal(readFileSync(join(f.destinationPath, 'MEMORY.md'), 'utf8'), added);
});

test('an empty destination topic is removed when Undo takes back the moved note', () => {
  const f = fixture();
  const destination = new PersonalMemory(f.destinationPath, { scope: 'team' });
  const to = { kind: 'team' as const, id: f.input.to.id };
  const service = new BotMemoryMoves(f.root, () => f.book, ref => ref.kind === 'team'
    ? { scope: to, memory: destination } : { scope: { ...f.input.from, private: false }, memory: f.source }, () => {});
  const moved = service.move({ ...f.input, to }, time);
  assert.equal(existsSync(join(f.destinationPath, 'shared.md')), true);
  destination.restore(moved.destinationRevision, time);
  assert.equal(existsSync(join(f.destinationPath, 'shared.md')), false);
  assert.doesNotMatch(readFileSync(join(f.destinationPath, 'MEMORY.md'), 'utf8'), /\[\[shared\]\]/);
  assert.deepEqual(f.source.list('2026-11-28'), []);
});

test('workspace transfer rejects a pending memory move and carries the verified completed receipt', t => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'source');
  const from = { kind: 'bot' as const, id: repo.create({ name: 'Writer' }).id };
  const to = { kind: 'bot' as const, id: repo.create({ name: 'Reader' }).id };
  const identity = repo.workspaceIdentity();
  const folder = (id: string) => join(root, 'memory', id);
  const source = new PersonalMemory(folder(from.id), { base: root });
  const destination = new PersonalMemory(folder(to.id), { base: root });
  const added = source.add('Move this note', {}, time);
  const raw = readFileSync(join(folder(from.id), 'MEMORY.md'), 'utf8').split('\n').find(line => line.includes(added.text));
  assert.ok(raw);
  const input = { operationId: randomUUID(), from, to, sourceRevision: source.revision(), destinationRevision: 'empty',
    target: { file: 'MEMORY.md', entryId: added.id, fingerprint: teamLayerEntryFingerprint(raw) } };
  const service = new BotMemoryMoves(root, () => identity, ref => ({
    scope: { kind: 'bot', id: ref.id, private: false }, memory: ref.id === from.id ? source : destination,
  }), () => {});
  const failure = t.mock.method(source, 'publishMove', () => { throw new Error('interrupted'); });
  assert.throws(() => service.move(input, time), /interrupted/);
  const fromRunner = new BotWorkspaceTransfer(home, 'source', () => {});
  const spec = { moveId: 'with-memory-move', target: 'target', identity, idle: () => true, threadFiles: [] };
  assert.throws(() => fromRunner.freeze(spec), /pending memory move/);
  fromRunner.abandonPreparation(spec.moveId);
  failure.mock.restore();
  service.move(input, time);
  const nextSpec = { ...spec, moveId: 'completed-memory-move' };
  const pack = fromRunner.freeze(nextSpec);
  const target = new BotWorkspaceTransfer(tmpDir(), 'target', version => {
    if (version === BOT_MEMORY_MOVE_FORMAT) throw new Error('Needs the new supervisor');
  });
  assert.throws(() => target.stage({ moveId: nextSpec.moveId, ...pack }), /new supervisor/);
  const installed = new BotWorkspaceTransfer(tmpDir(), 'target', () => {});
  assert.equal(installed.stage({ moveId: nextSpec.moveId, ...pack }).format, 10);
});

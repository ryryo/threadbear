import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemoryWriteIndex, verifyMemoryWriteIndex } from '../../../src/bots/memory-write-index.ts';
import { tmpDir } from '../../helpers/fakes.ts';

test('the persisted write binding prevents the same operation from moving to another scope or turn', () => {
  const root = tmpDir();
  const workspaceId = randomUUID();
  const id = randomUUID();
  const actor = randomUUID();
  const request = { workspaceId, epoch: 1, threadId: randomUUID(), turnId: 'turn', actor,
    operationId: 'tool-call', scope: { kind: 'bot' as const, id: actor }, mutation: { op: 'add' as const, text: 'synthetic note' } };
  const original = new MemoryWriteIndex(root, workspaceId);
  assert.equal(original.find(request), undefined);
  original.bind(request, { snapshot: 'a'.repeat(64) }, () => {});
  const path = join(root, 'memory-writes.json');
  const data = fs.readFileSync(path, 'utf8');
  assert.doesNotMatch(data, /synthetic note/);
  assert.doesNotThrow(() => verifyMemoryWriteIndex(data, workspaceId));
  assert.throws(() => verifyMemoryWriteIndex(data, id), /another workspace/);
  const reopened = new MemoryWriteIndex(root, workspaceId);
  assert.deepEqual(reopened.find(request), { snapshot: 'a'.repeat(64) });
  assert.throws(() => reopened.find({ ...request, scope: { kind: 'group', id } }), /different memory write/);
  assert.throws(() => reopened.find({ ...request, turnId: 'replaced' }), /different memory write/);
  assert.throws(() => reopened.find({ ...request, epoch: 2 }), /different memory write/);
  assert.throws(() => reopened.bind(request, { snapshot: 'b'.repeat(64) }, assert.fail), /different memory write/);
  assert.equal(fs.readFileSync(path, 'utf8'), data);
});

test('an unchanged write records the original revision and can be repeated without looking for the note again', () => {
  const root = tmpDir();
  const workspaceId = randomUUID();
  const actor = randomUUID();
  const request = { workspaceId, epoch: 1, threadId: randomUUID(), turnId: 'turn', actor,
    operationId: 'noop', scope: { kind: 'bot' as const, id: actor }, mutation: { op: 'add' as const, text: 'duplicate note' } };
  const stored = { snapshot: 'b'.repeat(64), unchangedRevision: 'empty' };
  const index = new MemoryWriteIndex(root, workspaceId);
  assert.throws(() => index.bind(request, stored, () => { throw new Error('partner cannot write'); }), /cannot write/);
  assert.equal(index.find(request), undefined);
  index.bind(request, stored, () => {});
  const reopened = new MemoryWriteIndex(root, workspaceId);
  assert.deepEqual(reopened.find(request), stored);
  reopened.bind(request, stored, assert.fail);
});

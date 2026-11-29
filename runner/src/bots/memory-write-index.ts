import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../fsutil.ts';
import type { MemoryWriteChange } from './ported/memory-write.js';
import type { ScopeRef } from './scoped-memory.ts';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hash = z.hash('sha256');
const binding = z.strictObject({ snapshot: hash, unchangedRevision: z.union([z.uuid(), z.literal('empty')]).optional() });
const entry = z.strictObject({ key: hash, fingerprint: hash, binding });
const index = z.strictObject({ workspaceId: z.uuid(), entries: z.array(entry) });
type Binding = z.infer<typeof binding>;
type Request = {
  workspaceId: string; epoch: number; threadId: string; turnId: string; actor: string;
  operationId: string; scope: ScopeRef; mutation: MemoryWriteChange;
};

export function verifyMemoryWriteIndex(raw: string, workspaceId: string): z.infer<typeof index> {
  const stored = index.parse(JSON.parse(raw));
  if (stored.workspaceId !== workspaceId) throw new Error('The memory write index belongs to another workspace.');
  if (new Set(stored.entries.map(row => row.key)).size !== stored.entries.length) {
    throw new Error('The memory write index has duplicate operation IDs.');
  }
  return stored;
}

// The owning Runner holds its data lock. The index binds identity before a
// scope journal accepts files. It deliberately stores no response body.
export class MemoryWriteIndex {
  private readonly path: string;
  private readonly root: string;
  private readonly workspaceId: string;

  constructor(root: string, workspaceId: string) {
    this.root = root;
    this.workspaceId = workspaceId;
    this.path = join(root, 'memory-writes.json');
  }

  private lookup(request: Request) {
    if (request.workspaceId !== this.workspaceId) throw new Error('The memory write belongs to another workspace.');
    if (!lstatSync(this.root).isDirectory()) throw new Error('The Bot memory write root must be a directory.');
    const file = lstatSync(this.path, { throwIfNoEntry: false });
    if (file && !file.isFile()) throw new Error('The memory write index must be a regular file.');
    const { entries } = file ? verifyMemoryWriteIndex(readFileSync(this.path, 'utf8'), this.workspaceId) : { entries: [] };
    const key = digest([request.threadId, request.operationId]);
    const fingerprint = digest([request.workspaceId, request.epoch, request.turnId, request.actor,
      request.scope.kind, request.scope.id, request.mutation]);
    const existing = entries.find(row => row.key === key);
    if (existing && existing.fingerprint !== fingerprint) throw new Error('The operation ID already belongs to a different memory write.');
    return { entries, key, fingerprint, existing };
  }

  find(request: Request): Binding | undefined {
    return this.lookup(request).existing?.binding;
  }

  bind(request: Request, raw: Binding, protect: () => void) {
    const wanted = binding.parse(raw);
    const { entries, key, fingerprint, existing } = this.lookup(request);
    if (existing) {
      if (existing.binding.snapshot !== wanted.snapshot || existing.binding.unchangedRevision !== wanted.unchangedRevision) {
        throw new Error('The operation ID already belongs to a different memory write snapshot.');
      }
      return;
    }
    protect();
    atomicWriteFileSync(this.path, JSON.stringify({ workspaceId: this.workspaceId, entries: [...entries, { key, fingerprint, binding: wanted }] }) + '\n', 0o600);
  }
}

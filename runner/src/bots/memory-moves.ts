import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../fsutil.ts';
import { expandMemoryMoveHistory, type MemoryHistorySnapshot, type MemoryMoveHistoryResult, type MemoryMoveLink } from './memory-move-history.ts';
import { teamLayerEntryFingerprint } from './ported/memory-layer.js';
import { planMemoryMove, type MemoryMovePlan, type MemoryMoveSnapshot, type MemoryMoveStep } from './ported/memory-move.js';
import type { PersonalMemory } from './ported/personal-memory.js';
import type { BotWorkspaceIdentity } from './repository.ts';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const ref = z.strictObject({ kind: z.enum(['bot', 'team', 'group']), id: z.uuid() });
const target = z.strictObject({ file: z.string().min(1).max(128), entryId: z.string().min(1).max(128), fingerprint: hash });
export const memoryMoveInput = z.strictObject({
  operationId: z.uuid(), from: ref, to: ref,
  sourceRevision: z.union([z.uuid(), z.literal('empty')]),
  destinationRevision: z.union([z.uuid(), z.literal('empty')]),
  target,
});
type Input = z.infer<typeof memoryMoveInput>;
type Ref = z.infer<typeof ref>;
const receipt = z.strictObject({ sourceRevision: z.uuid(), destinationRevision: z.union([z.uuid(), z.literal('empty')]) });
const intent = z.strictObject({
  input: memoryMoveInput, time: z.iso.datetime({ offset: true }),
  owner: z.strictObject({ workspaceId: z.uuid(), ownerRunnerId: z.string().min(1), epoch: z.int().positive() }),
  source: hash, destination: hash, written: hash, add: z.boolean(), target, receipt: receipt.optional(),
});
type Intent = z.infer<typeof intent>;
type LinkedRow = { scope: Ref; target: z.infer<typeof target> };
type Store = { scope: MemoryMoveSnapshot['scope']; memory: PersonalMemory };
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const sameScope = (a: Ref, b: Ref) => a.kind === b.kind && a.id === b.id;
const snapshot = ({ memory, scope }: Store) => memory.snapshotForMove(scope);

function readRecords(text: string): Intent[] {
  const rows = z.array(intent).parse(JSON.parse(text));
  if (new Set(rows.map(row => row.input.operationId)).size !== rows.length) {
    throw new Error('The memory move journal has duplicate operation IDs.');
  }
  if (rows.some(row => row.target.entryId !== row.input.target.entryId)) {
    throw new Error('The memory move journal names a different note at its destination.');
  }
  return rows;
}

function readMoveFile(path: string): Intent[] {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) return [];
  if (!file.isFile()) throw new Error('The Bot memory move journal must be a regular file.');
  return readRecords(readFileSync(path, 'utf8'));
}

export function assertMemoryErasureIsIndependent(root: string, identity: Pick<BotWorkspaceIdentity, 'workspaceId' | 'epoch'>,
  note: { scope: Ref; entryId: string }): void {
  const rows = readMoveFile(join(root, 'memory-moves.json'));
  if (rows.some(row => row.owner.workspaceId !== identity.workspaceId || row.owner.epoch > identity.epoch)) {
    throw new Error('The memory move receipt belongs to a different workspace.');
  }
  if (rows.some(row => row.input.target.entryId === note.entryId && [row.input.from, row.input.to].some(scope => sameScope(scope, note.scope)))) {
    throw new Error('This note needs linked memory erasure. Its managed copies cannot be erased one scope at a time.');
  }
}

export function verifyMemoryMoveArchive(text: string, identity: Pick<BotWorkspaceIdentity, 'workspaceId' | 'epoch'>): void {
  for (const row of readRecords(text)) {
    if (!row.receipt) throw new Error('Finish the pending memory move before transferring the Bot workspace.');
    if (row.owner.workspaceId !== identity.workspaceId || row.owner.epoch > identity.epoch) {
      throw new Error('The memory move receipt belongs to a different workspace.');
    }
  }
}

function fingerprint(info: MemoryMoveSnapshot, steps: readonly MemoryMoveStep[] = []): string {
  const files = new Map(info.files.map(file => [file.file, file.content]));
  for (const step of steps) {
    if (step.action === 'write') files.set(step.path, step.text);
    else files.delete(step.path);
  }
  return digest([info.scope, [...files].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0), [...info.erasedIds].sort()]);
}

// The workspace lock serializes calls. Each memory journal owns its own
// publication and crash recovery. This file only binds the two receipts.
export class BotMemoryMoves {
  private readonly file: string;
  private readonly identity: () => BotWorkspaceIdentity;
  private readonly open: (ref: Ref) => Store;
  private readonly protect: () => void;

  constructor(root: string, identity: () => BotWorkspaceIdentity, open: (ref: Ref) => Store, protect: () => void) {
    this.file = join(root, 'memory-moves.json');
    this.identity = identity;
    this.open = open;
    this.protect = protect;
  }

  private records(): Intent[] {
    return readMoveFile(this.file);
  }

  private save(rows: Intent[]): void {
    atomicWriteFileSync(this.file, JSON.stringify(rows) + '\n', 0o600);
  }

  assertSettled(scope: Ref): void {
    if (this.records().some(row => !row.receipt && [row.input.from, row.input.to].some(ref => sameScope(ref, scope)))) {
      throw new Error('Finish the pending move for this memory first.');
    }
  }

  recover(onError: (error: unknown) => void): void {
    for (const row of this.records()) {
      if (row.receipt) continue;
      try {
        this.move(row.input, row.time);
      } catch (error) {
        onError(error);
      }
    }
  }

  linkedRows(start: LinkedRow): LinkedRow[] {
    const owner = this.identity();
    const key = ({ scope, target }: LinkedRow) => digest([scope.kind, scope.id, target.file, target.entryId, target.fingerprint]);
    const neighbours = new Map<string, LinkedRow[]>();
    for (const row of this.records()) {
      if (row.owner.workspaceId !== owner.workspaceId || row.owner.epoch > owner.epoch) {
        throw new Error('The memory move receipt belongs to a different workspace.');
      }
      if (!row.receipt) continue;
      const from = { scope: row.input.from, target: row.input.target };
      const to = { scope: row.input.to, target: row.target };
      for (const [a, b] of [[from, to], [to, from]]) {
        const index = key(a);
        const links = neighbours.get(index) ?? [];
        links.push(b);
        neighbours.set(index, links);
      }
    }
    const seen = new Map<string, LinkedRow>([[key(start), start]]);
    for (const index of seen.keys()) {
      for (const next of neighbours.get(index) ?? []) {
        const id = key(next);
        if (!seen.has(id)) seen.set(id, next);
      }
    }
    return [...seen.values()];
  }

  historyForErasure(start: LinkedRow, confirmedAdoptions?: ReadonlySet<string>): MemoryMoveHistoryResult {
    const owner = this.identity();
    const rows = this.records();
    const key = (scope: Ref) => `${scope.kind}:${scope.id}`;
    if (rows.some(row => row.owner.workspaceId !== owner.workspaceId || row.owner.epoch > owner.epoch)) {
      throw new Error('The memory move receipt belongs to a different workspace.');
    }
    const endpoints = rows.filter(row => row.input.target.entryId === start.target.entryId)
      .flatMap(row => [{ scope: row.input.from, row }, { scope: row.input.to, row }]);
    const byScope = Map.groupBy(endpoints, ({ scope }) => key(scope));
    const selected = new Map([[key(start.scope), start.scope]]);
    const moves = new Map<string, MemoryMoveLink>();
    const snapshots: MemoryHistorySnapshot[] = [];
    for (const [id, scope] of selected) {
      for (const { row } of byScope.get(id) ?? []) {
        if (!row.receipt) return { status: 'blocked', reason: 'unproven-move', scope };
        const { from, to, operationId, target } = row.input;
        moves.set(operationId, { operationId, from: { scope: from, target }, to: { scope: to, target: row.target },
          destination: row.add ? 'added' : 'adopted', ...row.receipt });
        selected.set(key(from), from);
        selected.set(key(to), to);
      }
      try {
        this.assertSettled(scope);
        const store = this.open(scope);
        if (!sameScope(scope, store.scope)) throw new Error('The selected memory is no longer available.');
        const history = store.memory.history();
        snapshots.push({ scope, state: 'available', revision: store.memory.revision(), files: snapshot(store).files, history });
      } catch {
        snapshots.push({ scope, state: 'unavailable' });
      }
    }
    return expandMemoryMoveHistory({ start, snapshots, moves: [...moves.values()], confirmedAdoptions });
  }

  move(raw: Input, time: string) {
    const input = memoryMoveInput.parse(raw);
    const { from, to, operationId } = input;
    const rows = this.records();
    const known = rows.find(row => row.input.operationId === operationId);
    if (known && digest(known.input) !== digest(input)) throw new Error('That operation ID already names a different memory move.');
    const owner = this.identity();
    if (known && (known.owner.workspaceId !== owner.workspaceId || known.owner.ownerRunnerId !== owner.ownerRunnerId ||
        known.owner.epoch !== owner.epoch)) throw new Error('The memory move belongs to another workspace owner.');
    const source = this.open(from);
    const destination = this.open(to);
    if (!sameScope(from, source.scope) || !sameScope(to, destination.scope)) throw new Error('The selected memory is no longer available.');
    if (known?.receipt) return known.receipt;
    if (sameScope(from, to)) return { sourceRevision: source.memory.revision(), destinationRevision: destination.memory.revision() };
    if (rows.some(row => !row.receipt && row !== known &&
      [row.input.from, row.input.to].some(ref => sameScope(ref, from) || sameScope(ref, to)))) {
      throw new Error('Finish the pending move for this memory first.');
    }
    this.protect();
    const saved = known ?? this.accept(rows, input, owner, source, destination, time);
    const result = this.publish(saved, source, destination);
    this.save(rows.map(row => row === saved ? { ...row, receipt: result } : row));
    return result;
  }

  private accept(rows: Intent[], input: Input, owner: BotWorkspaceIdentity, source: Store, destination: Store, time: string): Intent {
    if (source.memory.revision() !== input.sourceRevision || destination.memory.revision() !== input.destinationRevision) {
      throw new Error('Either memory changed. Reload the current notes before moving.');
    }
    const from = snapshot(source);
    const to = snapshot(destination);
    const plan = this.plan(input, from, to, time);
    this.validateText(source, destination, plan);
    const destinationTarget = plan.destination.kind === 'adopt' ? plan.destination.target : {
      file: plan.destination.row.file, entryId: input.target.entryId,
      fingerprint: teamLayerEntryFingerprint(plan.destination.row.after),
    };
    const saved = intent.parse({ input, owner, time, source: fingerprint(from),
      destination: fingerprint(to), written: fingerprint(to, plan.destination.steps),
      add: plan.destination.kind === 'add', target: destinationTarget });
    this.save([...rows, saved]);
    rows.push(saved);
    return saved;
  }

  private plan(input: Input, from: MemoryMoveSnapshot, to: MemoryMoveSnapshot, time: string): MemoryMovePlan {
    const planned = planMemoryMove(from, to, { today: time.slice(0, 10), target: input.target });
    if (!planned) throw new Error('Choose another memory.');
    return planned;
  }

  private validateText(source: Store, destination: Store, plan: MemoryMovePlan): void {
    source.memory.refuseSecret(plan.source.row.before);
    if (plan.destination.kind === 'add') destination.memory.refuseSecret(plan.destination.row.after);
    for (const [store, steps] of [[source, plan.source.steps], [destination, plan.destination.steps]] as const) {
      for (const step of steps) if (step.action === 'write') store.memory.refuseSecret(step.text);
    }
  }

  private publish(saved: Intent, source: Store, destination: Store) {
    const { input, time } = saved;
    const transaction = (side: 'from' | 'to') => ({ operationId: `memory-move:${input.operationId}:${side}`,
      hash: digest([input.operationId, input[side], input.target.entryId, side]) });
    const recorded = (store: Store, side: 'from' | 'to') => {
      const tx = transaction(side);
      const row = store.memory.history().find(row => row.transaction?.operationId === tx.operationId);
      if (row && (row.transaction?.hash !== tx.hash || row.op !== (side === 'from' ? 'remove' : 'add'))) {
        throw new Error('The memory move receipt belongs to a different change.');
      }
      return row?.id;
    };
    const removed = recorded(source, 'from');
    let added = recorded(destination, 'to');
    const to = snapshot(destination);
    const before = !added && saved.add;
    const revision = added ?? input.destinationRevision;
    if (destination.memory.revision() !== revision || fingerprint(to) !== (before ? saved.destination : saved.written)) {
      throw new Error('The destination memory changed during the move.');
    }
    if (removed) {
      if (before) throw new Error('The source removal has no destination receipt.');
      return { sourceRevision: removed, destinationRevision: revision };
    }
    const from = snapshot(source);
    if (source.memory.revision() !== input.sourceRevision || fingerprint(from) !== saved.source) {
      throw new Error('The source memory changed during the move.');
    }
    const plan = this.plan(input, from, to, time);
    this.validateText(source, destination, plan);
    if (before) {
      if (plan.destination.kind !== 'add' || fingerprint(to, plan.destination.steps) !== saved.written) {
        throw new Error('The destination no longer matches the planned move.');
      }
      added = destination.memory.publishMove(plan.destination, transaction('to'), time);
    } else if (plan.destination.kind !== 'adopt') {
      throw new Error('The move no longer has its matching destination.');
    }
    return { sourceRevision: source.memory.publishMove(plan.source, transaction('from'), time),
      destinationRevision: added ?? input.destinationRevision };
  }
}

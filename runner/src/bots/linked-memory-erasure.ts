import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../fsutil.ts';
import type { MemoryHistoryRow, MemoryHistoryScope, MemoryMoveHistoryResult } from './memory-move-history.ts';
import type { BotWorkspaceIdentity } from './repository.ts';

const ownerSchema = z.strictObject({ workspaceId: z.uuid(), ownerRunnerId: z.string().min(1), epoch: z.int().positive() });
const scopeSchema = z.strictObject({ kind: z.enum(['bot', 'team', 'group']), id: z.uuid() });
const id = z.string().min(1).max(128);
const revision = id;
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const version = z.strictObject({ file: id, entryId: id, fingerprint: hash });
const row = z.strictObject({ scope: scopeSchema, target: version });
const confirmationSchema = z.strictObject({
  owner: ownerSchema, start: row, confirmedAdoptions: z.array(id), fingerprint: hash,
});
const target = z.strictObject({
  scope: scopeSchema, entryId: id, expectedRevision: revision, rows: z.array(version).min(1),
  origins: z.array(z.strictObject({ target: version, revision })),
});
const savedChild = z.strictObject({ target, operationId: id, revision: revision.optional() });
const savedIntent = z.strictObject({
  operationId: id, confirmation: confirmationSchema, time: z.iso.datetime({ offset: true }),
  children: z.array(savedChild).min(1), done: z.boolean(),
});
const request = z.strictObject({ operationId: id, confirmation: confirmationSchema });
const intents = z.array(savedIntent);

export type LinkedMemoryErasureConfirmation = z.infer<typeof confirmationSchema>;
export type LinkedMemoryErasureTarget = z.infer<typeof target>;
export type LinkedMemoryErasureChild = LinkedMemoryErasureTarget & BotWorkspaceIdentity & {
  parentOperationId: string;
  operationId: string;
  time: string;
};
export type LinkedMemoryErasureAcknowledgements = {
  localCopies: boolean;
  managedBackups: boolean;
  mirror: boolean;
  retiredSources: boolean;
  devices: boolean;
};
export type LinkedMemoryErasureOptions = {
  root: string;
  identity: () => BotWorkspaceIdentity;
  canWrite: () => boolean;
  now: () => string;
  protect: () => void;
  historyForErasure: (start: MemoryHistoryRow, confirmedAdoptions: ReadonlySet<string>) => MemoryMoveHistoryResult;
  revision: (scope: MemoryHistoryScope) => string;
  // Check exact saved rows and lineage without changing a file. A prior
  // receipt must match this child, including when progress was not saved.
  validateLocal: (child: LinkedMemoryErasureChild) => void;
  // Use the ordinary per-scope erasure with the original expected revision.
  // An existing exact journal receipt must win over the revision check; an
  // unrelated receipt or a missing note alone must not count. Fence before writing.
  eraseLocal: (child: LinkedMemoryErasureChild, beforeWrite: () => void) => { revision: string };
  // Reconcile all children and the current authoritative inventory together.
  // True means acknowledged (or authoritatively not required), not unavailable.
  // Fence any effects after awaits; use the saved workspace/epoch on remote calls.
  confirmAcknowledgements: (children: readonly (LinkedMemoryErasureChild & { revision: string })[],
    assertOwner: () => void) => Promise<LinkedMemoryErasureAcknowledgements>;
  writeFile?: typeof atomicWriteFileSync;
};

type Intent = z.infer<typeof savedIntent>;
type SavedChild = z.infer<typeof savedChild>;
type Status = { done: boolean };
type Preparation = Exclude<MemoryMoveHistoryResult, { status: 'exact' }> | {
  status: 'ready'; confirmation: LinkedMemoryErasureConfirmation; targets: LinkedMemoryErasureTarget[];
};

const scopeKey = ({ kind, id }: MemoryHistoryScope) => `${kind}:${id}`;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const versionKey = ({ file, entryId, fingerprint }: z.infer<typeof version>) => JSON.stringify([file, entryId, fingerprint]);
const sameOwner = (a: BotWorkspaceIdentity, b: BotWorkspaceIdentity) =>
  a.workspaceId === b.workspaceId && a.epoch === b.epoch && a.ownerRunnerId === b.ownerRunnerId;
const confirmationHash = ({ owner, start, confirmedAdoptions }: Omit<LinkedMemoryErasureConfirmation, 'fingerprint'>,
  targets: readonly LinkedMemoryErasureTarget[]) => digest([owner, start, confirmedAdoptions, targets]);
const childPrefix = 'linked-note-erase:';
const childId = (owner: BotWorkspaceIdentity, parentOperationId: string, scope: MemoryHistoryScope) =>
  childPrefix + digest([owner, parentOperationId, scope]);

// This is an internal owner-only coordinator, not an authorization or lineage
// source. The caller holds the workspace's write lock and uses the same
// synchronous guard for ordinary memory changes, move recovery and restore.
// Use one instance per active workspace to coalesce async delivery per parent.
export class LinkedMemoryErasure {
  private readonly options: LinkedMemoryErasureOptions;
  private readonly file: string;
  private readonly flights = new Map<string, Promise<Status | undefined>>();

  constructor(options: LinkedMemoryErasureOptions) {
    this.options = options;
    this.file = join(options.root, 'linked-memory-erasures.json');
  }

  private read(): Intent[] {
    const stat = lstatSync(this.file, { throwIfNoEntry: false });
    if (!stat) return [];
    if (!stat.isFile()) throw new Error('The linked memory erasure journal must be a regular file.');
    const records = intents.parse(JSON.parse(readFileSync(this.file, 'utf8')));
    if (new Set(records.map(record => record.operationId)).size !== records.length || records.some(record => {
      const { confirmation, children, operationId, done } = record;
      return confirmation.fingerprint !== confirmationHash(confirmation, children.map(child => child.target)) ||
        new Set(children.map(child => scopeKey(child.target.scope))).size !== children.length ||
        children.some(child => child.operationId !== childId(confirmation.owner, operationId, child.target.scope) || (done && !child.revision));
    })) throw new Error('The linked memory erasure journal is inconsistent.');
    return records;
  }

  private save(records: Intent[]): void {
    (this.options.writeFile ?? atomicWriteFileSync)(this.file, JSON.stringify(records) + '\n', 0o600);
  }

  private assertOwner(owner: BotWorkspaceIdentity): void {
    if (!this.options.canWrite() || !sameOwner(owner, this.options.identity())) {
      throw new Error('Only the current Bot workspace owner can continue linked memory erasure.');
    }
  }

  pendingOperations(): string[] {
    return this.read().filter(record => !record.done).map(record => record.operationId);
  }

  assertSettled(scope: MemoryHistoryScope): void {
    if (this.read().some(record => !record.done && record.children.some(child => scopeKey(child.target.scope) === scopeKey(scope)))) {
      throw new Error('Finish the pending linked memory erasure for this memory first.');
    }
  }

  prepare(rawStart: MemoryHistoryRow, rawAdoptions: readonly string[] = []): Preparation {
    const owner = ownerSchema.parse(this.options.identity());
    this.assertOwner(owner);
    const start = row.parse(rawStart);
    const confirmedAdoptions = z.array(id).parse(rawAdoptions).sort(order);
    const history = this.options.historyForErasure(start, new Set(confirmedAdoptions));
    this.assertOwner(owner);
    if (history.status !== 'exact') return history;
    const adopted = history.moves.filter(move => move.destination === 'adopted').map(move => move.operationId).sort(order);
    if (JSON.stringify(confirmedAdoptions) !== JSON.stringify(adopted)) {
      throw new Error('Confirm exactly the adopted rows for this linked memory erasure.');
    }

    const grouped = Map.groupBy(history.rows.map(r => row.parse(r)), r => scopeKey(r.scope));
    const origins = Map.groupBy(history.origins, origin => scopeKey(origin.row.scope));
    if (!grouped.get(scopeKey(start.scope))?.some(r => versionKey(r.target) === versionKey(start.target)) ||
        [...origins.keys()].some(key => !grouped.has(key))) {
      throw new Error('The linked memory erasure lineage does not match the selected row.');
    }
    const targets = [...grouped].sort(([a], [b]) => order(a, b)).map(([key, entries]) => {
      const scope = entries[0].scope;
      const rows = entries.map(r => r.target).sort((a, b) => order(versionKey(a), versionKey(b)));
      const known = new Set(rows.map(versionKey));
      const births = (origins.get(key) ?? []).map(origin => ({ target: origin.row.target, revision: origin.revision }))
        .sort((a, b) => order(versionKey(a.target), versionKey(b.target)) || order(a.revision, b.revision));
      if (rows.some(r => r.entryId !== start.target.entryId) || births.some(origin => !known.has(versionKey(origin.target)))) {
        throw new Error('The linked memory erasure lineage contains an unrelated row.');
      }
      return target.parse({ scope, entryId: start.target.entryId, rows, origins: births, expectedRevision: this.options.revision(scope) });
    });
    this.assertOwner(owner);
    const binding = { owner, start, confirmedAdoptions };
    return { status: 'ready', targets, confirmation: { ...binding, fingerprint: confirmationHash(binding, targets) } };
  }

  // Admit only after the owner approves the preview. Recompute all proof and
  // revisions under the workspace lock, then write the complete intent before
  // any child can run. Replays compare the saved approval, not today's history.
  begin(raw: z.infer<typeof request>): Status {
    const { operationId, confirmation } = request.parse(raw);
    if (operationId.startsWith(childPrefix)) throw new Error('That operation ID is reserved for linked erasure children.');
    const { owner } = confirmation;
    this.assertOwner(owner);
    const records = this.read();
    const existing = records.find(record => record.operationId === operationId);
    if (existing) {
      if (digest(existing.confirmation) !== digest(confirmation)) {
        throw new Error('That operation ID already belongs to another linked memory erasure.');
      }
      return { done: existing.done };
    }
    if (records.some(record => record.confirmation.owner.workspaceId !== owner.workspaceId ||
        record.confirmation.owner.epoch > owner.epoch || (!record.done && !sameOwner(record.confirmation.owner, owner)))) {
      throw new Error('The linked memory erasure journal belongs to another workspace owner.');
    }
    const prepared = this.prepare(confirmation.start, confirmation.confirmedAdoptions);
    if (prepared.status !== 'ready' || digest(prepared.confirmation) !== digest(confirmation)) {
      throw new Error('The linked memory erasure confirmation is stale or incomplete. Confirm the current notes again.');
    }
    const scopes = new Set(prepared.targets.map(item => scopeKey(item.scope)));
    if (records.some(record => !record.done && record.children.some(child => scopes.has(scopeKey(child.target.scope))))) {
      throw new Error('Finish the pending linked memory erasure for this memory first.');
    }
    const record = savedIntent.parse({
      operationId, confirmation, time: this.options.now(), done: false,
      children: prepared.targets.map(target => ({ target, operationId: childId(owner, operationId, target.scope) })),
    });
    this.assertOwner(owner);
    this.options.protect();
    this.assertOwner(owner);
    this.save([...records, record]);
    return { done: false };
  }

  resume(operationId: string): Promise<Status | undefined> {
    const running = this.flights.get(operationId);
    if (running) return running;
    const flight = Promise.resolve().then(() => this.deliver(operationId)).finally(() => { this.flights.delete(operationId); });
    this.flights.set(operationId, flight);
    return flight;
  }

  private async deliver(operationId: string): Promise<Status | undefined> {
    const records = this.read();
    const intent = records.find(record => record.operationId === operationId);
    if (!intent) return undefined;
    const { owner } = intent.confirmation;
    const fence = () => this.assertOwner(owner);
    fence();
    if (intent.done) return { done: true };
    const input = (child: SavedChild): LinkedMemoryErasureChild => ({ ...structuredClone(child.target), ...owner,
      operationId: child.operationId, parentOperationId: intent.operationId, time: intent.time });
    // Revisions alone miss out-of-band Markdown edits. Check every child
    // before erasing the first one so drift at the destination cannot cause
    // a partial erasure on its source.
    for (const child of intent.children) {
      fence();
      this.options.validateLocal(input(child));
    }
    const acknowledged = intent.children.map(child => {
      fence();
      if (!child.revision) {
        const receipt = this.options.eraseLocal(input(child), fence);
        fence();
        child.revision = revision.parse(receipt.revision);
        this.save(records);
      }
      return { ...input(child), revision: child.revision };
    });
    fence();
    const acks = await this.options.confirmAcknowledgements(acknowledged, fence);
    fence();
    if (acks?.localCopies !== true || acks.managedBackups !== true || acks.mirror !== true ||
        acks.retiredSources !== true || acks.devices !== true) return { done: false };
    // Another non-overlapping parent can have been admitted while awaiting
    // delivery. Merge into the latest journal and never clobber its progress.
    const latest = this.read();
    const current = latest.find(record => record.operationId === operationId);
    if (!current || digest(current) !== digest(intent)) throw new Error('The linked memory erasure receipt changed during delivery.');
    current.done = true;
    this.save(latest);
    fence();
    return { done: true };
  }
}

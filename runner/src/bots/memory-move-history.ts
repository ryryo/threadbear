import { cleanTopic, entryId, MAIN, parseMemory } from './ported/memory-entries.js';
import { teamLayerEntryFingerprint } from './ported/memory-layer.js';
import type { MemoryLayerTarget } from './ported/memory-layer.js';
import type { MemoryChange } from './ported/personal-memory.js';

export type MemoryHistoryScope = { kind: 'bot' | 'team' | 'group'; id: string };
export type MemoryHistoryRow = { scope: MemoryHistoryScope; target: MemoryLayerTarget };

// Only committed, workspace-validated receipts. For adoption, destinationRevision
// is the pre-existing destination head, not an add event (no write took place).
export type MemoryMoveLink = {
  operationId: string;
  from: MemoryHistoryRow;
  to: MemoryHistoryRow;
  sourceRevision: string;
  destinationRevision: string;
  destination: 'added' | 'adopted';
};

export type MemoryHistorySnapshot = {
  scope: MemoryHistoryScope;
  state: 'available';
  revision: string;
  files: readonly { file: string; content: string }[];
  // Complete, settled PersonalMemory.history(), newest first; not historyPage().
  history: readonly (MemoryChange & { tidy?: unknown; backupSource?: unknown; moved?: unknown; movedTo?: unknown })[];
  // Optional side effects (e.g. layer overflow). The caller must prove these
  // from that operation's complete before/after state, not from matching IDs
  // or by comparing the old row to today's file. They only cover file moves.
  fileMoves?: readonly { revision: string; previous: MemoryLayerTarget; next: MemoryLayerTarget }[];
} | { scope: MemoryHistoryScope; state: 'unavailable' | 'discarded' };

export type MemoryHistoryBlockedReason = 'history-unavailable' | 'scope-discarded' | 'ambiguous-id' |
  'unproven-lineage' | 'unproven-move' | 'unproven-file-move' | 'unproven-tidy' | 'unproven-undo' | 'merge' | 'erased';
export type MemoryMoveHistoryResult = {
  status: 'exact';
  rows: MemoryHistoryRow[];
  // The original add's journal locator, not the copied destination add or
  // its actor/source metadata. An independently adopted row has its own origin.
  origins: { row: MemoryHistoryRow; revision: string }[];
  moves: MemoryMoveLink[];
} | { status: 'blocked'; reason: MemoryHistoryBlockedReason; scope: MemoryHistoryScope; revision?: string }
  | { status: 'blocked'; reason: 'adoption-confirmation-required'; adoptions: MemoryMoveLink[] };

type Available = Extract<MemoryHistorySnapshot, { state: 'available' }>;
type Change = Available['history'][number];
type Target = MemoryLayerTarget;
type Delta = { previous?: Target; next?: Target };
type Occurrence = { first: Target; revision: string; rows: Map<string, Target>; neighbours: Set<Occurrence> };
type Active = { target: Target; occurrence: Occurrence };
type Event = Delta & { change: Change; occurrence?: Occurrence };

const scopeOf = ({ kind, id }: MemoryHistoryScope) => ({ kind, id });
const targetOf = ({ file, entryId, fingerprint }: Target) => ({ file, entryId, fingerprint });
const rowOf = ({ scope, target }: MemoryHistoryRow) => ({ scope: scopeOf(scope), target: targetOf(target) });
const scopeKey = ({ kind, id }: MemoryHistoryScope) => JSON.stringify([kind, id]);
const targetKey = ({ file, fingerprint }: Target) => JSON.stringify([file, fingerprint]);
const same = (a?: Target, b?: Target) => a === undefined || b === undefined ? a === b :
  a.file === b.file && a.entryId === b.entryId && a.fingerprint === b.fingerprint;
const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function fileName(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  if (name === MAIN) return true;
  const topic = cleanTopic(name);
  return topic !== undefined && name === `${topic}.md`;
}
const validTarget = (target: Target) => fileName(target.file) && typeof target.entryId === 'string' && target.entryId !== '' &&
  /^[a-f0-9]{64}$/.test(target.fingerprint);

class Blocked extends Error {
  readonly reason: MemoryHistoryBlockedReason;
  readonly scope: MemoryHistoryScope;
  readonly revision: string | undefined;

  constructor(reason: MemoryHistoryBlockedReason, scope: MemoryHistoryScope, revision?: string) {
    super(reason);
    this.reason = reason;
    this.scope = scope;
    this.revision = revision;
  }
}
type Block = (reason: MemoryHistoryBlockedReason) => never;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Parse the same raw rows that the move planner fingerprints. A tidy result
// also identifies its other inputs in `merged`, not only by the resulting ID.
function rowsIn(file: string, content: string, wanted: string, block: Block): Target[] {
  const { entries, lines } = parseMemory(content);
  return entries.flatMap(entry => {
    const id = entryId(entry);
    const merged: unknown = (entry.meta as { merged?: unknown } | undefined)?.merged;
    if (typeof merged === 'string' && (id === wanted || merged.split(/\s+/).includes(wanted))) block('merge');
    return id === wanted ? [{ file, entryId: id, fingerprint: teamLayerEntryFingerprint(lines[entry.line]) }] : [];
  });
}

function single(targets: Target[], block: Block): Target | undefined {
  if (targets.length > 1) block('ambiguous-id');
  return targets[0];
}

function journalLine(file: string, line: unknown, wanted: string, block: Block, reason: MemoryHistoryBlockedReason) {
  if (typeof line !== 'string' || /[\r\n]/.test(line) || !/^\s*[-*]\s+\S/.test(line) || parseMemory(line).entries.length !== 1) return block(reason);
  return rowsIn(file, line, wanted, block)[0];
}

function tidyDelta(payload: unknown, wanted: string, active: Target | undefined, block: Block): Delta {
  if (!record(payload) || !Array.isArray(payload.files) || !payload.files.length || !Array.isArray(payload.retired)) return block('unproven-tidy');
  const touched = new Set<string>();
  const before: Target[] = [];
  const after: Target[] = [];
  const retired: Target[] = [];
  for (const f of payload.files as unknown[]) {
    if (!record(f) || !fileName(f.file) || touched.has(f.file) ||
        (f.before !== null && typeof f.before !== 'string') || (f.after !== null && typeof f.after !== 'string')) return block('unproven-tidy');
    touched.add(f.file);
    if (f.before !== null) before.push(...rowsIn(f.file, f.before, wanted, block));
    if (f.after !== null) after.push(...rowsIn(f.file, f.after, wanted, block));
  }
  for (const r of payload.retired as unknown[]) {
    if (!record(r) || !fileName(r.file)) return block('unproven-tidy');
    const target = journalLine(r.file, r.line, wanted, block, 'unproven-tidy');
    if (r.into === wanted || (target && r.into !== undefined)) return block('merge');
    if (target) retired.push(target);
  }
  const previous = single(before, block);
  const next = single(after, block);
  const retiredRow = single(retired, block);
  if (active && touched.has(active.file) && !same(active, previous)) return block('unproven-tidy');
  // The native tidy writer can retain an unchanged row, relocate it verbatim,
  // or retire it with a matching retired record. A changed body isn't a move.
  if ((next && (!previous || previous.fingerprint !== next.fingerprint)) ||
      !same(retiredRow, next ? undefined : previous)) return block('unproven-tidy');
  return { previous, next };
}

function directDelta(change: Change, wanted: string, block: Block): Delta {
  const { file, op } = change;
  if (op === 'move') {
    const previous = journalLine(file, change.after, wanted, block, 'unproven-file-move');
    if (!previous) return {};
    if (!fileName(change.to) || change.to === file || change.before !== undefined) return block('unproven-file-move');
    return { previous, next: { ...previous, file: change.to } };
  }
  if (op !== 'add' && op !== 'replace' && op !== 'remove') return block('unproven-lineage');
  const reason = change.restored === undefined ? 'unproven-lineage' : 'unproven-undo';
  const previous = op === 'add' ? undefined : journalLine(file, change.before, wanted, block, reason);
  const next = op === 'remove' ? undefined : journalLine(file, change.after, wanted, block, reason);
  if (op === 'replace' && Boolean(previous) !== Boolean(next)) return block(reason);
  if (next && change.backupSource !== undefined) return block('unproven-lineage');
  return { previous, next };
}

// Replay one ID at a time against the full scope journal. A new presence is a
// separate occurrence unless it's an exact inverse (Undo). Equality of raw
// bytes never joins two occurrences separated by absence.
function replay(snapshot: Available, wanted: string, adoptionHeads: ReadonlySet<string>) {
  const { scope, revision, history } = snapshot;
  if ((history[0]?.id ?? 'empty') !== revision) throw new Blocked('history-unavailable', scope, revision);
  const events = new Map<string, Event>();
  const undone = new Set<string>();
  const adoptedAt = new Map<string, Active>();
  const occurrences: Occurrence[] = [];
  const pairs = Map.groupBy((snapshot.fileMoves ?? []).filter(pair => pair.previous.entryId === wanted || pair.next.entryId === wanted), pair => pair.revision);
  let active: Active | undefined;
  let latestTidy: string | undefined;
  for (let i = history.length - 1; i >= 0; i--) {
    const change = history[i];
    const block: Block = reason => { throw new Blocked(reason, scope, change.id); };
    if (typeof change.id !== 'string' || !change.id || change.id === 'empty' || events.has(change.id) || !fileName(change.file) ||
        change.scope !== (scope.kind === 'bot' ? 'own' : scope.kind) ||
        (change.transaction !== undefined && typeof change.transaction?.operationId !== 'string')) block('history-unavailable');
    const pair = pairs.get(change.id);
    pairs.delete(change.id);
    if (change.erasedEntryId === wanted || (change.op === 'erase' && change.entryId === wanted)) block('erased');
    const inverse = change.restored === undefined ? undefined : events.get(change.restored);
    let delta: Delta = {};
    let undoOccurrence: Occurrence | undefined;
    if (change.op === 'tidy') {
      if (change.restored === undefined) delta = tidyDelta(change.tidy, wanted, active?.target, block);
      else {
        if (!inverse || inverse.change.op !== 'tidy' || change.restored !== latestTidy ||
            inverse.change.restored !== undefined || undone.has(change.restored) || change.tidy !== undefined) return block('unproven-undo');
        delta = { previous: inverse.next, next: inverse.previous };
        undoOccurrence = inverse.occurrence;
        undone.add(change.restored);
      }
      latestTidy = change.id;
    } else if (change.op !== 'erase' && change.erasedEntryId === undefined) {
      delta = directDelta(change, wanted, block);
      if (change.restored !== undefined && (delta.previous || delta.next || inverse?.occurrence)) {
        const ops = { add: 'remove', remove: 'add', replace: 'replace' } as const;
        if (!inverse || !(change.op === 'add' || change.op === 'remove' || change.op === 'replace') ||
            inverse.change.op !== ops[change.op] || undone.has(change.restored) || !same(delta.previous, inverse.next) ||
            !same(delta.next, inverse.previous)) return block('unproven-undo');
        undoOccurrence = inverse.occurrence;
        undone.add(change.restored);
      }
    }
    if (change.moved !== undefined) {
      if (!Array.isArray(change.moved)) return block('unproven-file-move');
      const moved = single((change.moved as unknown[]).flatMap(line => {
        const target = journalLine(MAIN, line, wanted, block, 'unproven-file-move');
        return target ? [target] : [];
      }), block);
      // `movedTo` lists all written files, not which line went to which file.
      if (moved && (!pair || !same(moved, pair[0].previous) || !Array.isArray(change.movedTo) ||
          !(change.movedTo as unknown[]).includes(pair[0].next.file))) block('unproven-file-move');
    }
    if (pair) {
      const [proof] = pair;
      if (pair.length !== 1 || delta.previous || delta.next || change.restored !== undefined ||
          !(change.op === 'add' || change.op === 'replace' || change.op === 'move') ||
          !validTarget(proof.previous) || !validTarget(proof.next) || proof.previous.file === proof.next.file ||
          proof.previous.entryId !== wanted || proof.next.entryId !== wanted || proof.previous.fingerprint !== proof.next.fingerprint) {
        block('unproven-file-move');
      }
      delta = { previous: targetOf(proof.previous), next: targetOf(proof.next) };
    }
    const { previous, next } = delta;
    let occurrence: Occurrence | undefined;
    if (previous || next) {
      if (!same(active?.target, previous)) block(previous === undefined ? 'ambiguous-id' :
        change.restored !== undefined ? 'unproven-undo' : (pair || change.op === 'move') ? 'unproven-file-move' : 'unproven-lineage');
      if (previous && undoOccurrence && active?.occurrence !== undoOccurrence) block('unproven-undo');
      occurrence = active?.occurrence ?? undoOccurrence;
      if (!occurrence && next && change.op === 'add' && change.restored === undefined) {
        occurrence = { first: next, revision: change.id, rows: new Map(), neighbours: new Set() };
        occurrences.push(occurrence);
      }
      if (!occurrence) return block(change.restored === undefined ? 'unproven-lineage' : 'unproven-undo');
      if (next) occurrence.rows.set(targetKey(next), next);
      active = next ? { target: next, occurrence } : undefined;
    }
    events.set(change.id, { ...delta, change, occurrence });
    if (active && adoptionHeads.has(change.id)) adoptedAt.set(change.id, active);
  }
  const block: Block = reason => { throw new Blocked(reason, scope, revision); };
  if (pairs.size) block('unproven-file-move');
  const files = new Set<string>();
  const live: Target[] = [];
  for (const { file, content } of snapshot.files) {
    if (!fileName(file) || files.has(file) || typeof content !== 'string') block('history-unavailable');
    files.add(file);
    live.push(...rowsIn(file, content, wanted, block));
  }
  if (!files.has(MAIN)) block('history-unavailable');
  if (!same(single(live, block), active?.target)) block('unproven-lineage');
  return { occurrences, events, adoptedAt };
}

/**
 * Resolve an exact current or historical row. Supply all move receipts and
 * settled snapshots under the same owner fence, including all files in each
 * scope (not just linked topics). Pending moves, ACLs, completeness of the
 * captured history, and binding confirmation to revisions remain caller duties.
 */
export function expandMemoryMoveHistory({ start, snapshots, moves, confirmedAdoptions }: {
  start: MemoryHistoryRow;
  snapshots: readonly MemoryHistorySnapshot[];
  moves: readonly MemoryMoveLink[];
  confirmedAdoptions?: ReadonlySet<string>;
}): MemoryMoveHistoryResult {
  const wanted = start.target.entryId;
  try {
    if (!validTarget(start.target)) throw new Blocked('unproven-lineage', start.scope);
    const byScope = Map.groupBy(snapshots, item => scopeKey(item.scope));
    const byEndpoint = new Map<string, MemoryMoveLink[]>();
    for (const move of moves) {
      for (const endpoint of [move.from, move.to]) {
        if (endpoint.target.entryId !== wanted) continue;
        const key = scopeKey(endpoint.scope);
        const links = byEndpoint.get(key) ?? [];
        links.push(move);
        byEndpoint.set(key, links);
      }
    }
    const startKey = scopeKey(start.scope);
    const pending = new Map([[startKey, start.scope]]);
    const histories = new Map<string, ReturnType<typeof replay>>();
    const links = new Set<MemoryMoveLink>();
    for (const [key, scope] of pending) {
      const candidates = byScope.get(key);
      const snapshot = candidates?.length === 1 ? candidates[0] : undefined;
      if (!snapshot || snapshot.state !== 'available') throw new Blocked(snapshot?.state === 'discarded' ? 'scope-discarded' : 'history-unavailable', scope);
      const incident = byEndpoint.get(key) ?? [];
      histories.set(key, replay(snapshot, wanted, new Set(incident.filter(move => move.destination === 'adopted' && scopeKey(move.to.scope) === key)
        .map(move => move.destinationRevision))));
      for (const move of incident) {
        links.add(move);
        for (const end of [move.from, move.to]) pending.set(scopeKey(end.scope), end.scope);
      }
    }
    const added = new Set<Occurrence>();
    const operationIds = new Set<string>();
    const handled = new Set<Event>();
    const exactMoves: MemoryMoveLink[] = [];
    for (const move of links) {
      const { from, to, operationId, sourceRevision, destinationRevision, destination } = move;
      if (!operationId || operationIds.has(operationId) || scopeKey(from.scope) === scopeKey(to.scope) ||
          !validTarget(from.target) || !validTarget(to.target) || from.target.entryId !== wanted || to.target.entryId !== wanted) {
        throw new Blocked('unproven-move', from.scope, sourceRevision);
      }
      operationIds.add(operationId);
      const source = histories.get(scopeKey(from.scope))?.events.get(sourceRevision);
      if (!source?.occurrence || source.change.op !== 'remove' || !same(source.previous, from.target) ||
          source.change.transaction?.operationId !== `memory-move:${operationId}:from` || handled.has(source)) {
        throw new Blocked('unproven-move', from.scope, sourceRevision);
      }
      handled.add(source);
      const dest = histories.get(scopeKey(to.scope));
      let arrival: Occurrence | undefined;
      if (destination === 'added') {
        const event = dest?.events.get(destinationRevision);
        if (!event?.occurrence || event.change.op !== 'add' || !same(event.next, to.target) || event.change.restored !== undefined ||
            event.change.transaction?.operationId !== `memory-move:${operationId}:to` || handled.has(event)) {
          throw new Blocked('unproven-move', to.scope, destinationRevision);
        }
        handled.add(event);
        added.add(event.occurrence);
        arrival = event.occurrence;
      } else if (destination === 'adopted') {
        const adopted = dest?.adoptedAt.get(destinationRevision);
        if (adopted && same(adopted.target, to.target)) arrival = adopted.occurrence;
      }
      if (!arrival) throw new Blocked('unproven-move', to.scope, destinationRevision);
      source.occurrence.neighbours.add(arrival);
      arrival.neighbours.add(source.occurrence);
      exactMoves.push({ operationId, from: rowOf(from), to: rowOf(to), sourceRevision, destinationRevision, destination });
    }
    const matches = histories.get(startKey)?.occurrences.filter(run => run.rows.has(targetKey(start.target))) ?? [];
    const reached = new Set(matches);
    if (!matches.length) throw new Blocked('unproven-lineage', start.scope);
    // Several appearances of the same raw row are okay only if exact receipts
    // prove they all belong to the same component (e.g. a return trip).
    const linked = new Set([matches[0]]);
    for (const run of linked) for (const neighbour of run.neighbours) linked.add(neighbour);
    for (const match of reached) if (!linked.has(match)) throw new Blocked('ambiguous-id', start.scope);
    const rows: MemoryHistoryRow[] = [];
    const origins: { row: MemoryHistoryRow; revision: string }[] = [];
    for (const [key, history] of histories) {
      const scope = scopeOf(pending.get(key)!);
      for (const event of history.events.values()) {
        if (event.occurrence && event.change.transaction?.operationId.startsWith('memory-move:') && !handled.has(event)) {
          throw new Blocked('unproven-move', scope, event.change.id);
        }
      }
      const births = history.occurrences.filter(run => !added.has(run));
      if (births.length > 1 || history.occurrences.some(run => !linked.has(run))) throw new Blocked('ambiguous-id', scope);
      for (const run of births) origins.push({ row: { scope, target: run.first }, revision: run.revision });
      const uniqueRows = new Map(history.occurrences.flatMap(run => [...run.rows]));
      for (const target of uniqueRows.values()) rows.push({ scope, target });
    }
    if (!origins.length) throw new Blocked('unproven-lineage', start.scope);
    const rowKey = (row: MemoryHistoryRow) => `${scopeKey(row.scope)}${targetKey(row.target)}`;
    rows.sort((a, b) => order(rowKey(a), rowKey(b)));
    origins.sort((a, b) => order(rowKey(a.row), rowKey(b.row)));
    exactMoves.sort((a, b) => order(a.operationId, b.operationId));
    const adoptions = exactMoves.filter(move => move.destination === 'adopted');
    if (adoptions.some(move => !confirmedAdoptions?.has(move.operationId))) return { status: 'blocked', reason: 'adoption-confirmation-required', adoptions };
    return { status: 'exact', rows, origins, moves: exactMoves };
  } catch (error) {
    if (!(error instanceof Blocked)) throw error;
    return { status: 'blocked', reason: error.reason, scope: scopeOf(error.scope), ...(error.revision !== undefined && { revision: error.revision }) };
  }
}

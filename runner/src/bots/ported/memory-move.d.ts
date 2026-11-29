import type { MemoryLayerStep, MemoryLayerTarget } from './memory-layer.js';

export type MemoryMoveStep = MemoryLayerStep;
export type MemoryMoveTarget = MemoryLayerTarget;
export type MemoryMoveSnapshot = {
  readonly scope: { readonly kind: 'bot'; readonly id: string; readonly private: boolean } |
    { readonly kind: 'team' | 'group'; readonly id: string };
  readonly files: readonly { readonly file: string; readonly content: string }[];
  readonly erasedIds: readonly string[];
};

type MemoryMoveActor = { actor: 'user'; actorName: 'user' };
type MemoryMoveDestination = { kind: 'adopt'; target: MemoryMoveTarget; steps: [] } |
  { kind: 'add'; steps: MemoryMoveStep[]; row: MemoryMoveActor & {
    op: 'add'; file: string; after: string; moved?: string[]; movedTo?: string[];
  } };
export type MemoryMovePlan = {
  destination: MemoryMoveDestination;
  source: { steps: MemoryMoveStep[]; row: MemoryMoveActor & {
    op: 'remove'; file: string; before: string; removedTopic?: true;
  } };
};
export type MemoryMovePublication = Exclude<MemoryMoveDestination, { kind: 'adopt' }> | MemoryMovePlan['source'];

/**
 * Both inputs must be settled snapshots of already authorized scopes, with
 * MEMORY.md first (empty content when absent), all existing canonical Markdown
 * topics including unlinked ones, and current erasure IDs. The target finger-
 * print is the existing SHA-256 of the line returned by parseMemory, with no EOL.
 * today is the caller's YYYY-MM-DD; residentLimit defaults to the destination
 * scope's DS Bot text-only budget and is immaterial to a Team shared add.
 *
 * Steps are relative to their own scope's root. The caller owns revision and
 * file-fingerprint checks, secret checks, visibility, and durable publication:
 * add or prove the adopted row first, then recheck and remove the source. An
 * adoption must not be written or journaled as an add. The destination is not
 * given the source identity, file, or conversation provenance from its journal.
 * Private-to-shared moves with metadata that cannot be carried safely are
 * refused, not silently redacted. Never publish or expose the combined plan.
 * Returns undefined for the same scope, and throws for an invalid move.
 */
export function planMemoryMove(
  from: MemoryMoveSnapshot,
  to: MemoryMoveSnapshot,
  options: { readonly target: MemoryMoveTarget; readonly today: string; readonly residentLimit?: number },
): MemoryMovePlan | undefined;

import type { MemoryLayerStep } from './memory-layer.js';

export type MemoryWriteSnapshot = readonly { readonly file: string; readonly content: string }[];

type Remember = { text: string; topic?: string | null; until?: string; pin?: boolean; always?: boolean };
export type MemoryWriteChange =
  | ({ op: 'add' } & Remember)
  | ({ op: 'replace'; entry: string } & Remember)
  | { op: 'remove'; entry: string; topic?: string | null };

export type MemoryWriteOptions = {
  /** Team placement rules, not proof of membership or permission. */
  team?: boolean;
  /** Text-only resident budget for this scope. */
  residentLimit: number;
  today: string;
  /** Authenticated provenance for a new or replaced entry, never from a tool argument. */
  source: string;
  by?: string;
  /** For an actual add. The owner reserves this ID against live and erased IDs. */
  newId?: string;
  label?: string;
};

type Overflow = { moved?: string[]; movedTo?: string[] };
export type MemoryWriteRow = { file: string } & (
  | ({ op: 'add'; after: string; before?: never } & Overflow)
  | ({ op: 'replace'; before: string; after: string } & Overflow)
  | { op: 'remove'; before: string; after?: never; removedTopic?: true }
);

type Result = { file: string; entryId: string; message: string };
export type MemoryWritePlan = Result & (
  | { changed: false }
  | { changed: true; steps: MemoryLayerStep[]; row: MemoryWriteRow }
);

/**
 * Plan one mutation on a settled, already-authorized scope. Pass MEMORY.md
 * first (standard empty content if absent), then every flat topic file in
 * name order, including unlinked topics. The returned relative steps and row
 * form one intent. The caller owns all authorization, source derivation,
 * replay/erasure fences, secret redaction and journal validation/publication.
 * A duplicate add has no steps or row. Selector and validation errors throw.
 */
export function planMemoryWrite(snapshot: MemoryWriteSnapshot, change: MemoryWriteChange, options: MemoryWriteOptions): MemoryWritePlan;

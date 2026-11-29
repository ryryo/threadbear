export const MEMORY_LIMITS: { entry: number; bot: number; team: number; group: number };
export const REVIEW_MEMORY_MAX: number;
export const MAIN: 'MEMORY.md';
export function cleanEntry(raw: unknown): string;
export function cleanDay(raw: unknown): string | undefined;
export function cleanTopic(raw: unknown): string | undefined;
export function looksSecret(raw: string): boolean;
export function squash(raw: string): string;
export function parseAsk(text: string): { reply: string; changes: unknown[] };
export function parseReview(text: string): {
  changes: { op: 'add' | 'edit' | 'remove'; entry?: number; text?: string; until?: unknown; team?: unknown; topic?: unknown; for?: unknown; group?: unknown }[];
  leftOut: unknown[];
} | undefined;

type MemoryEntry = { line: number; text: string; meta?: { id?: string } };
export function parseMemory(content: unknown): { lines: string[]; entries: MemoryEntry[]; links: string[] };
export function entryId(entry: Pick<MemoryEntry, 'meta' | 'text'>): string;
type ReviewEntry = { text: string; meta?: { added?: string } };
type ReviewFile<E extends ReviewEntry> = { topic?: string; entries: readonly E[] };
export function reviewEntries<E extends ReviewEntry>(home: readonly ReviewFile<E>[], team: readonly ReviewFile<E>[],
  budget?: number, about?: string, tag?: 'own' | 'group'):
  { numbered: (E & { scope: 'own' | 'group' | 'team'; file: ReviewFile<E> })[]; left: number };

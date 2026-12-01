export type MemoryNote = { id: string; text: string; pinned: boolean; until?: string; topic?: string };
export type MemoryChange = {
  id: string;
  time: string;
  file: string;
  scope: 'own' | 'team' | 'project' | 'group';
  op: 'add' | 'remove' | 'replace' | 'tidy' | 'erase' | 'move';
  before?: string;
  after?: string;
  restored?: string;
  entryId?: string;
  erasedEntryId?: string;
  sourceThreadId?: string;
  sourceTurnId?: string;
  sourceSeq?: number;
  actor?: string;
  transaction?: { operationId: string; hash: string; note?: MemoryNote };
  review?: ReviewReceipt;
  tidy?: {
    counts: TidyCounts;
    files: { before: string | null; after: string | null }[];
    retired: { line: string; into?: string }[];
  };
};

export type ReviewSource = { reportId: string; index: number; conversationId: string; threadId: string; first: number; through: number };
export type ReviewReceipt = ReviewSource & { operationId: string; acceptedText?: string; erased?: true };
export type ScopeChange = { op: 'add'; text: string; until?: string; topic?: string }
  | { op: 'remember-replace'; text: string; match: string; topic?: string; topicsOnly: boolean }
  | { op: 'edit'; entryId: string; text: string }
  | { op: 'pin'; entryId: string; pinned: boolean }
  | { op: 'layer'; entryId: string; always: boolean }
  | { op: 'remove'; entryId: string }
  | { op: 'restore'; changeId: string };
type BotNoteSource = { actor: string; sourceThreadId: string; sourceTurnId: string; sourceSeq: number; pin: boolean };
type TidyEntry = { text: string; file: { topic?: string }; meta: { added?: string } };
export type TidyCounts = { merged: number; moved: number; retired: number };
type TidyInput = { revision: string; numbered: TidyEntry[]; ended: TidyEntry[] };

export type BackupMemoryNote = { entryId: string; file: string; line: string; checksum: string };

export class PersonalMemory {
  constructor(root: string, options?: { scope?: 'own' | 'team' | 'project' | 'group'; base?: string; redact?: (text: string) => string });
  list(today: string): MemoryNote[];
  search(query: string, today: string): MemoryNote[];
  panelEntries(today: string): { size: number; entries: (MemoryNote & {
    added?: string; by?: string; source?: string; expired: boolean;
  })[] };
  files(): (ReturnType<typeof import('./memory-entries.js').parseMemory> & { file: string; content: string })[];
  snapshotForMove(scope: import('./memory-move.js').MemoryMoveSnapshot['scope']): import('./memory-move.js').MemoryMoveSnapshot;
  targetForMove(id: string): import('./memory-move.js').MemoryMoveTarget;
  publishMove(part: import('./memory-move.js').MemoryMovePlan['source'] |
    Extract<import('./memory-move.js').MemoryMovePlan['destination'], { kind: 'add' }>,
    transaction: { operationId: string; hash: string }, time: string): string;
  refuseSecret(text: string): void;
  history(): MemoryChange[];
  historyPage(before?: string): { rows: MemoryChange[]; more: string | null };
  revision(): string;
  lastErasure(): string | undefined;
  add(text: string, options: { until?: string; sourceThreadId?: string; pin?: boolean }, time: string): MemoryNote;
  replace(id: string, text: string, time: string): MemoryNote;
  remove(id: string, time: string): void;
  restore(id: string, time: string): void;
  previewBackupNotes(sources: readonly BackupMemoryNote[]): { id: string; text: string }[];
  restoreBackupNote(source: BackupMemoryNote, operationId: string, expectedRevision: string, time: string,
    protect: () => void): { revision: string };
  erase(id: string, operationId: string, expectedRevision: string, time: string, protect: () => void, allowMissing?: boolean): { revision: string };
  change(mutation: ScopeChange, operationId: string, expectedRevision: string, time: string, source?: BotNoteSource, committed?: () => void): { revision: string; note?: MemoryNote };
  tidyInput(today: string): TidyInput | undefined;
  tidy(input: TidyInput, reply: string, operationId: string, time: string): { revision: string; counts: TidyCounts };
  tidyResult(operationId: string): { revision: string; counts: TidyCounts } | undefined;
  approveReview(change: import('../memory-review.ts').ReviewChange, receipt: ReviewReceipt, time: string, redact: (text: string) => string): ReviewReceipt;
}

import type { MemoryLayerTarget } from './memory-layer.js';
import type { MemoryMovePublication, MemoryMoveSnapshot } from './memory-move.js';
import type { MemoryWriteChange } from './memory-write.js';

export type MemoryNote = { id: string; text: string; pinned: boolean; until?: string; topic?: string };
export type MemoryChange = {
  id: string;
  time: string;
  file: string;
  scope: 'own' | 'team' | 'project' | 'group';
  op: 'add' | 'remove' | 'replace' | 'tidy' | 'erase' | 'move';
  to?: string;
  before?: string;
  after?: string;
  restored?: string;
  entryId?: string;
  erasedEntryId?: string;
  sourceThreadId?: string;
  sourceTurnId?: string;
  sourceSeq?: number;
  actor?: string;
  transaction?: { operationId: string; hash: string; note?: MemoryNote; source?: 'group-review' };
  review?: ReviewReceipt;
};

export type ReviewSource = { reportId: string; index: number; conversationId: string; threadId: string; first: number; through: number };
export type ReviewReceipt = ReviewSource & { operationId: string; acceptedText?: string; erased?: true };
export type ScopeChange = { op: 'add'; text: string; until?: string }
  | { op: 'edit'; entryId: string; text: string; target?: MemoryLayerTarget }
  | { op: 'remove'; entryId: string; target?: MemoryLayerTarget }
  | { op: 'pin'; entryId: string; pinned: boolean; target?: MemoryLayerTarget }
  | { op: 'restore'; changeId: string };
type BotNoteSource = { actor: string; sourceThreadId: string; sourceTurnId: string; sourceSeq: number; pin: boolean };
type TidyEntry = { text: string; file: { topic?: string }; meta: { added?: string } };
export type TidyCounts = { merged: number; moved: number; retired: number };
type TidyInput = { revision: string; numbered: TidyEntry[]; ended: TidyEntry[] };

export type BackupMemoryNote = { entryId: string; file: string; line: string; checksum: string };
export type GroupReviewApplyResult = { outcome: 'kept'; revision: string; entryId: string }
  | { outcome: 'changed'; revision: string; entryId: string }
  | { outcome: 'rejected'; revision: string };
export type TeamLayerChange = { op: 'layer'; target: MemoryLayerTarget; always: boolean };
type RecallFile = ReturnType<typeof import('./memory-entries.js').parseMemory> & { file: string; content: string; topic?: string };
export type MemoryRecallCache = Map<string, { revision?: string; file: RecallFile }>;

export class PersonalMemory {
  constructor(root: string, options?: { scope?: 'own' | 'team' | 'project' | 'group'; base?: string; redact?: (text: string) => string });
  list(today: string, allTopics?: boolean): MemoryNote[];
  residentNotes(today: string): MemoryNote[];
  reviewSnapshot(today: string): { revision: string; size: number; notes: (MemoryNote & { added?: string })[] } | undefined;
  panelEntries(today: string, includeTargets?: boolean): { size: number; entries: (MemoryNote & { added?: string; by?: string; source?: string; expired: boolean; target?: MemoryLayerTarget })[] };
  search(query: string, today: string): MemoryNote[];
  files(): (ReturnType<typeof import('./memory-entries.js').parseMemory> & { file: string; content: string })[];
  recallFiles(cache: MemoryRecallCache): RecallFile[];
  refuseSecret(text: string): void;
  history(): MemoryChange[];
  historyPage(before?: string): { rows: MemoryChange[]; more: string | null };
  revision(): string;
  lastErasure(): string | undefined;
  add(text: string, options: { until?: string; sourceThreadId?: string }, time: string): MemoryNote;
  replace(id: string, text: string, time: string): MemoryNote;
  remove(id: string, time: string): void;
  restore(id: string, time: string): void;
  previewBackupNotes(sources: readonly BackupMemoryNote[]): { id: string; text: string }[];
  restoreBackupNote(source: BackupMemoryNote, operationId: string, expectedRevision: string, time: string,
    protect: () => void): { revision: string };
  erase(id: string, operationId: string, expectedRevision: string, time: string, protect: () => void, allowMissing?: boolean): { revision: string };
  change(mutation: ScopeChange, operationId: string, expectedRevision: string, time: string, source?: BotNoteSource): { revision: string; note?: MemoryNote };
  changeFromBot(mutation: MemoryWriteChange, operationId: string, time: string, source: Omit<BotNoteSource, 'pin'> & { label?: string },
    bind: (result: { snapshot: string; unchangedRevision?: string }) => void,
    expectedSnapshot?: string): { revision: string; changed: boolean; message: string };
  changeGroupReview(change: import('../memory-review.ts').ReviewChange, operationId: string, time: string,
    source?: string, replayOnly?: boolean): GroupReviewApplyResult;
  changeLayer(mutation: TeamLayerChange, operationId: string, expectedRevision: string, time: string, protect: () => void): { revision: string };
  snapshotForMove(scope: MemoryMoveSnapshot['scope']): MemoryMoveSnapshot;
  publishMove(part: MemoryMovePublication, transaction: { operationId: string; hash: string }, time: string): string;
  tidyInput(today: string): TidyInput | undefined;
  tidy(input: TidyInput, reply: string, operationId: string, time: string, onUnreadableReply?: () => void): { revision: string; counts: TidyCounts };
  tidyResult(operationId: string): { revision: string; counts: TidyCounts } | undefined;
  tidyView(): ({ batch: string; revision: string; at: string; items: { op: 'retired' | 'merged' | 'moved'; text: string; topic?: string }[] } & TidyCounts) | null;
  approveReview(change: import('../memory-review.ts').ReviewChange, receipt: ReviewReceipt, time: string, redact: (text: string) => string): ReviewReceipt;
  reviewAddMatch(text: string, today: string, expectedId?: string): string | undefined;
}

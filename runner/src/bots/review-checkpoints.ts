import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { atomicWriteFileSync } from '../fsutil.ts';
import { PROVIDERS } from '../protocol.ts';
import type { ReviewChange } from './memory-review.ts';
import { REVIEW_CHANGES_MAX } from './ported/memory-copy.js';
import { MEMORY_LIMITS } from './ported/memory-entries.js';
import type { MemoryChange, ReviewReceipt } from './ported/personal-memory.js';
import { botOperationId, type Conversation } from './repository.ts';

const sequence = z.int().nonnegative();
const evidence = z.object({
  purpose: z.literal('bot-memory-review'), botId: z.uuid(), conversationId: z.uuid(), threadId: z.uuid(),
  configRevision: z.int().positive(), scopeRevision: z.string().min(1).max(128),
  first: sequence, through: sequence, provider: z.enum(PROVIDERS), model: z.string().min(1), accountId: z.string().min(1),
}).refine(source => source.first <= source.through);
const note = z.string().trim().min(1).max(MEMORY_LIMITS.entry);
const decision = { decision: z.enum(['pending', 'rejected', 'approved']), operationId: botOperationId.optional(), acceptedText: note.optional() };
const change = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), text: note, until: z.iso.date().optional(), ...decision }),
  z.object({ op: z.literal('edit'), id: z.string().min(1), before: note, text: note, ...decision }),
  z.object({ op: z.literal('remove'), id: z.string().min(1), before: note, ...decision }),
  z.object({ op: z.literal('erased'), decision: z.literal('erased'), operationId: botOperationId.optional() }),
]);
const usage = z.object({ inputTokens: sequence.optional(), outputTokens: sequence.optional(), notionalUsd: z.number().nonnegative().optional() });
const report = z.object({
  id: z.uuid(), source: evidence, rejected: z.int().nonnegative(), changes: z.array(change).max(REVIEW_CHANGES_MAX),
  diagnostic: z.literal('invalid-reply').optional(),
  usage: usage.optional(),
  retry: z.object({ previous: z.uuid(), operationId: botOperationId }).optional(),
});
const checkpoint = z.object({ conversationId: z.uuid(), cursor: sequence, reports: z.array(report) });

export type ReviewEvidence = z.infer<typeof evidence>;
type Report = z.infer<typeof report>;
type Checkpoint = z.infer<typeof checkpoint>;
type Result = { rejected: number; changes: ReviewChange[]; diagnostic?: 'invalid-reply'; usage?: z.infer<typeof usage> };

/** Each conversation's cursor and reports are replaced together under the Runner's write lock. */
export class ReviewCheckpoints {
  private readonly root: string;
  private readonly write: typeof atomicWriteFileSync;

  constructor(root: string, write = atomicWriteFileSync) {
    this.root = root;
    this.write = write;
  }

  private file(conversationId: string): string { return join(this.root, `${z.uuid().parse(conversationId)}.json`); }

  private read(conversationId: string): Checkpoint {
    const file = this.file(conversationId);
    try {
      if (!lstatSync(this.root).isDirectory() || !lstatSync(file).isFile()) throw new Error('Review data must use regular files');
      return checkedCheckpoint(JSON.parse(readFileSync(file, 'utf8')), conversationId);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { conversationId, cursor: 0, reports: [] };
      throw error;
    }
  }

  private save(next: Checkpoint): void {
    this.write(this.file(next.conversationId), `${JSON.stringify(next)}\n`, 0o600);
  }

  cursor(conversationId: string): number { return this.read(conversationId).cursor; }

  reports(conversationId: string): Report[] { return this.read(conversationId).reports; }

  private pending(conversationId: string, expectedCursor: number, through: number): Checkpoint {
    const saved = this.read(conversationId);
    if (saved.cursor !== expectedCursor) throw new Error('The review checkpoint changed');
    if (sequence.parse(through) <= expectedCursor) throw new Error('The review cursor must move forward');
    return { ...saved, cursor: through };
  }

  advance(conversationId: string, expectedCursor: number, through: number): void {
    this.save(this.pending(conversationId, expectedCursor, through));
  }

  record(source: ReviewEvidence, expectedCursor: number, result: Result): Report {
    const next = this.pending(source.conversationId, expectedCursor, source.through);
    if (source.first <= expectedCursor) throw new Error('The review range overlaps reviewed events');
    return this.writeReport(next, source, result);
  }

  retry(source: ReviewEvidence, result: Result, previous: string, operationId: string): Report {
    const checkpoint = this.read(source.conversationId);
    const original = checkpoint.reports.find(row => row.id === previous);
    if (!original || original.source.first !== source.first || original.source.through !== source.through) throw new Error('The source range changed');
    const completed = checkpoint.reports.find(row => row.retry?.operationId === operationId);
    if (completed) {
      if (completed.retry?.previous !== previous) throw new Error('The operation id already belongs to a different review');
      return completed;
    }
    if (original.changes.some(item => item.op === 'erased')) throw new Error('This review includes a permanently erased memory proposal');
    return this.writeReport(checkpoint, source, result, { previous, operationId });
  }

  private writeReport(state: Checkpoint, source: ReviewEvidence, result: Result, retry?: Report['retry']): Report {
    const cards = [];
    // Keep the existing saved card shape. Plan the whole reply first so the
    // cursor and all its pending proposals go to disk in one write.
    for (let at = 0; at === 0 || at < result.changes.length; at += REVIEW_CHANGES_MAX) {
      cards.push(report.parse({
        id: randomUUID(), source, rejected: at === 0 ? result.rejected : 0,
        ...(at === 0 && result.diagnostic !== undefined && { diagnostic: result.diagnostic }),
        ...(at === 0 && result.usage !== undefined && { usage: result.usage }),
        ...(at === 0 && retry !== undefined && { retry }),
        changes: result.changes.slice(at, at + REVIEW_CHANGES_MAX).map(item => ({ ...item, decision: 'pending' })),
      }));
    }
    this.save({ ...state, reports: [...cards, ...state.reports] });
    return cards[0];
  }

  reject(conversationId: string, reportId: string, changeIndex: number, operationId: string): void {
    botOperationId.parse(operationId);
    const saved = this.read(conversationId);
    const current = saved.reports.find(row => row.id === reportId)?.changes[changeIndex];
    if (!current) throw new Error('Unknown memory proposal');
    if (current.decision === 'rejected' && current.operationId === operationId) return;
    if (current.decision !== 'pending') throw new Error('This memory proposal was already decided');
    if (saved.reports.some(row => row.changes.some(item => item.operationId === operationId))) throw new Error('The operation id already belongs to another proposal');
    current.decision = 'rejected';
    current.operationId = operationId;
    this.save(saved);
  }

  // A committed memory journal row is enough to finish the corresponding
  // UI decision if the Runner lost power before its second atomic write.
  eraseMemoryCopies(botId: string, links: readonly Conversation[], history: readonly MemoryChange[]): void {
    const erasedNotes = new Set(history.flatMap(row => row.op === 'erase' && row.entryId ? [row.entryId] : []));
    const receipts = history.flatMap(row => row.review?.erased ? [row.review] : []);
    for (const link of links) this.reconcile(link.id, receipts, erasedNotes, { botId, threadId: link.threadId });
  }

  reconcile(conversationId: string, receipts: readonly ReviewReceipt[], erasedNotes: ReadonlySet<string> = new Set(),
    owner?: { botId: string; threadId: string }): void {
    const saved = this.read(conversationId);
    if (reconcileCheckpoint(saved, receipts, erasedNotes, owner)) this.save(saved);
  }
}

function checkedCheckpoint(input: unknown, conversationId: string): Checkpoint {
  const saved = checkpoint.parse(input);
  if (saved.conversationId !== conversationId || saved.reports.some(row => row.source.conversationId !== conversationId || row.source.through > saved.cursor)) {
    throw new Error('Review data does not match the conversation');
  }
  return saved;
}

export function scrubArchivedReviewErasure(body: string, link: Conversation, history: readonly MemoryChange[], entryId: string): string {
  const input: unknown = JSON.parse(body);
  const saved = checkedCheckpoint(input, link.id);
  if (!isDeepStrictEqual(saved, input)) throw new Error('The backup has an unrecognized Bot review.');
  const receipts = history.flatMap(row => row.erasedEntryId === entryId && row.review?.erased ? [row.review] : []);
  return reconcileCheckpoint(saved, receipts, new Set([entryId]), link) ? JSON.stringify(saved) + '\n' : body;
}

function reconcileCheckpoint(saved: Checkpoint, receipts: readonly ReviewReceipt[], erasedNotes: ReadonlySet<string>,
  owner?: { botId: string; threadId: string }): boolean {
  if (owner && saved.reports.some(row => row.source.botId !== owner.botId || row.source.threadId !== owner.threadId)) {
    throw new Error('A linked review checkpoint does not match its Bot and Thread');
  }
  let changed = false;
  for (const receipt of receipts) {
    if (receipt.conversationId !== saved.conversationId) continue;
    const row = saved.reports.find(item => item.id === receipt.reportId);
    const current = row?.changes[receipt.index];
    if (!row || !current || row.source.threadId !== receipt.threadId) throw new Error('A review receipt does not match its proposal');
    if (current.op === 'erased') {
      if (current.operationId && current.operationId !== receipt.operationId) {
        throw new Error('A review receipt conflicts with the recorded erasure');
      }
      continue;
    }
    if (receipt.erased) {
      if (current.operationId && current.operationId !== receipt.operationId) {
        throw new Error('A review erasure conflicts with the recorded decision');
      }
      row.changes[receipt.index] = { op: 'erased', decision: 'erased', operationId: receipt.operationId };
      changed = true;
      continue;
    }
    if (current.decision === 'approved' && current.operationId === receipt.operationId && current.acceptedText === receipt.acceptedText) continue;
    if (current.decision !== 'pending') throw new Error('A review receipt conflicts with the recorded decision');
    current.decision = 'approved';
    current.operationId = receipt.operationId;
    if (receipt.acceptedText !== undefined) current.acceptedText = note.parse(receipt.acceptedText);
    changed = true;
  }
  if (erasedNotes.size > 0) {
    for (const row of saved.reports) {
      row.changes = row.changes.map(item => {
        if ((item.op !== 'edit' && item.op !== 'remove') || !erasedNotes.has(item.id)) return item;
        changed = true;
        return { op: 'erased', decision: 'erased', operationId: item.operationId };
      });
    }
  }
  return changed;
}

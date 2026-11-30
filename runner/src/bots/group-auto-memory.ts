import type { GroupBook } from './group-store.ts';
import { reviewBatch } from './memory-review.ts';
import type { PersonalMemory } from './ported/personal-memory.js';
import type { ReviewLine } from './review-events.ts';

type Review = {
  book: GroupBook;
  keeper: { id: string };
  memory: PersonalMemory;
  current: () => boolean;
  now: string;
  redact: (text: string) => string;
  ask: (system: string, prompt: string) => Promise<string>;
};

// DS-Bot's reviewGroup uses the Group keeper to remember the round's
// conversation. Review only the Group scope, and only after owner opt-in.
export async function reviewGroupMemory({ book, keeper, memory, current, now, redact, ask }: Review): Promise<void> {
  const { group, round } = book;
  if (!group.autoMemory || group.archivedAt || round?.status !== 'done' || !current()) return;
  const threadId = book.threads[keeper.id]?.threadId;
  const post = book.events.find(row => row.seq === round.sourceSeq && row.kind === 'post');
  if (!threadId || !post || typeof post.text !== 'string') return;
  const reportId = `group-auto:${round.id}`;
  const revision = memory.revision();
  if (memory.history().some(row => row.review?.reportId === reportId)) return;
  const lines: ReviewLine[] = [{ who: 'user', text: `User: ${post.text}`, seq: post.seq }];
  for (const row of book.events) {
    if (row.roundId === round.id && (row.kind === 'result' || row.kind === 'summary' || row.kind === 'say') && typeof row.text === 'string') {
      lines.push({ who: 'you', text: row.text, seq: row.seq });
    }
  }
  const review = await reviewBatch({
    bot: { name: group.title }, group: true, lines, through: lines.at(-1)!.seq,
    notes: memory.list(now.slice(0, 10)).filter(note => !note.topic), redact, ask,
  });
  if (!current() || memory.revision() !== revision || review.first === undefined) return;
  for (const [index, change] of review.changes.entries()) {
    memory.approveReview(change, {
      reportId, index, operationId: `${reportId}:${index}`, conversationId: group.id,
      threadId, first: review.first, through: review.through,
    }, now, redact);
  }
}

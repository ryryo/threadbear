// Debounce, serialize and fit batches as in DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/src/host/memory-review.js. Apache-2.0, Fei2411 and contributors.
import { createHash } from 'node:crypto';
import type { Clock, TimerHandle } from '../clock.ts';
import { z } from 'zod';
import { REVIEW_CHANGES_MAX, reviewRequest, reviewSystem, writtenIn } from './ported/memory-copy.js';
import { cleanDay, cleanEntry, cleanTopic, looksSecret, MEMORY_LIMITS, parseReview, reviewEntries, REVIEW_MEMORY_MAX, squash } from './ported/memory-entries.js';
import type { MemoryNote } from './ported/personal-memory.js';
import { fitted } from './ported/review-lines.js';
import type { GroupReviewInput } from './ported/group-review-input.ts';
import { collectReviewProposals, shouldRereadReview } from './ported/review-proposals.js';
import type { ReviewLine } from './review-events.ts';

const IDLE_DELAY_MS = 2_000;
const MAX_REPLY_CHARS = 32_000;
const isoDay = z.iso.date();

export class ReviewQueue {
  private readonly timers = new Map<string, TimerHandle>();
  private readonly waiting = new Map<string, symbol>();
  private chain = Promise.resolve();
  private readonly clock: Clock;
  private readonly review: (key: string) => Promise<void>;
  private readonly onError: (key: string) => void;

  constructor(clock: Clock, review: (key: string) => Promise<void>, onError: (key: string) => void) {
    this.clock = clock;
    this.review = review;
    this.onError = onError;
  }

  status(key: string, idle: boolean): void {
    this.timers.get(key)?.cancel();
    this.timers.delete(key);
    if (!idle) {
      this.waiting.delete(key);
      return;
    }
    if (!this.waiting.has(key)) {
      this.timers.set(key, this.clock.setTimeout(() => {
        this.timers.delete(key);
        this.enqueue(key);
      }, IDLE_DELAY_MS));
    }
  }

  private enqueue(key: string): void {
    const ticket = Symbol();
    this.waiting.set(key, ticket);
    this.chain = this.chain.then(async () => {
      if (this.waiting.get(key) !== ticket) return;
      this.waiting.delete(key);
      try {
        await this.review(key);
      } catch {
        this.onError(key);
      }
    });
  }

  settled(): Promise<void> { return this.chain; }

  stop(): void {
    for (const timer of this.timers.values()) timer.cancel();
    this.timers.clear();
    this.waiting.clear();
  }
}

export type ReviewChange = { op: 'add'; text: string; until?: string; topic?: string; matchedEntryId?: string }
  | { op: 'edit'; id: string; before: string; text: string }
  | { op: 'remove'; id: string; before: string };
type Batch = { first?: number; through: number; more: boolean; rejected: number; changes: ReviewChange[]; diagnostic?: 'invalid-reply' };

type ReviewDecision = { decision: 'pending' | 'rejected' | 'approved' | 'erased'; retainedEntryId?: string };

export function reviewFollowup(changes: readonly ReviewDecision[], pass: number, maxRereads: 4 | 5): 'wait' | 'advance' | 'reread' {
  if (pass >= maxRereads || changes.some(change => change.decision === 'erased')) return 'advance';
  const approved = changes.filter(change => change.decision === 'approved');
  const pending = changes.filter(change => change.decision === 'pending').length;
  if (pending && approved.length + pending >= REVIEW_CHANGES_MAX) return 'wait';
  const changed = approved.filter(change => change.retainedEntryId === undefined).length;
  return shouldRereadReview({ kept: approved.length, changed }, pass, maxRereads) ? 'reread' : 'advance';
}

type ReviewOptions = {
  bot: { name: string; role?: string };
  lines: readonly ReviewLine[];
  through: number;
  notes: readonly MemoryNote[];
  redact: (text: string) => string;
  ask: (system: string, prompt: string) => Promise<string>;
  group?: boolean;
  trackExisting?: boolean;
};

export function fitReviewInput(lines: readonly ReviewLine[], bot: ReviewOptions['bot'], redact: ReviewOptions['redact']) {
  const keeper = { name: redact(bot.name), role: bot.role && redact(bot.role) };
  const { count, texts } = fitted(lines.map(line => ({ ...line, text: redact(line.text) })), keeper);
  const latest = lines.slice(0, count);
  const inputHash = createHash('sha256').update(JSON.stringify(latest.map((line, index) => [line.seq, line.who, texts[index]]))).digest('hex');
  return { keeper, texts, latest, inputHash, more: count < lines.length };
}

// The caller reads and saves the cursor. Transport and storage errors throw so
// it can retry the same range. Only bounded diagnostics and accepted text leave here.
export async function reviewBatch({ bot, lines, through, notes, redact, ask, group = false, trackExisting = false }: ReviewOptions): Promise<Batch> {
  const { keeper, texts, latest, more } = fitReviewInput(lines, bot, redact);
  const owner = latest.filter(line => line.who === 'user');
  const batch: Batch = { through: more ? latest[latest.length - 1].seq : through, more, rejected: 0, changes: [] };
  if (owner.length === 0) return batch;
  batch.first = latest[0].seq;
  const reply = await ask(reviewSystem({ group }), reviewRequest({
    who: group ? `The group: ${keeper.name}.` : `The Bot: ${keeper.name}${keeper.role ? `, ${keeper.role}` : ''}.`,
    tag: group ? 'group' : 'own',
    numbered: notes.map(note => ({
      scope: group ? 'group' : 'own', file: { ...(note.topic ? { topic: redact(note.topic) } : {}) }, meta: { pinned: note.pinned }, text: redact(note.text),
    })),
    where: group ? 'the group chat' : 'its own chat with the user',
    earlier: [], fresh: texts, more, language: writtenIn(owner.map(line => redact(line.text).replace(/^User: /, '')), 'the user’s language'),
  }));
  return parseBatchReply(batch, reply, notes, redact, trackExisting);
}

type GroupReviewOptions = Pick<ReviewOptions, 'ask' | 'notes' | 'redact'> & {
  input: GroupReviewInput;
  groupName: string;
  members: readonly string[];
  teamNotes: readonly MemoryNote[];
  language?: 'en' | 'ja';
  sizes?: { home: number; homeLimit: number; team: number; teamLimit: number };
};

function reviewFiles(notes: readonly (MemoryNote & { added?: string })[]) {
  const folders = new Map<string | undefined, { text: string; meta: { added?: string; pinned: boolean }; note: MemoryNote }[]>([[undefined, []]]);
  for (const note of notes) {
    const file = folders.get(note.topic) ?? [];
    file.push({ text: note.text, meta: { added: note.added, pinned: note.pinned }, note });
    folders.set(note.topic, file);
  }
  return [...folders].map(([topic, entries]) => ({ topic, entries }));
}

export async function reviewGroupBatch({ input, groupName, members, notes, teamNotes, language, sizes, redact, ask }: GroupReviewOptions): Promise<Batch | undefined> {
  if (input.through === undefined) return undefined;
  const batch: Batch = { through: input.through, more: input.more, rejected: 0, changes: [] };
  if (!input.ownerTexts.length || !input.fresh.length) return batch;
  batch.first = input.fresh[0].seq;
  const { numbered, left } = reviewEntries(reviewFiles(notes), reviewFiles(teamNotes), REVIEW_MEMORY_MAX, input.ownerTexts.join('\n'), 'group');
  const fallback = language === 'ja' ? 'Japanese (日本語)' : language === 'en' ? 'English' : 'the user’s language';
  const ownerText = input.ownerTexts.join('\n');
  const hanOnlyWithJapanesePreference = language === 'ja' && /\p{Script=Han}/u.test(ownerText) &&
    !/[A-Za-z\p{Script=Hiragana}\p{Script=Katakana}]/u.test(ownerText);
  const reply = await ask(reviewSystem({ group: true }), reviewRequest({
    who: `The group chat: "${redact(groupName)}", with the user and ${members.map(redact).join(', ')}.`,
    tag: 'group',
    numbered: numbered.map(({ scope, file, meta, text }) => ({
      scope, file: { topic: file.topic && redact(file.topic) }, meta, text: redact(text),
    })),
    left,
    sizes,
    where: input.where,
    earlier: input.earlier.map(line => line.text),
    fresh: input.fresh.map(line => line.text),
    more: input.more,
    language: hanOnlyWithJapanesePreference ? fallback : writtenIn(input.ownerTexts, fallback),
  }));
  // The original prompt interleaves Group and Team topics. Resolve writable
  // indices by the depicted scope, never by their position in the Group list.
  return parseBatchReply(batch, reply, notes, redact, true, index => {
    const item = numbered[index];
    return item?.scope === 'group' ? item.note : undefined;
  }, true);
}

function parseBatchReply(batch: Batch, reply: string, notes: ReviewOptions['notes'], redact: ReviewOptions['redact'], trackExisting: boolean,
  noteAt: (index: number) => MemoryNote | undefined = index => notes[index], group = false): Batch {
  // The ported parser accepts common model formatting around the JSON. An
  // invalid coercion in one response is also a model error, not an I/O retry.
  let parsed: ReturnType<typeof parseReview>;
  try { parsed = reply.length <= MAX_REPLY_CHARS ? parseReview(reply) : undefined; }
  catch { parsed = undefined; }
  if (!parsed) return { ...batch, diagnostic: 'invalid-reply' };
  const proposals = collectReviewProposals<ReviewChange>(parsed, change => {
    const note = typeof change.entry === 'number' ? noteAt(change.entry - 1) : undefined;
    const text = cleanEntry(change.text);
    const invalidText = !text || text.length > MEMORY_LIMITS.entry || looksSecret(change.text ?? '') || redact(change.text ?? '') !== change.text;
    const until = cleanDay(change.until);
    // The authenticated conversation determines the scope. The model cannot
    // name other audiences or create a path. The writer rechecks notes and pins.
    if (!group && (change.team === true || change.for !== undefined || change.group !== undefined || change.topic !== undefined)) {
      return undefined;
    }
    if (change.op === 'add' && !invalidText && (change.until === undefined || (change.until === until && isoDay.safeParse(until).success))) {
      const topic = group && change.topic !== undefined ? cleanTopic(String(change.topic)) : undefined;
      if (group && change.topic !== undefined && String(change.topic).trim() &&
          (!topic || looksSecret(String(change.topic)) || redact(String(change.topic)) !== String(change.topic))) return undefined;
      // The source Group always owns the addition, even with a Team or
      // other Group routing hint. A valid topic only selects a file in it.
      const matches = trackExisting ? notes.filter(note => squash(note.text) === squash(text)) : [];
      return { op: 'add', text, ...(until === undefined ? {} : { until }), ...(topic !== undefined && { topic }),
        ...(matches.length === 1 && { matchedEntryId: matches[0].id }) };
    }
    if (change.op !== 'add' && note && !note.pinned && !looksSecret(note.text) && redact(note.text) === note.text && (change.op === 'remove' || !invalidText)) {
      return change.op === 'remove'
        ? { op: 'remove', id: note.id, before: note.text }
        : { op: 'edit', id: note.id, before: note.text, text };
    }
    return undefined;
  });
  return { ...batch, ...proposals };
}

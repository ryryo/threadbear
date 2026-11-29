import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { atomicWriteFileSync } from '../fsutil.ts';
import { PROVIDERS } from '../protocol.ts';
import { scrubGroupReviewTemps } from './group-review-temp.ts';
import { isOwnerGroupPost, readGroupBook, type GroupEvent } from './group-store.ts';
import { reviewFollowup, type ReviewChange } from './memory-review.ts';
import type { GroupReviewInput } from './ported/group-review-input.ts';
import { REVIEW_CHANGES_MAX } from './ported/memory-copy.js';
import { cleanTopic, MEMORY_LIMITS, squash } from './ported/memory-entries.js';
import type { MemoryChange, MemoryNote, ReviewReceipt } from './ported/personal-memory.js';
import { shouldRereadReview } from './ported/review-proposals.js';
import { botOperationId, type Conversation } from './repository.ts';

const sequence = z.int().nonnegative();
const evidence = z.object({
  purpose: z.literal('bot-memory-review'), botId: z.uuid(), conversationId: z.uuid(), threadId: z.uuid(),
  configRevision: z.int().positive(), scopeRevision: z.string().min(1).max(128),
  first: sequence, through: sequence, provider: z.enum(PROVIDERS), model: z.string().min(1), accountId: z.string().min(1),
  inputHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).refine(source => source.first <= source.through);
const note = z.string().trim().min(1).max(MEMORY_LIMITS.entry);
const entryId = z.string().min(1);
const decision = { decision: z.enum(['pending', 'rejected', 'approved']), operationId: botOperationId.optional(), acceptedText: note.optional() };
const change = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), text: note, until: z.iso.date().optional(),
    matchedEntryId: entryId.optional(), retainedEntryId: entryId.optional(), ...decision }),
  z.object({ op: z.literal('edit'), id: z.string().min(1), before: note, text: note, ...decision }),
  z.object({ op: z.literal('remove'), id: z.string().min(1), before: note, ...decision }),
  z.object({ op: z.literal('erased'), decision: z.literal('erased'), operationId: botOperationId.optional() }),
]);
const usage = z.object({ inputTokens: sequence.optional(), outputTokens: sequence.optional(), notionalUsd: z.number().nonnegative().optional() });
const automaticBatch = z.object({
  batchId: botOperationId, parentBatchId: botOperationId.optional(), pass: sequence, maxRereads: z.literal([4, 5]),
}).refine(batch => batch.pass <= batch.maxRereads && (batch.pass === 0) === (batch.parentBatchId === undefined));
const report = z.object({
  id: z.uuid(), source: evidence, rejected: z.int().nonnegative(), changes: z.array(change).max(REVIEW_CHANGES_MAX),
  diagnostic: z.literal('invalid-reply').optional(),
  usage: usage.optional(),
  retry: z.object({ previous: z.uuid(), operationId: botOperationId }).optional(),
  automatic: automaticBatch.optional(),
}).refine(row => !row.automatic || (!row.retry && row.source.inputHash !== undefined), 'An automatic batch needs an input hash and cannot be a manual Retry')
  .refine(row => row.changes.every(item => item.op !== 'add' || item.retainedEntryId === undefined ||
    (item.decision === 'approved' && item.operationId !== undefined &&
      (item.matchedEntryId === undefined || item.matchedEntryId === item.retainedEntryId))), 'A retained note needs an unchanged approval');
const checkpoint = z.object({ conversationId: z.uuid(), cursor: sequence, reports: z.array(report) });

export type ReviewEvidence = z.infer<typeof evidence>;
export type ReviewReport = z.infer<typeof report>;
type Checkpoint = z.infer<typeof checkpoint>;
type Automatic = z.infer<typeof automaticBatch>;
type AutomaticReview = Automatic & { source: ReviewEvidence; reports: ReviewReport[] };
type Proposal = (Extract<ReviewChange, { op: 'add' }> & { matchedEntryId?: string }) | Exclude<ReviewChange, { op: 'add' }>;
type Result = { rejected: number; changes: Proposal[]; diagnostic?: 'invalid-reply'; usage?: z.infer<typeof usage> };

// Group sequences belong to the Group ledger, never to a member's Thread.
const groupSequence = z.int().positive();
const groupDigest = z.string().regex(/^[a-f0-9]{64}$/);
const groupRange = z.strictObject({
  since: sequence, first: groupSequence, through: groupSequence, settledThrough: groupSequence, more: z.boolean(),
  post: z.strictObject({ id: z.uuid(), seq: groupSequence }).nullable(), inputHash: groupDigest,
});
function validGroupRange(source: z.infer<typeof groupRange>): boolean {
  return source.since < source.first && source.first <= source.through && source.through <= source.settledThrough &&
    (!source.more || source.through < source.settledThrough) &&
    (!source.post || (source.first <= source.post.seq && source.post.seq <= source.through));
}

// The start is not a consumed cursor. A different page needs a fresh proof
// that it was selected from this same unread start.
// Keep hashes and ledger references here, not the prompt, notes, or an answer.
const groupFirstWindow = groupRange.extend({ ownerTextHash: groupDigest })
  .refine(window => validGroupRange(window) && window.since === window.first - 1, 'Invalid Group first window boundary');
const groupEvidence = z.strictObject({
  purpose: z.literal('group-memory-review'), groupId: z.uuid(), groupName: z.string().min(1).max(512),
  scope: z.strictObject({ kind: z.literal('group'), id: z.uuid() }),
  groupRevision: z.int().positive(), keeperId: z.uuid(), configRevision: z.int().positive(), scopeRevision: z.string().min(1).max(128),
  provider: z.enum(PROVIDERS), model: z.string().min(1), accountId: z.string().min(1), language: z.enum(['en', 'ja', 'zh', 'auto']),
  ...groupRange.shape,
}).refine(validGroupRange, 'Invalid Group review boundary');
const groupTopic = z.string().refine(value => cleanTopic(value) === value);
const groupProposal = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('add'), text: note, until: z.iso.date().optional(), topic: groupTopic.optional(), matchedEntryId: entryId.optional() }),
  z.strictObject({ op: z.literal('edit'), id: entryId, before: note, text: note }),
  z.strictObject({ op: z.literal('remove'), id: entryId, before: note }),
]);
const groupResult = z.strictObject({
  rejected: sequence, changes: z.array(groupProposal), diagnostic: z.literal('invalid-reply').optional(),
  usage: usage.strict().optional(),
});
const groupApplication = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('applying'), observedThrough: groupSequence, next: sequence, revision: z.string().min(1),
    kept: sequence, changed: sequence }),
  z.strictObject({ state: z.literal('settled'), kept: sequence, changed: sequence, rereadStopped: z.literal(true).optional() }),
]);
const [addChange, ...otherChanges] = change.options;
const groupBatch = z.strictObject({
  batchId: botOperationId, parentBatchId: botOperationId.optional(), pass: sequence, maxRereads: z.literal([4, 5]),
  source: groupEvidence, rejected: sequence, diagnostic: z.literal('invalid-reply').optional(), usage: usage.strict().optional(),
  reports: z.array(z.strictObject({ id: z.uuid(), changes: z.array(z.discriminatedUnion('op', [
    addChange.extend({ topic: groupTopic.optional() }), ...otherChanges,
  ])).max(REVIEW_CHANGES_MAX) })),
  application: groupApplication.optional(),
});
const groupCheckpoint = z.strictObject({ groupId: z.uuid(), cursor: sequence, batches: z.array(groupBatch), firstWindow: groupFirstWindow.optional() });

export type GroupReviewEvidence = z.infer<typeof groupEvidence>;
export type GroupReviewBatch = z.infer<typeof groupBatch>;
export type GroupReviewCheckpoint = z.infer<typeof groupCheckpoint>;
export type GroupReviewFirstWindow = z.infer<typeof groupFirstWindow>;
type GroupReviewKey = Pick<GroupReviewBatch, 'batchId' | 'parentBatchId'> & { expectedHeadBatchId?: string; applyThrough?: number };
type GroupApplicationPorts = {
  authorize: (source: GroupReviewEvidence, observedThrough: number) => 'current' | 'stale' | 'waiting';
  revision: () => string | undefined;
  hasReceipt: (operationId: string) => boolean;
  apply: (change: ReviewChange, operationId: string, replayOnly: boolean) => { outcome: 'changed' | 'kept' | 'rejected'; revision: string };
  protect: () => true;
};
export type GroupReviewWriteBoundary = {
  // Rebuild evidence from the authorized, settled Group input, not from the
  // candidate. A null post proves the page contains no fresh human input.
  // Notes must be from that exact Group scope revision, with no Team notes.
  verify: (source: Readonly<GroupReviewEvidence>, previous?: Readonly<GroupReviewEvidence>) => {
    evidence: GroupReviewEvidence;
    notes: readonly Pick<MemoryNote, 'id' | 'text' | 'pinned' | 'topic'>[];
    firstWindow?: GroupReviewFirstWindow;
    // A trusted reader has reselected and verified every eligible owner post
    // from the same unread start with current permission to replace it.
    replacesFirstWindow?: GroupReviewFirstWindow;
    // Compare the old range to its saved digest. An extension needs a verified
    // prefix. A fresh page may bypass pending follow-up only if the old input
    // is known to have changed or been removed, not if a check was skipped.
    priorInput?: 'verified' | 'unavailable';
  } | undefined;
  // Under the Runner write lock; synchronously protect the new store format.
  // The caller owns the format number and must throw if the upgrade is refused.
  protect: () => true;
};

export function groupReviewCheckpointName(groupId: string): string {
  return `group-${z.uuid().parse(groupId)}.json`;
}

export function groupReviewIdFromPath(path: string): string | undefined {
  return /^bots\/reviews\/group-([^/]+)\.json$/.exec(path)?.[1];
}

// An archive has the ledger, not the authorized live view of a linked
// Thread. Reject impossible endpoints here; the producer checks the digest
// once it has resolved the currently visible transcript lines.
function archivedReviewLine(row: GroupEvent | undefined): boolean {
  if (isOwnerGroupPost(row)) return true;
  if (!row || !((row.kind === 'result' && (row.outcome === 'done' || row.outcome === 'step')) ||
      (row.kind === 'summary' && row.outcome === 'done') || (row.kind === 'task-result' && row.outcome === 'completed'))) return false;
  const kept = row.result as { text?: unknown; source?: { threadId?: unknown; seq?: unknown } } | undefined;
  return typeof kept?.text === 'string' && typeof row.memberId === 'string' && typeof row.threadId === 'string' &&
    kept.source?.threadId === row.threadId && groupSequence.safeParse(kept.source?.seq).success;
}

export function inspectArchivedGroupReview(groupId: string, raw: string, ledger: string | undefined): GroupReviewCheckpoint {
  if (ledger === undefined) throw new Error('A Group review is missing its saved ledger.');
  const saved = inspectGroupReviewCheckpoint(groupId, JSON.parse(raw));
  if (saved.batches.some(batch => batch.application?.state === 'applying')) {
    throw new Error('Finish the automatic Group review before copying its workspace.');
  }
  const { events } = readGroupBook(groupId, ledger);
  const bySequence = new Map(events.map(event => [event.seq, event]));
  const ranges: z.infer<typeof groupRange>[] = saved.batches.map(batch => batch.source);
  if (saved.firstWindow) ranges.push(saved.firstWindow);
  for (const source of ranges) {
    const post = source.post && bySequence.get(source.post.seq);
    if (!bySequence.has(source.first) || !bySequence.has(source.through) || !bySequence.has(source.settledThrough) ||
        (source.post && (!post || post.id !== source.post.id || !isOwnerGroupPost(post)))) {
      throw new Error('A Group review does not match its saved ledger.');
    }
  }
  const window = saved.firstWindow;
  if (window) {
    const first = bySequence.get(window.first);
    const last = bySequence.get(window.through);
    if (!archivedReviewLine(first) || !archivedReviewLine(last) ||
        (window.post && !isOwnerGroupPost(bySequence.get(window.post.seq))) ||
        (!window.post && isOwnerGroupPost(first)) ||
        (isOwnerGroupPost(last) && window.post?.seq !== window.through)) {
      throw new Error('A Group review first window does not match its saved ledger input.');
    }
  }
  return saved;
}

/** Hash the already redacted and fitted input, without storing its lines. */
export function groupReviewInputHash({ earlier, fresh }: Pick<GroupReviewInput, 'earlier' | 'fresh'>): string {
  const project = (lines: GroupReviewInput['fresh']) =>
    lines.map(({ id, seq, who, text, language }) => [id, seq, who, text, ...(language === undefined ? [] : [language])]);
  return createHash('sha256').update(JSON.stringify([project(earlier), project(fresh)])).digest('hex');
}

function sameGroupBinding(parent: GroupReviewEvidence, child: GroupReviewEvidence): boolean {
  return child.keeperId === parent.keeperId && child.configRevision === parent.configRevision && child.groupRevision === parent.groupRevision &&
    child.provider === parent.provider && child.model === parent.model && child.accountId === parent.accountId;
}

function sameGroupReread(parent: GroupReviewEvidence, child: GroupReviewEvidence): boolean {
  return parent.post !== null && child.post !== null && child.since === parent.since && child.first === parent.first &&
    child.through >= parent.through && child.settledThrough >= parent.settledThrough && sameGroupBinding(parent, child) &&
    child.language === parent.language && child.groupName === parent.groupName &&
    (child.through === parent.through ? child.inputHash === parent.inputHash && isDeepStrictEqual(child.post, parent.post)
      : isDeepStrictEqual(child.post, parent.post) || child.post.seq > parent.through);
}

function groupRangeErased(batches: GroupReviewBatch[], source: GroupReviewEvidence): boolean {
  return batches.some(row => row.source.first <= source.through && source.first <= row.source.through &&
    row.reports.some(card => card.changes.some(item => item.decision === 'erased')));
}

function couldHaveQualified(parent: GroupReviewBatch): boolean {
  if (parent.application?.state === 'settled') return shouldRereadReview(parent.application, parent.pass, parent.maxRereads);
  const changes = parent.reports.flatMap(row => row.changes);
  if (changes.some(item => item.decision === 'pending' || (item.op === 'erased' && item.operationId === undefined))) return false;
  // An erasure after the child committed hides the original decision. Count a
  // decided tombstone as a possible approval, without restoring any of its text.
  const kept = changes.filter(item => item.decision === 'approved' || item.decision === 'erased');
  const changed = kept.filter(item => item.op !== 'add' || item.retainedEntryId === undefined).length;
  return shouldRereadReview({ kept: kept.length, changed }, parent.pass, parent.maxRereads);
}

export function groupBatchFollowup(batch: GroupReviewBatch): 'wait' | 'reread' | 'advance' {
  if (!batch.application) return reviewFollowup(batch.reports.flatMap(row => row.changes), batch.pass, batch.maxRereads);
  if (batch.application.state === 'applying') return 'wait';
  return !batch.application.rereadStopped && couldHaveQualified(batch) ? 'reread' : 'advance';
}

function groupReplayMatches(batch: GroupReviewBatch, incoming: z.infer<typeof groupResult>): boolean {
  const changes = batch.reports.flatMap(row => row.changes).map(item => {
    switch (item.op) {
      case 'add': return { op: item.op, text: item.text, until: item.until, topic: item.topic, matchedEntryId: item.matchedEntryId };
      case 'edit': return { op: item.op, id: item.id, before: item.before, text: item.text };
      case 'remove': return { op: item.op, id: item.id, before: item.before };
      case 'erased': throw new Error('The original Group review proposal was permanently erased');
    }
  });
  const original = groupResult.parse({ rejected: batch.rejected, changes, diagnostic: batch.diagnostic, usage: batch.usage });
  return JSON.stringify(original) === JSON.stringify(incoming);
}

/** Strict structural validation for the Group file key. Transfer/erasure must also
 * bind these references to the matching ledger and memory scope they own. */
export function inspectGroupReviewCheckpoint(groupId: string, raw: unknown): GroupReviewCheckpoint {
  const saved = groupCheckpoint.parse(raw);
  if (!isDeepStrictEqual(saved, raw)) throw new Error('The checkpoint has an unrecognized Group review field');
  if (saved.groupId !== groupId) throw new Error('Review data does not match the Group');
  if (saved.firstWindow && (saved.cursor !== 0 || saved.batches.length)) throw new Error('Invalid Group first window state');
  const batches = new Set<string>();
  const reports = new Set<string>();
  const operations = new Set<string>();
  let parent: GroupReviewBatch | undefined;
  for (const batch of saved.batches.toReversed()) {
    const { source } = batch;
    const application = batch.application;
    if (application && (application.changed > application.kept || (application.state === 'applying' &&
        (application.observedThrough < source.settledThrough || application.kept > application.next ||
          application.next > batch.reports.reduce((total, row) => total + row.changes.length, 0) ||
          batch !== saved.batches[0])))) throw new Error('Invalid Group review application');
    if (source.groupId !== groupId || source.scope.id !== groupId) throw new Error('Review data does not match the Group scope');
    if (batches.has(batch.batchId)) throw new Error('Duplicate Group review batch id');
    batches.add(batch.batchId);
    if (parent && source.settledThrough < parent.source.settledThrough) throw new Error('The settled Group boundary moved backwards');
    if (batch.parentBatchId === undefined) {
      if (batch.pass !== 0 || batch.maxRereads !== (parent ? 4 : 5) || source.since !== (parent?.source.through ?? source.first - 1)) {
        throw new Error('Invalid initial or next Group review page');
      }
    } else if (!parent || parent.batchId !== batch.parentBatchId || batch.pass !== parent.pass + 1 ||
        batch.maxRereads !== parent.maxRereads || batch.pass > batch.maxRereads || !sameGroupReread(parent.source, source) ||
        !couldHaveQualified(parent)) {
      throw new Error('Invalid automatic Group review parent');
    }
    if (source.post === null) {
      if (batch.reports.length || batch.rejected || batch.diagnostic || batch.usage) throw new Error('A Group candidate needs a verified owner post');
    } else if (application?.state === 'settled' ? batch.reports.length > 0 :
      !batch.reports.length || (batch.diagnostic && batch.reports.some(row => row.changes.length))) {
      throw new Error('Invalid Group review reports');
    }
    for (const [index, row] of batch.reports.entries()) {
      if (reports.has(row.id)) throw new Error('Duplicate Group review card id');
      reports.add(row.id);
      if ((index < batch.reports.length - 1 && row.changes.length !== REVIEW_CHANGES_MAX) ||
          (index > 0 && row.changes.length === 0)) throw new Error('Invalid Group review card grouping');
      for (const item of row.changes) {
        if ((item.decision === 'pending' && item.operationId !== undefined) ||
            ((item.decision === 'approved' || item.decision === 'rejected') && item.operationId === undefined) ||
            (item.op !== 'erased' && item.acceptedText !== undefined && (item.decision !== 'approved' || item.op === 'remove')) ||
            (item.op === 'add' && item.retainedEntryId !== undefined && (item.decision !== 'approved' ||
              (item.matchedEntryId !== undefined && item.matchedEntryId !== item.retainedEntryId)))) {
          throw new Error('Invalid Group review decision');
        }
        if (item.operationId !== undefined) {
          if (operations.has(item.operationId)) throw new Error('Duplicate Group review operation id');
          operations.add(item.operationId);
        }
      }
    }
    parent = batch;
  }
  if (saved.cursor !== (parent?.source.through ?? 0)) throw new Error('Invalid Group review cursor');
  return saved;
}

export function reviewRangeErased(reports: readonly ReviewReport[], source: ReviewEvidence): boolean {
  return reports.some(row => row.source.conversationId === source.conversationId && row.source.first <= source.through &&
    source.first <= row.source.through && row.changes.some(change => change.op === 'erased'));
}

function latestAutomatic(reports: ReviewReport[]): AutomaticReview | undefined {
  const latest = reports.find(row => row.automatic);
  if (!latest?.automatic) return undefined;
  const { batchId } = latest.automatic;
  return { ...latest.automatic, source: latest.source, reports: reports.filter(row => row.automatic?.batchId === batchId) };
}

function sameOrExtendedRange(parent: ReviewEvidence, child: ReviewEvidence): boolean {
  return child.first === parent.first && child.through >= parent.through &&
    (child.through > parent.through || child.inputHash === parent.inputHash);
}

function hasPending(reports: ReviewReport[]): boolean {
  return reports.some(row => row.changes.some(item => item.decision === 'pending'));
}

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

  groupCheckpoint(groupId: string): GroupReviewCheckpoint {
    const file = join(this.root, groupReviewCheckpointName(groupId));
    try {
      if (!lstatSync(this.root).isDirectory() || !lstatSync(file).isFile()) throw new Error('Review data must use regular files');
      return inspectGroupReviewCheckpoint(groupId, JSON.parse(readFileSync(file, 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { groupId, cursor: 0, batches: [] };
      throw error;
    }
  }

  /** Reserve the exact first page before asking the keeper. The caller holds
   * the Runner's write lock and verifies against its settled Group snapshot. */
  openGroupFirstWindow(groupId: string, window: GroupReviewFirstWindow, boundary: {
    verify: () => GroupReviewFirstWindow | undefined;
    protect: GroupReviewWriteBoundary['protect'];
  }): void {
    const saved = this.groupCheckpoint(groupId);
    if (saved.cursor || saved.batches.length) throw new Error('The Group has already reviewed its first window');
    const firstWindow = groupFirstWindow.parse(window);
    if (saved.firstWindow && !isDeepStrictEqual(saved.firstWindow, firstWindow)) throw new Error('The Group first window changed');
    const verify = () => {
      if (!isDeepStrictEqual(firstWindow, boundary.verify())) throw new Error('The Group first window could not be verified');
      if (!isDeepStrictEqual(saved, this.groupCheckpoint(groupId))) throw new Error('The Group review checkpoint changed');
    };
    verify();
    if (saved.firstWindow) return;
    if (boundary.protect() !== true) throw new Error('Group review requires format protection');
    verify();
    this.write(join(this.root, groupReviewCheckpointName(groupId)), `${JSON.stringify({ ...saved, firstWindow })}\n`, 0o600);
  }

  eraseGroupMemoryCopies(groupId: string, history: readonly MemoryChange[], protect: () => void): void {
    let protectedWrite = false;
    const protectOnce = () => {
      if (protectedWrite) return;
      protect();
      protectedWrite = true;
    };
    scrubGroupReviewTemps(this.root, groupId, protectOnce);
    const saved = this.groupCheckpoint(groupId);
    const erased = new Set(history.flatMap(row => row.op === 'erase' && row.entryId ? [row.entryId] : []));
    if (!reconcileGroupErasure(saved, history, erased, true)) return;
    protectOnce();
    const durable = inspectGroupReviewCheckpoint(groupId, JSON.parse(JSON.stringify(saved)));
    this.write(join(this.root, groupReviewCheckpointName(groupId)), JSON.stringify(durable) + '\n', 0o600);
  }

  /** Record one fitted page (or bounded re-read) and all of its cards together.
   * Like the Bot methods, the caller holds the Runner's write lock. The expected
   * head can be omitted only on the first page; re-reads can keep the same cursor. */
  recordGroup(groupId: string, expectedCursor: number, evidence: GroupReviewEvidence, result: Result,
    key: GroupReviewKey, boundary: GroupReviewWriteBoundary): GroupReviewBatch {
    if (typeof boundary?.protect !== 'function') throw new Error('Group review requires format protection');
    const source = groupEvidence.parse(evidence);
    if (source.groupId !== groupId || source.scope.id !== groupId) throw new Error('Review data does not match the Group scope');
    const { batchId, parentBatchId, expectedHeadBatchId, applyThrough } = key;
    botOperationId.parse(batchId);
    if (parentBatchId !== undefined) botOperationId.parse(parentBatchId);
    const saved = this.groupCheckpoint(groupId);
    // A durable receipt survives later pages. It can never be reused for
    // a different operation or source, and this branch never writes again.
    const completed = saved.batches.find(row => row.batchId === batchId);
    if (completed) {
      if (completed.parentBatchId !== parentBatchId || !isDeepStrictEqual(completed.source, source) ||
          !groupReplayMatches(completed, groupResult.parse(result))) {
        throw new Error('The batch id already belongs to a different Group review');
      }
      return completed;
    }
    const head = saved.batches[0];
    if (saved.cursor !== expectedCursor || head?.batchId !== expectedHeadBatchId) throw new Error('The Group review checkpoint changed');
    const opened = saved.firstWindow;
    let replaced = false;
    if (opened) {
      const { ownerTextHash, ...range } = opened;
      replaced = !isDeepStrictEqual(groupRange.strip().parse(source), range);
      if (replaced && (source.since < opened.since || source.settledThrough < opened.settledThrough || !source.post)) {
        throw new Error('The Group review does not match its first window');
      }
    }
    let parent: GroupReviewBatch | undefined;
    let needsFollowup = false;
    if (parentBatchId === undefined) {
      if (source.first <= saved.cursor) throw new Error('The Group review cursor must move forward');
      needsFollowup = !!head && sameGroupBinding(head.source, source) && !groupRangeErased(saved.batches, head.source) &&
        groupBatchFollowup(head) !== 'advance';
    } else {
      parent = head;
      if (!parent || parent.batchId !== parentBatchId) throw new Error('This is no longer the latest Group review');
      if (!sameGroupReread(parent.source, source)) throw new Error('The Group review source range changed');
      if (groupRangeErased(saved.batches, source)) {
        throw new Error('This Group review includes a permanently erased memory proposal');
      }
      if (groupBatchFollowup(parent) === 'wait') throw new Error('The parent Group review still has pending proposals');
      if (groupBatchFollowup(parent) !== 'reread') {
        throw new Error('The parent Group review is not eligible for a reread');
      }
    }
    const { changes, ...summary } = groupResult.parse(result);
    if (source.post === null && changes.length) throw new Error('A Group candidate needs a verified owner post');
    const count = source.post === null ? 0 : Math.max(1, Math.ceil(changes.length / REVIEW_CHANGES_MAX));
    const batch: GroupReviewBatch = {
      batchId, ...(parentBatchId !== undefined && { parentBatchId }),
      pass: parent ? parent.pass + 1 : 0, maxRereads: parent?.maxRereads ?? (saved.batches.length ? 4 : 5),
      source, ...summary,
      ...(applyThrough !== undefined && { application: {
        state: 'applying' as const, observedThrough: applyThrough, next: 0, revision: source.scopeRevision, kept: 0, changed: 0,
      } }),
      reports: Array.from({ length: count }, (_, index) => ({
        id: randomUUID(), changes: changes.slice(index * REVIEW_CHANGES_MAX, (index + 1) * REVIEW_CHANGES_MAX)
          .map(item => ({ ...item, decision: 'pending' })),
      })),
    };
    const next = { groupId, cursor: source.through, batches: [batch, ...saved.batches] };
    const body = `${JSON.stringify(next)}\n`;
    const durable = inspectGroupReviewCheckpoint(groupId, JSON.parse(body));
    const verify = () => {
      const proof = boundary.verify?.(structuredClone(source), head && structuredClone(head.source));
      if (!proof || !isDeepStrictEqual(source, proof.evidence)) throw new Error('The Group review source could not be verified');
      if (opened && !isDeepStrictEqual(opened, replaced ? proof.replacesFirstWindow : proof.firstWindow)) {
        throw new Error('The Group first window could not be verified');
      }
      if (parent && (proof.priorInput === 'unavailable' ||
          (source.through > parent.source.through && proof.priorInput !== 'verified'))) {
        throw new Error('The previous Group review source could not be verified');
      }
      if (needsFollowup && proof.priorInput !== 'unavailable') throw new Error('The latest Group review still needs follow-up');
      for (const item of changes) {
        const id = item.op === 'add' ? item.matchedEntryId : item.id;
        if (id === undefined) continue;
        const matches = proof.notes.filter(note => note.id === id);
        if (matches.length !== 1 || (item.op === 'add' ? squash(matches[0].text) !== squash(item.text)
          : matches[0].pinned || matches[0].text !== item.before)) throw new Error('The proposal does not match a verified Group note');
      }
      if (!isDeepStrictEqual(saved, this.groupCheckpoint(groupId))) throw new Error('The Group review checkpoint changed');
    };
    verify();
    if (boundary.protect() !== true) throw new Error('Group review requires format protection');
    verify();
    this.write(join(this.root, groupReviewCheckpointName(groupId)), body, 0o600);
    return durable.batches[0];
  }

  /** The planned changes and cursor are saved first. An interrupted attempt
   * uses the journal receipt for the exact next operation. When finished, the
   * checkpoint keeps counts and source evidence, never a second note body. */
  applyGroupBatch(groupId: string, batchId: string, ports: GroupApplicationPorts):
    { state: 'waiting' } | { state: 'settled'; kept: number; changed: number } {
    const saved = this.groupCheckpoint(groupId);
    const batch = saved.batches[0];
    if (!batch?.application || batch.batchId !== batchId) throw new Error('The latest Group has no matching automatic review');
    const file = join(this.root, groupReviewCheckpointName(groupId));
    const save = () => {
      const body = `${JSON.stringify(saved)}\n`;
      inspectGroupReviewCheckpoint(groupId, JSON.parse(body));
      this.write(file, body, 0o600);
    };
    const state = batch.application;
    if (state.state === 'settled') return { state: 'settled', kept: state.kept, changed: state.changed };
    const items = batch.reports.flatMap(row => row.changes);
    const authorized = ports.authorize(batch.source, state.observedThrough);
    if (authorized === 'waiting') return { state: 'waiting' };
    if (ports.protect() !== true) throw new Error('Group review requires format protection');
    let stale = authorized === 'stale';
    while (state.next < items.length) {
      const candidate = items[state.next];
      const operationId = `group-review-${batchId}-${state.next}`;
      const authorization = ports.authorize(batch.source, state.observedThrough);
      const revision = ports.revision();
      if (authorization === 'waiting' || revision === undefined) return { state: 'waiting' };
      stale ||= authorization === 'stale';
      const replayOnly = stale || revision !== state.revision;
      // A later post may make this plan stale while the journal already
      // contains the exact next change. Account for it without a fresh write.
      if (replayOnly && !ports.hasReceipt(operationId)) {
        stale = true;
        break;
      }
      if (candidate.op !== 'erased') {
        const result = ports.apply(candidate, operationId, replayOnly);
        if (replayOnly && result.revision !== revision) stale = true;
        state.revision = result.revision;
        if (result.outcome !== 'rejected') state.kept++;
        if (result.outcome === 'changed') state.changed++;
      }
      state.next++;
      save();
    }
    batch.reports = [];
    batch.application = { state: 'settled', kept: state.kept, changed: state.changed, ...(stale && { rereadStopped: true }) };
    save();
    return { state: 'settled', kept: state.kept, changed: state.changed };
  }

  stopGroupReread(groupId: string, batchId: string, protect: () => true): void {
    const saved = this.groupCheckpoint(groupId);
    const head = saved.batches[0];
    if (head?.batchId !== batchId || head.application?.state !== 'settled') throw new Error('The latest Group review changed');
    if (head.application.rereadStopped) return;
    if (protect() !== true) throw new Error('Group review requires format protection');
    head.application.rereadStopped = true;
    this.write(join(this.root, groupReviewCheckpointName(groupId)), `${JSON.stringify(saved)}\n`, 0o600);
  }

  cursor(conversationId: string): number { return this.read(conversationId).cursor; }

  reports(conversationId: string): ReviewReport[] { return this.read(conversationId).reports; }

  latestAutomatic(conversationId: string): AutomaticReview | undefined {
    return latestAutomatic(this.read(conversationId).reports);
  }

  private pending(conversationId: string, expectedCursor: number, through: number): Checkpoint {
    const saved = this.read(conversationId);
    if (saved.cursor !== expectedCursor) throw new Error('The review checkpoint changed');
    if (sequence.parse(through) <= expectedCursor) throw new Error('The review cursor must move forward');
    return { ...saved, cursor: through };
  }

  advance(conversationId: string, expectedCursor: number, through: number): void {
    this.save(this.pending(conversationId, expectedCursor, through));
  }

  // The caller protects the new format before writing any of its fields.
  record(source: ReviewEvidence, expectedCursor: number, result: Result, automatic?: Automatic): ReviewReport {
    const next = this.pending(source.conversationId, expectedCursor, source.through);
    if (source.first <= expectedCursor) throw new Error('The review range overlaps reviewed events');
    if (automatic && automatic.pass !== 0) throw new Error('An initial automatic review must start at pass zero');
    return this.writeReport(next, source, result, { automatic });
  }

  recordReread(source: ReviewEvidence, expectedCursor: number, result: Result, parentBatchId: string): ReviewReport {
    const saved = this.read(source.conversationId);
    // A durable child is the receipt even if the cursor has since moved again.
    const completed = saved.reports.find(row => row.automatic?.parentBatchId === parentBatchId);
    if (completed) return completed;
    const latest = latestAutomatic(saved.reports);
    if (!saved.reports.some(row => row.automatic?.batchId === parentBatchId)) throw new Error('Unknown automatic review parent');
    if (!latest || latest.batchId !== parentBatchId) throw new Error('This is no longer the latest automatic review');
    if (saved.cursor !== expectedCursor || saved.cursor !== latest.source.through) throw new Error('The review checkpoint changed');
    if (!sameOrExtendedRange(latest.source, source)) throw new Error('The automatic review source range changed');
    if (reviewRangeErased(saved.reports, source)) throw new Error('This review includes a permanently erased memory proposal');
    if (hasPending(latest.reports)) throw new Error('The parent review still has pending proposals');
    if (latest.pass >= latest.maxRereads) throw new Error('The automatic review reached its reread limit');
    return this.writeReport({ ...saved, cursor: source.through }, source, result, {
      automatic: { batchId: randomUUID(), parentBatchId, pass: latest.pass + 1, maxRereads: latest.maxRereads },
    });
  }

  retry(source: ReviewEvidence, result: Result, previous: string, operationId: string): ReviewReport {
    const checkpoint = this.read(source.conversationId);
    const original = checkpoint.reports.find(row => row.id === previous);
    if (!original || original.source.first !== source.first || original.source.through !== source.through) throw new Error('The source range changed');
    const completed = checkpoint.reports.find(row => row.retry?.operationId === operationId);
    if (completed) {
      if (completed.retry?.previous !== previous) throw new Error('The operation id already belongs to a different review');
      return completed;
    }
    if (reviewRangeErased(checkpoint.reports, original.source)) throw new Error('This review includes a permanently erased memory proposal');
    return this.writeReport(checkpoint, source, result, { retry: { previous, operationId } });
  }

  private writeReport(state: Checkpoint, source: ReviewEvidence, result: Result,
    { retry, automatic }: Pick<ReviewReport, 'retry' | 'automatic'>): ReviewReport {
    // Save every card together with the cursor, so a failed save never leaves
    // part of the model's answer behind.
    const count = Math.max(1, Math.ceil(result.changes.length / REVIEW_CHANGES_MAX));
    const accepted = Array.from({ length: count }, (_, index) => {
      const offset = index * REVIEW_CHANGES_MAX;
      return report.parse({
        id: randomUUID(), source, rejected: index === 0 ? result.rejected : 0,
        ...(index === 0 && result.diagnostic !== undefined && { diagnostic: result.diagnostic }),
        ...(index === 0 && result.usage !== undefined && { usage: result.usage }),
        ...(index === 0 && retry !== undefined && { retry }),
        ...(automatic !== undefined && { automatic }),
        changes: result.changes.slice(offset, offset + REVIEW_CHANGES_MAX).map(item => ({ ...item, decision: 'pending' })),
      });
    });
    const next = { ...state, reports: [...accepted, ...state.reports] };
    validateCheckpoint(next, state.conversationId);
    this.save(next);
    return accepted[0];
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

  // No memory journal row is written for a duplicate add. The caller must
  // first check that the target is still an eligible note in this Bot's scope.
  approveUnchanged(conversationId: string, reportId: string, index: number, operationId: string, targetEntryId: string, acceptedText?: string): void {
    botOperationId.parse(operationId);
    entryId.parse(targetEntryId);
    const text = note.optional().parse(acceptedText);
    const saved = this.read(conversationId);
    const current = saved.reports.find(row => row.id === reportId)?.changes[index];
    if (!current) throw new Error('Unknown memory proposal');
    if (current.op === 'add' && current.decision === 'approved' && current.operationId === operationId &&
        current.retainedEntryId === targetEntryId && current.acceptedText === text) return;
    if (current.decision !== 'pending') throw new Error('This memory proposal was already decided');
    if (current.op !== 'add') throw new Error('Only an add can be approved without a change');
    if (current.matchedEntryId !== undefined && current.matchedEntryId !== targetEntryId) throw new Error('This proposal’s original target changed');
    if (saved.reports.some(row => row.changes.some(item => item.operationId === operationId))) throw new Error('The operation id already belongs to another proposal');
    current.decision = 'approved';
    current.operationId = operationId;
    current.retainedEntryId = targetEntryId;
    if (text !== undefined) current.acceptedText = text;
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

function validateCheckpoint(saved: Checkpoint, conversationId: string): void {
  const owner = saved.reports[0]?.source;
  const ids = new Set<string>();
  const batches = new Map<string, AutomaticReview>();
  let previousBatchId: string | undefined;
  if (saved.conversationId !== conversationId) throw new Error('Review data does not match the conversation');
  for (const row of saved.reports) {
    if (row.source.conversationId !== conversationId || row.source.through > saved.cursor ||
        row.source.botId !== owner?.botId || row.source.threadId !== owner?.threadId) {
      throw new Error('Review data does not match the conversation');
    }
    if (ids.has(row.id)) throw new Error('Duplicate review card id');
    ids.add(row.id);
    if (row.automatic) {
      const batch = batches.get(row.automatic.batchId);
      if (!batch) batches.set(row.automatic.batchId, { ...row.automatic, source: row.source, reports: [row] });
      else {
        if (previousBatchId !== batch.batchId || !isDeepStrictEqual(row.automatic, batch.reports[0].automatic) ||
            !isDeepStrictEqual(row.source, batch.source)) throw new Error('Inconsistent automatic review cards');
        batch.reports.push(row);
      }
    }
    previousBatchId = row.automatic?.batchId;
  }

  // Each child must follow the same conversation's last automatic batch.
  // Manual Retry cards may be between batches, but cannot join one.
  const ordered = [...batches.values()];
  for (const [index, batch] of ordered.entries()) {
    const parent = ordered[index + 1];
    if (batch.parentBatchId === undefined) {
      if (parent && batch.source.first <= parent.source.through) throw new Error('An initial automatic review overlaps earlier events');
      continue;
    }
    if (!parent || parent.batchId !== batch.parentBatchId || batch.pass !== parent.pass + 1 || batch.maxRereads !== parent.maxRereads ||
        !sameOrExtendedRange(parent.source, batch.source) || hasPending(parent.reports)) {
      throw new Error('Invalid automatic review parent');
    }
  }
}

function checkedCheckpoint(input: unknown, conversationId: string, strict = false): Checkpoint {
  const saved = checkpoint.parse(input);
  validateCheckpoint(saved, conversationId);
  // Never rewrite or transfer fields that this Runner cannot inspect for erasure.
  if (strict && !isDeepStrictEqual(saved, input)) throw new Error('The checkpoint has an unrecognized Bot review.');
  return saved;
}

export function inspectReviewCheckpoint(conversationId: string, raw: unknown): { modern: boolean; reports: ReviewReport[] } {
  const { reports } = checkedCheckpoint(raw, conversationId, true);
  const modern = reports.some(row => row.automatic !== undefined || row.source.inputHash !== undefined ||
    row.changes.some(item => item.op === 'add' && (item.matchedEntryId !== undefined || item.retainedEntryId !== undefined)));
  return { modern, reports };
}

export function scrubArchivedReviewErasure(body: string, link: Conversation, history: readonly MemoryChange[], entryId: string): string {
  const saved = checkedCheckpoint(JSON.parse(body), link.id, true);
  const receipts = history.flatMap(row => row.erasedEntryId === entryId && row.review?.erased ? [row.review] : []);
  return reconcileCheckpoint(saved, receipts, new Set([entryId]), link) ? JSON.stringify(saved) + '\n' : body;
}

export function scrubArchivedGroupReviewErasure(body: string, groupId: string, history: readonly MemoryChange[], entryId: string): string {
  const saved = inspectGroupReviewCheckpoint(groupId, JSON.parse(body));
  if (!reconcileGroupErasure(saved, history, new Set([entryId]))) return body;
  const durable = JSON.stringify(saved);
  inspectGroupReviewCheckpoint(groupId, JSON.parse(durable));
  return durable + '\n';
}

function reconcileGroupErasure(saved: GroupReviewCheckpoint, history: readonly MemoryChange[], erased: ReadonlySet<string>, live = false): boolean {
  const receipts = history.flatMap(row => row.erasedEntryId && erased.has(row.erasedEntryId) &&
    row.review?.erased && row.review.conversationId === saved.groupId ? [row.review] : []);
  let changed = false;
  for (const batch of saved.batches) {
    const { source, reports, application } = batch;
    if (erased.size && application?.state === 'applying') {
      // The journal may have accepted an add just before its checkpoint
      // acknowledgement was lost. Do not keep any provisional copies here.
      batch.reports = [];
      batch.application = { state: 'settled', kept: application.kept, changed: application.changed, rereadStopped: true };
      changed = true;
      continue;
    }
    if (live && erased.size && batch === saved.batches[0] && application?.state === 'settled' && !application.rereadStopped) {
      application.rereadStopped = true;
      changed = true;
    }
    for (const report of reports) {
      report.changes = report.changes.map((item, index) => {
        const match = receipts.find(receipt => receipt.reportId === report.id && receipt.index === index);
        if (match && (match.first !== source.first || match.through !== source.through ||
            (item.operationId !== undefined && item.operationId !== match.operationId))) {
          throw new Error('A Group review erasure receipt does not match its proposal.');
        }
        if (!match && !changeNamesErasedNote(item, erased)) return item;
        if (item.op === 'erased' && (!match || item.operationId === match.operationId)) return item;
        changed = true;
        return { op: 'erased', decision: 'erased', operationId: match?.operationId ?? item.operationId };
      });
    }
  }
  return changed;
}

function changeNamesErasedNote(item: ReviewReport['changes'][number], erased: ReadonlySet<string>): boolean {
  if (item.op === 'erased') return false;
  if (item.op !== 'add') return erased.has(item.id);
  return [item.matchedEntryId, item.retainedEntryId].some(id => id !== undefined && erased.has(id));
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
    if (current.decision === 'approved' && current.operationId === receipt.operationId && current.acceptedText === receipt.acceptedText &&
        (current.op !== 'add' || current.retainedEntryId === undefined)) continue;
    if (current.decision !== 'pending') throw new Error('A review receipt conflicts with the recorded decision');
    current.decision = 'approved';
    current.operationId = receipt.operationId;
    if (receipt.acceptedText !== undefined) current.acceptedText = note.parse(receipt.acceptedText);
    changed = true;
  }
  if (erasedNotes.size > 0) {
    for (const row of saved.reports) {
      row.changes = row.changes.map(item => {
        if (!changeNamesErasedNote(item, erasedNotes)) return item;
        changed = true;
        return { op: 'erased', decision: 'erased', operationId: item.operationId };
      });
    }
  }
  return changed;
}

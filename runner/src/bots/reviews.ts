import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { CliResponse } from '../models/claude-pool.ts';
import { Ledger } from '../models/ledger.ts';
import type { Account, Provider } from '../protocol.ts';
import type { Runner } from '../runner.ts';
import { cutOut, type ThreadRecord } from '../store.ts';
import type { BotGroups } from './groups.ts';
import type { GroupBook } from './group-store.ts';
import { fitReviewInput, reviewBatch, reviewFollowup, reviewGroupBatch, type ReviewChange } from './memory-review.ts';
import { REVIEW_CHANGES_MAX, tidyRequest, tidySystem, writtenIn } from './ported/memory-copy.js';
import { MEMORY_LIMITS } from './ported/memory-entries.js';
import type { GroupReviewInput } from './ported/group-review-input.ts';
import { PersonalMemory } from './ported/personal-memory.js';
import type { Bot, BotRepository } from './repository.ts';
import { ReviewCheckpoints, groupBatchFollowup, groupReviewInputHash, reviewRangeErased, type GroupReviewBatch, type GroupReviewEvidence, type GroupReviewFirstWindow, type ReviewEvidence } from './review-checkpoints.ts';
import { reviewLineOf } from './review-events.ts';
import type { ScopedMemory } from './scoped-memory.ts';

const MAX_PASSES = 4;
const PAGE_EVENTS = 256;

type Ask = (req: { account: Account; model: string; system: string; prompt: string }) => Promise<CliResponse>;
export type RetryGroupFirstWindow = { window: GroupReviewFirstWindow; revision: number; current: () => boolean };
const ownerTextHash = (lines: readonly string[]): string => createHash('sha256').update(JSON.stringify(lines)).digest('hex');

type GroupInputSnapshot = NonNullable<ReturnType<BotGroups['reviewInputFromBook']>>;
const windowHash = (window: GroupReviewFirstWindow): string => createHash('sha256').update(JSON.stringify([
  window.since, window.first, window.through, window.settledThrough, window.more,
  window.post?.id, window.post?.seq, window.inputHash, window.ownerTextHash,
])).digest('hex');

function verifiesGroupUnreadStart(opened: GroupReviewFirstWindow, snapshot: GroupInputSnapshot, through: number | undefined): boolean {
  const { ownerPosts, input, contiguousThrough } = snapshot;
  const before = ownerPosts.filter(row => row.seq > opened.since && row.seq <= opened.through);
  const last = before.at(-1);
  if (ownerTextHash(before.map(post => post.text)) !== opened.ownerTextHash ||
      last?.id !== opened.post?.id || last?.seq !== opened.post?.seq ||
      through === undefined || contiguousThrough < Math.max(opened.through, through)) return false;
  const selected = ownerPosts.filter(row => row.seq > opened.since && row.seq <= through);
  return selected.length > 0 && isDeepStrictEqual(selected, input.fresh.filter(line => line.who === 'user' && line.seq <= through).map(({ id, seq }, index) =>
    ({ id, seq, text: input.ownerTexts[index] })));
}
function selectGroupReviewPage(current: GroupReviewInput, observedThrough: number, since?: number,
  lastReviewed?: number, pinned?: GroupReviewFirstWindow) {
  const fresh = lastReviewed === undefined ? current.fresh : current.fresh.filter(line => line.seq <= lastReviewed);
  const first = fresh[0]?.seq;
  const through = fresh.at(-1)?.seq;
  if (first === undefined || through === undefined) return;
  const ownerLines = fresh.filter(line => line.who === 'user');
  const ownerTexts = current.ownerTexts.slice(0, ownerLines.length);
  const lastOwner = ownerLines.at(-1);
  const post = lastOwner ? { id: lastOwner.id, seq: lastOwner.seq } : null;
  const more = pinned?.more ?? (current.more || fresh.length < current.fresh.length);
  const input = { where: current.where, fresh, earlier: current.earlier, ownerTexts, through, more };
  const range = { since: since ?? first - 1, first, through, settledThrough: pinned?.settledThrough ?? observedThrough,
    more, post, inputHash: groupReviewInputHash(input) };
  return { input, lastOwner, range, window: { ...range, ownerTextHash: ownerTextHash(input.ownerTexts) } };
}
export type BotReviewOptions = {
  root: string;
  repo: BotRepository;
  runner: Runner;
  enabled: () => boolean;
  redact: (text: string) => string;
  askers: Partial<Record<Provider, Ask>>;
  privateFolder?: (folder: string) => boolean;
  protectTidy?: () => void;
  protectReread?: () => void;
  group?: {
    read: (id: string, since: number | undefined) => ReturnType<BotGroups['reviewInput']>;
    memory: ScopedMemory;
    writable: (groupId: string) => boolean;
    protect: (groupId: string) => true;
    language?: 'en' | 'ja';
    apply?: (memory: PersonalMemory, change: ReviewChange, operationId: string, time: string, source: string, replayOnly: boolean) =>
      { outcome: 'changed' | 'kept' | 'rejected'; revision: string };
    notify?: (groupId: string, changed: number) => void;
  };
  onError?: (threadId: string) => void;
};

export class BotReviews {
  private readonly checkpoints: ReviewCheckpoints;
  private readonly options: BotReviewOptions;
  private readonly ledger: Ledger;
  private work: Promise<void> = Promise.resolve();

  constructor(options: BotReviewOptions) {
    this.options = options;
    this.checkpoints = new ReviewCheckpoints(join(options.root, 'reviews'));
    this.ledger = new Ledger(options.runner.cfg.home);
  }

  private link(botId: string, threadId: string) {
    const link = this.options.repo.conversations(botId).find(item => item.threadId === threadId);
    if (!link) throw new Error('This Thread does not belong to this Bot');
    return link;
  }

  reports(botId: string, threadId: string) {
    const link = this.link(botId, threadId);
    this.reconcile(botId, link.id);
    return this.checkpoints.reports(link.id);
  }

  reject(botId: string, threadId: string, reportId: string, index: number, operationId: string): void {
    const link = this.link(botId, threadId);
    this.reconcile(botId, link.id);
    this.checkpoints.reject(link.id, reportId, index, operationId);
    this.resumeReread(threadId);
  }

  approve(botId: string, threadId: string, reportId: string, index: number, operationId: string, acceptedText?: string): void {
    const { repo, runner, redact } = this.options;
    const link = this.link(botId, threadId);
    const reports = this.reports(botId, threadId);
    const report = reports.find(item => item.id === reportId);
    const candidate = report?.changes[index];
    if (!report || !candidate) throw new Error('Unknown memory proposal');
    if (candidate.decision === 'approved' && candidate.operationId === operationId && candidate.acceptedText === acceptedText) {
      this.resumeReread(threadId);
      return;
    }
    if (candidate.decision !== 'pending') throw new Error('This memory proposal was already decided');
    if (reports.some(row => row.changes.some(item => item.operationId === operationId))) throw new Error('The operation id already belongs to another proposal');
    if (repo.get(botId).archivedAt) throw new Error('This Bot is archived');
    if (candidate.op === 'remove' && acceptedText !== undefined) throw new Error('A removal cannot replace the note text');
    if (!this.agreesInput(report.source)) throw new Error('The review’s original input changed');
    const memory = this.memory(botId);
    if (report.source.inputHash !== undefined && candidate.op === 'add' && this.options.protectReread) {
      const today = runner.isoNow().slice(0, 10);
      if (candidate.matchedEntryId !== undefined) memory.reviewAddMatch(candidate.text, today, candidate.matchedEntryId);
      const retained = memory.reviewAddMatch(acceptedText ?? candidate.text, today);
      if (retained !== undefined && (candidate.matchedEntryId === undefined || retained === candidate.matchedEntryId)) {
        this.options.protectReread();
        this.checkpoints.approveUnchanged(link.id, reportId, index, operationId, retained, acceptedText);
        this.resumeReread(threadId);
        return;
      }
    }
    const applied = memory.approveReview(candidate, {
      reportId, index, operationId, conversationId: link.id, threadId,
      first: report.source.first, through: report.source.through,
      ...(acceptedText === undefined ? {} : { acceptedText }),
    }, runner.isoNow(), redact);
    this.checkpoints.reconcile(link.id, [applied]);
    this.resumeReread(threadId);
    const protect = this.options.protectTidy;
    if (protect && repo.get(botId).tidyEnabled) {
      const revision = this.memory(botId).revision();
      this.tidy(botId, () => this.memory(botId), revision, `proposal-${operationId}`, protect, true).catch(() => this.options.onError?.(threadId));
    }
  }

  private memory(botId: string): PersonalMemory {
    const { root, redact } = this.options;
    return new PersonalMemory(join(root, 'memory', botId), { base: root, redact });
  }

  private reconcile(botId: string, conversationId: string): void {
    const history = this.memory(botId).history();
    const receipts = history.flatMap(row => row.review ?? []);
    const erasedNotes = new Set(history.flatMap(row => row.op === 'erase' && row.entryId ? [row.entryId] : []));
    if (receipts.length || erasedNotes.size) this.checkpoints.reconcile(conversationId, receipts, erasedNotes);
  }

  unavailable(bot: Bot): string | undefined {
    const { runner, askers } = this.options;
    const binding = bot.modelBinding;
    if (!binding) return 'Choose this Bot’s login and model from a conversation first.';
    if (!askers[binding.provider]) return 'This model provider does not support automatic Bot memory review.';
    const account = runner.accounts.get(binding.accountId);
    if (!account || account.provider !== binding.provider) return 'The Bot’s saved login is no longer available.';
    try {
      if (runner.checkSettings(account, binding.model, binding.effort).model !== binding.model) return 'The Bot’s saved model is no longer available.';
    } catch {
      return 'The Bot’s saved model is no longer available.';
    }
    return undefined;
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const result = this.work.then(work);
    this.work = result.then(() => {}, () => {});
    return result;
  }

  memoryPanelReply(botId: string, system: string, prompt: string, authorize: () => void): Promise<string> {
    return this.enqueue(async () => {
      authorize();
      const { enabled, runner, repo, askers } = this.options;
      if (!enabled()) throw new Error('Bot memory is unavailable.');
      const bot = repo.get(botId);
      if (bot.archivedAt) throw new Error('This Bot is archived.');
      const reason = this.unavailable(bot);
      const binding = bot.modelBinding;
      const account = binding && runner.accounts.get(binding.accountId);
      const ask = binding && askers[binding.provider];
      if (reason || !binding || !account || !ask) throw new Error(reason ?? 'The Bot’s model is unavailable.');
      const answer = await ask({ account, model: binding.model, system, prompt });
      authorize();
      if (!enabled() || repo.get(botId).revision !== bot.revision) throw new Error('The Bot changed while the model read the notes.');
      if (!answer.ok) throw new Error('The Bot’s model could not read the notes.');
      return answer.text;
    });
  }

  review(threadId: string): Promise<void> { return this.enqueue(() => this.reviewNew(threadId)); }

  groupWritePending(id: string): boolean {
    return this.checkpoints.groupCheckpoint(id).batches[0]?.application?.state === 'applying';
  }

  groupFirstWindowRetry(id: string): Omit<RetryGroupFirstWindow, 'current'> | undefined {
    const { group, enabled } = this.options;
    if (!group || !enabled() || !group.writable(id)) return;
    const { firstWindow: window } = this.checkpoints.groupCheckpoint(id);
    if (!window) return;
    const snapshot = group.read(id, window.since);
    if (!snapshot || snapshot.group.id !== id || snapshot.settledThrough < window.settledThrough ||
        snapshot.keeper.reviewEnabled === false || this.unavailable(snapshot.keeper)) return;
    const exact = selectGroupReviewPage(snapshot.input, snapshot.settledThrough, undefined, window.through, window);
    if (!isDeepStrictEqual(exact?.window, window) && verifiesGroupUnreadStart(window, snapshot, window.through)) {
      return { window, revision: snapshot.group.revision };
    }
    return undefined;
  }

  proveGroupKeeperChange(previous: GroupBook, proposed: GroupBook, read: BotGroups['reviewInputFromBook']) {
    const { group, redact } = this.options;
    const id = previous.group.id;
    if (!group || !group.writable(id) || proposed.group.id !== id) return;
    const { firstWindow: opened } = this.checkpoints.groupCheckpoint(id);
    if (!opened) return;
    // Reprove the settled prefix reserved before the model call. A newer
    // round may already be running at the time the owner changes members.
    const before = read(previous, opened.since, redact, opened.settledThrough);
    const after = read(proposed, opened.since, redact, opened.settledThrough);
    if (!before || !after || before.contiguousThrough < opened.through || !verifiesGroupUnreadStart(opened, after, opened.through)) return;
    const exact = selectGroupReviewPage(before.input, before.settledThrough, undefined, opened.through, opened);
    const replacement = selectGroupReviewPage(after.input, after.settledThrough, undefined, opened.through, opened);
    if (!isDeepStrictEqual(exact?.window, opened) || !replacement || !replacement.lastOwner ||
        isDeepStrictEqual(replacement.window, opened)) return;
    return { oldWindowHash: windowHash(opened), replacementWindowHash: windowHash(replacement.window) };
  }

  async retryGroupFirstWindow(id: string, retry: RetryGroupFirstWindow): Promise<{ saved: boolean; again: boolean }> {
    const again = (await this.reviewGroup(id, retry)) === true;
    return { saved: this.checkpoints.groupCheckpoint(id).firstWindow === undefined, again };
  }

  reviewGroup(groupId: string, retry?: RetryGroupFirstWindow): Promise<boolean | undefined> {
    return this.enqueue(async () => {
      const { group, redact, runner, repo, enabled, askers } = this.options;
      if (!group || !enabled() || !group.writable(groupId)) return;
      const protect = () => group.protect(groupId);
      const { cursor, batches: [head], firstWindow: opened } = this.checkpoints.groupCheckpoint(groupId);
      if (retry && (!opened || !retry.current() || !isDeepStrictEqual(retry.window, opened))) return;
      if (head?.application?.state === 'applying') return this.applyGroup(groupId, head);
      const followup = head && groupBatchFollowup(head);
      if (followup === 'wait' || (followup === 'reread' && !head?.application)) return;
      const parent = followup === 'reread' ? head : undefined;
      const since = opened?.since ?? parent?.source.since ?? (head ? cursor : undefined);
      const scope = { kind: 'group' as const, id: groupId };
      const inspect = () => {
        if (!enabled() || !group.writable(groupId) || (retry && !retry.current())) return;
        const snapshot = group.read(groupId, since);
        if (!snapshot || snapshot.group.id !== groupId) return;
        const { keeper, input: current, members, settledThrough: observedThrough } = snapshot;
        if (retry && retry.revision !== snapshot.group.revision) return;
        // An explicit since keeps selection oldest-first. Compare only the
        // original page; never substitute a new post or reconstruct lost lines.
        if (opened && observedThrough < opened.settledThrough) return;
        const owners = current.fresh.filter(line => line.who === 'user');
        const latestOwner = owners.at(-1);
        if (current.ownerTexts.length !== owners.length || current.source?.id !== latestOwner?.id ||
            current.source?.seq !== latestOwner?.seq || current.through !== current.fresh.at(-1)?.seq) return;
        const binding = keeper.modelBinding;
        if (keeper.reviewEnabled === false || !binding || this.unavailable(keeper)) return;
        const selected = selectGroupReviewPage(current, observedThrough, head ? since : undefined, opened?.through ?? parent?.source.through, opened);
        let replacesFirstWindow: GroupReviewFirstWindow | undefined;
        if (opened && !isDeepStrictEqual(opened, selected?.window)) {
          const changed = snapshot.keeperChange;
          const automatic = changed && changed.keeperId === keeper.id && selected?.window &&
            changed.oldWindowHash === windowHash(opened) && changed.replacementWindowHash === windowHash(selected.window);
          if (!(retry || automatic) || !verifiesGroupUnreadStart(opened, snapshot, opened.through)) return;
          replacesFirstWindow = opened;
        } else if (retry) {
          // If normal access was restored, prefer the normal exact retry.
          return;
        }
        if (!selected || snapshot.contiguousThrough < selected.range.through) return;
        const { range, input, lastOwner } = selected;
        const firstWindow = head || replacesFirstWindow ? undefined : selected.window;
        const day = runner.isoNow().slice(0, 10);
        const memory = group.memory.open(scope, { kind: 'owner' }, 'read').reviewSnapshot(day);
        const team = group.memory.open({ kind: 'team', id: snapshot.group.teamId }, { kind: 'owner' }, 'read').reviewSnapshot(day);
        if (!memory || !team) return;
        const evidence: GroupReviewEvidence = {
          purpose: 'group-memory-review', groupId, groupName: snapshot.group.title, scope, groupRevision: snapshot.group.revision,
          keeperId: keeper.id, configRevision: keeper.revision, scopeRevision: memory.revision,
          language: parent?.source.language ?? lastOwner?.language ?? group.language ?? 'auto',
          provider: binding.provider, model: binding.model, accountId: binding.accountId,
          ...range,
        };
        // Even a stop followed by resume appends to the ledger. Compare the
        // live watermark during this model call, not just the pinned range.
        return { evidence, input, members, firstWindow, replacesFirstWindow, keeperChange: snapshot.keeperChange, observedThrough,
          teamId: snapshot.group.teamId, teamRevision: team.revision, owner: repo.workspaceIdentity(),
          notes: memory.notes, teamNotes: team.notes, sizes: { home: memory.size, homeLimit: MEMORY_LIMITS.group, team: team.size, teamLimit: MEMORY_LIMITS.team } };
      };
      const saved = inspect();
      if (!saved) return;
      const { evidence, input, members, notes, teamNotes } = saved;
      if (parent && !this.sameGroupInput(parent.source, evidence, input)) {
        this.checkpoints.stopGroupReread(groupId, parent.batchId, protect);
        return true;
      }
      const account = runner.accounts.get(evidence.accountId);
      const ask = askers[evidence.provider];
      if (!account || !ask) return;
      const verify = () => {
        const next = inspect();
        return isDeepStrictEqual(next, saved) ? next : undefined;
      };
      if (saved.firstWindow && !opened) this.checkpoints.openGroupFirstWindow(groupId, saved.firstWindow, {
        verify: () => verify()?.firstWindow, protect,
      });
      let usage: { inputTokens?: number; outputTokens?: number; notionalUsd?: number } | undefined;
      const outcome = await reviewGroupBatch({ input, groupName: evidence.groupName, members, notes, teamNotes,
        language: evidence.language === 'ja' || evidence.language === 'en' ? evidence.language : undefined,
        sizes: saved.sizes, redact, ask: async (system, prompt) => {
          const started = runner.clock.now();
          let answer: CliResponse | undefined;
          try {
            answer = await ask({ account, model: evidence.model, system, prompt });
            if (!answer.ok) throw new Error('The Group keeper could not complete its memory review');
            const { inputTokens, outputTokens, notionalUsd } = answer;
            usage = { inputTokens, outputTokens, notionalUsd };
            return answer.text;
          } finally {
            this.ledger.add({ ts: runner.isoNow(), feature: 'bot-memory', job: 'group-review', model: evidence.model, accountId: account.id,
              ms: runner.clock.now() - started, ok: answer?.ok === true, ...usage });
          }
        } });
      if (!outcome || !verify()) return;
      const { rejected, changes, diagnostic } = outcome;
      const batch = this.checkpoints.recordGroup(groupId, cursor, evidence, { rejected, changes, diagnostic, usage },
        { batchId: randomUUID(), expectedHeadBatchId: head?.batchId, parentBatchId: parent?.batchId,
          ...(group.apply && { applyThrough: saved.observedThrough }) },
        { verify: () => {
          const proof = verify();
          return proof && { ...proof, ...(parent && { priorInput: 'verified' as const }) };
        }, protect });
      if (group.apply) return this.applyGroup(groupId, batch);
      return undefined;
    });
  }

  private sameGroupInput(source: GroupReviewEvidence, current: Pick<GroupReviewEvidence, 'groupRevision' | 'keeperId' | 'configRevision' | 'provider' | 'model' | 'accountId'>,
    input: Parameters<typeof groupReviewInputHash>[0]): boolean {
    const fresh = input.fresh.filter(line => line.seq <= source.through);
    return current.groupRevision === source.groupRevision && current.keeperId === source.keeperId &&
      current.configRevision === source.configRevision && current.provider === source.provider && current.model === source.model &&
      current.accountId === source.accountId && fresh.at(-1)?.seq === source.through &&
      groupReviewInputHash({ earlier: input.earlier, fresh }) === source.inputHash;
  }

  private applyGroup(groupId: string, batch: GroupReviewBatch): boolean | undefined {
    const { group, enabled, redact, runner } = this.options;
    const apply = group?.apply;
    if (!group || !apply) return;
    const { scope } = batch.source;
    const memory = () => group.memory.open(scope, { kind: 'owner' }, 'write');
    const result = this.checkpoints.applyGroupBatch(groupId, batch.batchId, {
      authorize: (source, observedThrough) => {
        if (!enabled() || !group.writable(groupId)) return 'waiting';
        const current = group.read(groupId, source.since);
        if (!current) return 'waiting';
        const { group: selected, keeper, settledThrough, input } = current;
        const binding = keeper.modelBinding;
        return selected.id === groupId && settledThrough === observedThrough && keeper.reviewEnabled !== false && binding &&
          this.sameGroupInput(source, { groupRevision: selected.revision, keeperId: keeper.id, configRevision: keeper.revision, ...binding }, input)
          ? 'current' : 'stale';
      },
      revision: () => memory().revision(),
      hasReceipt: id => memory().history().some(row => row.transaction?.operationId === id),
      apply: (change, id, replayOnly) => apply(memory(), change, id, runner.isoNow(),
        `group "${redact(batch.source.groupName).replace(/\s+/g, ' ')}" #${batch.source.post!.seq}`, replayOnly),
      protect: () => group.protect(groupId),
    });
    if (result.state === 'waiting') return;
    if (result.changed && enabled() && group.writable(groupId)) group.notify?.(groupId, result.changed);
    const { batches: [saved] } = this.checkpoints.groupCheckpoint(groupId);
    if (!saved) return false;
    return groupBatchFollowup(saved) === 'reread' || saved.source.more ||
      group.read(groupId, saved.source.through)?.input.through !== undefined;
  }

  private resumeReread(threadId: string): void {
    if (this.options.protectReread) this.review(threadId).catch(() => this.options.onError?.(threadId));
  }

  retry(botId: string, threadId: string, reportId: string, operationId: string): Promise<void> {
    return this.enqueue(async () => {
      const link = this.link(botId, threadId);
      this.reconcile(botId, link.id);
      const rows = this.checkpoints.reports(link.id);
      const completed = rows.find(row => row.retry?.operationId === operationId);
      if (completed) {
        if (completed.retry?.previous !== reportId) throw new Error('The operation id already belongs to a different review');
        return;
      }
      const previous = rows.find(row => row.id === reportId);
      if (!previous) throw new Error('Unknown memory review');
      if (reviewRangeErased(rows, previous.source)) throw new Error('This review includes a permanently erased memory proposal');
      if (!this.agreesInput(previous.source)) throw new Error('The review’s original input changed');
      const { first, through } = previous.source;
      const next = await this.evaluate(threadId, false, first - 1, through);
      if (!next?.source || next.source.first !== first || next.source.through !== through) throw new Error('This review’s original event range is no longer available');
      if (!this.agreesInput(previous.source)) throw new Error('The review’s original input changed');
      if (next.source.inputHash !== undefined) this.options.protectReread?.();
      this.checkpoints.retry(next.source, next.result, reportId, operationId);
      this.publishReport(next.source);
    });
  }

  tidy(botId: string, memory: () => PersonalMemory, expectedRevision: string, operationId: string, protect: () => void, automatic = false) {
    return this.enqueue(async () => {
      const { runner, repo, enabled, askers, redact } = this.options;
      if (!enabled()) throw new Error('Bot memory tidy is unavailable');
      const bot = repo.get(botId);
      if (bot.archivedAt) throw new Error('This Bot is archived');
      if (automatic && !bot.tidyEnabled) return { revision: expectedRevision, counts: { merged: 0, moved: 0, retired: 0 } };
      const store = memory();
      const previous = store.tidyResult(operationId);
      if (previous) return previous;
      if (store.revision() !== expectedRevision) throw new Error('These notes changed. Reload the current notes before tidying.');
      const time = runner.isoNow();
      const input = store.tidyInput(time.slice(0, 10));
      if (!input || (input.numbered.length < 8 && input.ended.length === 0)) return { revision: expectedRevision, counts: { merged: 0, moved: 0, retired: 0 } };
      let reply = '{"changes":[]}';
      if (input.numbered.length >= 8) {
        const problem = this.unavailable(bot);
        const binding = bot.modelBinding;
        const ask = binding && askers[binding.provider];
        const account = binding && runner.accounts.get(binding.accountId);
        if (problem || !binding || !ask || !account) throw new Error(problem ?? 'The Bot’s model is unavailable');
        const max = Math.max(1, Math.floor((input.numbered.length + input.ended.length) / 5));
        const language = writtenIn(input.numbered.map(entry => entry.text), 'the user’s language');
        const model = binding.model;
        const request = { account, model, system: tidySystem({ who: redact(bot.name), max }), prompt: tidyRequest({ entries: input.numbered, language }) };
        const started = runner.clock.now();
        let answer: CliResponse | undefined;
        try { answer = await ask(request); }
        finally {
          const usage = answer?.ok ? { inputTokens: answer.inputTokens, outputTokens: answer.outputTokens, notionalUsd: answer.notionalUsd } : {};
          this.ledger.add({ ts: runner.isoNow(), feature: 'bot-memory', job: 'tidy', ms: runner.clock.now() - started,
            accountId: account.id, model, ok: answer?.ok === true, ...usage });
        }
        if (!answer.ok) throw new Error('The Bot’s model could not tidy this memory scope');
        reply = answer.text;
      }
      if (!enabled() || repo.get(botId).revision !== bot.revision) throw new Error('The Bot changed while the model was reviewing the notes');
      const current = memory();
      if (current.revision() !== expectedRevision) throw new Error('These notes changed while the model reviewed them');
      protect();
      return current.tidy(input, reply, operationId, time, () => runner.log.warn('Bot memory tidy got no list of changes from the model'));
    });
  }

  private async reviewNew(threadId: string): Promise<void> {
    const protect = this.options.protectReread;
    const rec = this.options.runner.threads.get(threadId)?.rec;
    const route = rec?.botLink;
    if (protect && rec && route && !route.groupId && !route.taskId && !rec.copied && this.options.enabled()) {
      const link = this.link(route.botId, threadId);
      if (link.id !== route.conversationId) return;
      this.reconcile(route.botId, link.id);
      const previous = this.checkpoints.latestAutomatic(link.id);
      if (previous && this.checkpoints.cursor(link.id) === previous.source.through && this.agreesInput(previous.source) &&
          !reviewRangeErased(this.checkpoints.reports(link.id), previous.source)) {
        const followup = reviewFollowup(previous.reports.flatMap(row => row.changes), previous.pass, previous.maxRereads);
        if (followup === 'wait') return;
        if (followup === 'reread') {
          const next = await this.evaluate(threadId, true, previous.source.first - 1);
          if (!next?.source || !this.agreesInput(previous.source) || reviewRangeErased(this.checkpoints.reports(link.id), previous.source)) return;
          protect();
          this.checkpoints.recordReread(next.source, previous.source.through, next.result, previous.batchId);
          this.publishReport(next.source);
          if (previous.pass + 1 < previous.maxRereads && next.result.changes.length >= REVIEW_CHANGES_MAX) return;
        }
      }
    }
    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const next = await this.evaluate(threadId, true);
      if (!next) return;
      if (!next.source) this.checkpoints.advance(next.conversationId, next.cursor, next.result.through);
      else if (protect) {
        protect();
        this.checkpoints.record(next.source, next.cursor, next.result, {
          batchId: randomUUID(), pass: 0, maxRereads: next.cursor === 0 ? 5 : 4,
        });
        this.publishReport(next.source);
        if (next.result.changes.length >= REVIEW_CHANGES_MAX) return;
      } else {
        this.checkpoints.record(next.source, next.cursor, next.result);
        this.publishReport(next.source);
      }
    }
  }

  private publishReport({ botId, threadId }: ReviewEvidence): void {
    this.options.runner.publish({ method: 'bots.reviews.updated', params: { botId, threadId } });
  }

  private lines(rec: ThreadRecord, conversationId: string, first: number, through: number) {
    const { runner, redact } = this.options;
    return runner.store.log(rec.id).read(first, through).flatMap(event => {
      if (cutOut(rec, event.seq)) return [];
      return reviewLineOf(event, conversationId, redact) ?? [];
    });
  }

  private agreesInput(source: ReviewEvidence): boolean {
    if (source.inputHash === undefined) return true;
    const { repo, runner, redact } = this.options;
    const state = runner.threads.get(source.threadId);
    const link = state?.rec.botLink;
    if (!state || state.rt.deleted || state.rec.copied || link?.botId !== source.botId ||
        link.conversationId !== source.conversationId || link.groupId || link.taskId) return false;
    if (runner.store.log(state.rec.id).lastSeq < source.through) return false;
    const lines = this.lines(state.rec, source.conversationId, source.first, source.through);
    return fitReviewInput(lines, repo.get(source.botId), redact).inputHash === source.inputHash;
  }

  private async evaluate(threadId: string, automatic: boolean, after?: number, before?: number) {
    const { repo, runner, enabled, redact, askers, privateFolder } = this.options;
    if (!enabled()) return;
    const rec = runner.threads.get(threadId)?.rec;
    if (!rec?.botLink || rec.botLink.groupId || rec.botLink.taskId ||
        rec.status !== 'idle' || rec.copied || privateFolder?.(rec.cwd)) return;
    const bot = repo.get(rec.botLink.botId);
    const binding = bot.modelBinding;
    if ((automatic && !bot.reviewEnabled) || bot.archivedAt || !binding || this.unavailable(bot)) return;
    const account = runner.accounts.get(binding.accountId);
    const ask = askers[binding.provider];
    if (!account || !ask) return;
    const link = this.link(bot.id, threadId);
    if (rec.botLink.conversationId !== link.id) return;
    const cursor = after ?? this.checkpoints.cursor(link.id);
    const log = runner.store.log(threadId);
    const through = Math.min(log.lastSeq, before ?? cursor + PAGE_EVENTS);
    if (through <= cursor) return;
    const cut = JSON.stringify([rec.rewinds, rec.withheldSeqs]);
    const lines = this.lines(rec, link.id, cursor + 1, through);
    const input = this.options.protectReread && fitReviewInput(lines, bot, redact);
    const memory = this.memory(bot.id);
    const erasure = memory.lastErasure();
    const revision = memory.revision();
    const ownership = repo.workspaceIdentity();
    const notes = memory.list(runner.isoNow().slice(0, 10), input !== undefined);
    const scopeRevision = createHash('sha256').update(JSON.stringify(notes)).digest('hex');
    let usage: { inputTokens?: number; outputTokens?: number; notionalUsd?: number } | undefined;
    const outcome = await reviewBatch({ bot, notes, lines, through, redact, trackExisting: input !== undefined, ask: async (system, prompt) => {
      const answer = await ask({ account, model: binding.model, system, prompt });
      if (!answer.ok) throw new Error('The Bot’s model could not complete its memory review');
      const { inputTokens, outputTokens, notionalUsd } = answer;
      usage = { inputTokens, outputTokens, notionalUsd };
      return answer.text;
    } });
    // A late reply cannot write into a different configuration, deleted
    // conversation or rewound log, or after this Runner gave up ownership.
    const state = runner.threads.get(threadId);
    const now = state?.rec;
    const ownerNow = repo.workspaceIdentity();
    if (!enabled() || !now || state.rt.deleted || now.status !== 'idle' || now.botLink?.conversationId !== link.id ||
        JSON.stringify([now.rewinds, now.withheldSeqs]) !== cut || repo.get(bot.id).revision !== bot.revision ||
        memory.lastErasure() !== erasure || memory.revision() !== revision || ownerNow.workspaceId !== ownership.workspaceId ||
        ownerNow.epoch !== ownership.epoch || ownerNow.ownerRunnerId !== ownership.ownerRunnerId) return;
    const source = outcome.first === undefined ? undefined : {
      purpose: 'bot-memory-review' as const, threadId, botId: bot.id, conversationId: link.id, configRevision: bot.revision,
      scopeRevision, provider: binding.provider, model: binding.model, accountId: account.id,
      first: outcome.first, through: outcome.through,
      ...(input && { inputHash: input.inputHash }),
    };
    return { conversationId: link.id, cursor, source, result: { ...outcome, usage } };
  }
}

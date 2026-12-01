// Round and batch coordination adapts DS-Bot groups.js at d104d9ca18d69a35460f14e15dff4d553181433a.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ErrorCode, RpcError, type PermissionMode } from '../protocol.ts';
import { raises } from '../access.ts';
import type { Runner } from '../runner.ts';
import type { ThreadRecord } from '../store.ts';
import { isIdleRelayText, normalizeRelayBody } from './group-idle.ts';
import { range } from './group-ledger.ts';
import { groupMentions } from './group-mentions.ts';
import { callIn, startable, type GroupCall } from './group-round.ts';
import { GroupThreads, type GroupInput } from './group-threads.ts';
import type { KeptResult } from './handoff-result.ts';
import { searchGroupBook } from './ported/group-search.js';
import type { Bot } from './repository.ts';
import { BOT_WORKSPACE_CONCURRENCY, type SavedTask } from './task-journal.ts';
import type { GroupBatch, GroupBook, GroupChanges, GroupDraft, GroupSchedule, GroupStore, ChiefGroupCreation } from './group-store.ts';

const ROUND_CALLS = 32;
const IDLE_RELAY_LIMIT = 6;
type GroupSettings = Omit<GroupDraft, 'workFolder'> & { workFolder?: string | null };
type Options = {
  runner: Runner; store: GroupStore; owns: () => boolean; otherActive?: () => number;
  narrow?: (id: string, cap: PermissionMode) => void;
  tasks?: (id: string, roundId?: string) => SavedTask[];
  stopTasks?: (id: string, threads?: readonly string[]) => Promise<boolean>;
  reviewRound?: (book: GroupBook) => void;
};

function live(slot: GroupCall): boolean {
  return slot.status === 'speaking' || slot.status === 'waiting';
}

export class BotGroups {
  readonly store: GroupStore;
  readonly threads: GroupThreads;
  private readonly runner: Runner;
  private readonly owns: () => boolean;
  private readonly otherActive: () => number;
  private readonly narrow?: Options['narrow'];
  private readonly groupTasks: NonNullable<Options['tasks']>;
  private readonly stopTasks?: Options['stopTasks'];
  private readonly reviewRound?: Options['reviewRound'];

  constructor({ runner, store, owns, otherActive = () => 0, narrow, tasks = () => [], stopTasks, reviewRound }: Options) {
    this.runner = runner;
    this.store = store;
    this.threads = new GroupThreads(runner, store);
    this.owns = owns;
    this.otherActive = otherActive;
    this.narrow = narrow;
    this.groupTasks = tasks;
    this.stopTasks = stopTasks;
    this.reviewRound = reviewRound;
  }

  resolveWorkFolder(folder: string | null | undefined): string | undefined {
    if (folder == null) return undefined;
    if (!isAbsolute(folder)) throw new Error('Choose an absolute Group working folder.');
    const canonical = realpathSync.native(folder);
    if (!statSync(canonical).isDirectory()) throw new Error('Choose an existing Group working folder.');
    this.runner.checkBotFolder(canonical);
    return canonical;
  }

  create({ workFolder, ...draft }: GroupSettings, operationId?: string) {
    return this.store.create({ ...draft, ...(workFolder != null && { workFolder: this.resolveWorkFolder(workFolder) }) }, operationId);
  }

  createChiefGroup(draft: GroupDraft, proof: ChiefGroupCreation, maxCreated: number, protect: () => void) {
    return this.store.createChiefGroup(draft, proof, maxCreated, protect, this.runner.isoNow());
  }

  async update(id: string, revision: number, { workFolder, ...draft }: Omit<GroupChanges, 'workFolder'> & { workFolder?: string | null }) {
    const old = this.store.get(id);
    const changes = { ...draft, ...(workFolder !== undefined && { workFolder: this.resolveWorkFolder(workFolder) }) };
    const profile = this.store.update(id, revision, changes);
    this.runner.notify({ method: 'bots.groups.updated', params: {} });
    const removed = old.group.memberIds.filter(member => !profile.memberIds.includes(member));
    const threads = removed.flatMap(member => old.threads[member]?.threadId ?? []);
    const stopped = this.stopThreads(id, threads);
    const tasksStopped = !threads.length || await this.stopTasks?.(id, threads) !== false;
    if (raises(old.group.ceiling, profile.ceiling)) {
      const members = Object.entries(old.threads).filter(([botId]) => profile.memberIds.includes(botId)).map(([, link]) => link.threadId);
      const active = this.groupTasks(id).filter(task => profile.memberIds.includes(task.botId) && !('outcome' in task.state));
      for (const threadId of [...members, ...active.map(task => task.threadId)]) {
        try { this.narrow?.(threadId, profile.ceiling); }
        catch { stopped.failed.push(threadId); }
      }
    }
    this.recover();
    return { group: profile, stopped, tasksStopped };
  }

  post(id: string, operationId: string, text: string, scheduled?: GroupSchedule, author?: Pick<Bot, 'id' | 'name'>) {
    const post = this.store.post(id, operationId, text, this.runner.isoNow(), scheduled, author);
    this.recover();
    if (author) this.runner.notify({ method: 'bots.groups.updated', params: {} });
    return post;
  }

  withdraw(id: string, scheduleId: string): void {
    const book = this.store.get(id);
    const queued = book.posts.filter(post => post.schedule?.id === scheduleId);
    const round = book.round?.schedule?.id === scheduleId ? book.round : undefined;
    const waiting = round?.slots.filter(slot => slot.status === 'waiting' && !slot.batchKey && !slot.summary) ?? [];
    const held = round?.slots.filter(slot => {
      const st = slot.threadId && this.runner.threads.get(slot.threadId);
      return slot.status === 'speaking' && st && st.rec.queue.some(input =>
        input.scheduleId === scheduleId && input.botInput?.group?.callId === slot.callId);
    }) ?? [];
    if (!queued.length && !waiting.length && !held.length) return;
    const ids = new Set([...waiting, ...held].map(slot => slot.callId));
    this.store.change(id, next => {
      next.posts = next.posts.filter(post => post.schedule?.id !== scheduleId);
      for (const slot of next.round?.slots ?? []) if (ids.has(slot.callId)) slot.status = 'stopped';
      this.store.append(next, 'schedule-withdrawn', this.runner.isoNow(), { scheduleId, roundId: round?.id });
    });
    for (const slot of held) if (slot.threadId) this.runner.dropScheduled(slot.threadId, scheduleId);
    this.recover();
  }

  read(id: string, from?: number, to?: number) {
    const book = this.store.get(id);
    return {
      group: book.group, frozen: book.frozen, round: book.round, queued: book.posts.length, threads: book.threads,
      tasks: book.round ? this.groupTasks(id, book.round.id).map(task => ({
        id: task.id, threadId: task.threadId, callId: task.group?.callId, title: task.title, status: task.state.status,
      })) : [],
      todos: this.store.todos(id),
      events: range(book.events.filter(event => !['group-created', 'group-todo'].includes(event.kind)), from ?? Math.max(1, (book.events.at(-1)?.seq ?? 1) - 99), to),
    };
  }

  find(id: string, query: string, before?: number) {
    const events = this.store.get(id).events.filter(event => !['group-created', 'group-todo'].includes(event.kind));
    const threads = this.threads;
    const bySeq = new Map(events.map(event => [event.seq, event]));
    const records = events.map(event => {
      const preview = typeof event.text === 'string' ? event.text : undefined;
      const result = event.result as KeptResult | undefined;
      let full: string | undefined;
      return {
        seq: event.seq,
        time: event.at,
        // Only load opened reply events once per search, including neighbours.
        // The ledger itself still keeps the read view's preview and reference.
        get text() {
          return result?.length === undefined ? preview : full ??= threads.result(result).text;
        },
      };
    });
    const { results, hasMore } = searchGroupBook(records, query, { before });
    return { events: results.flatMap(hit => bySeq.get(hit.seq) ?? []), hasMore };
  }

  resultRecord(id: string, seq: number) {
    const row = this.store.get(id).events.find(event => event.seq === seq && ['result', 'summary', 'task-result'].includes(event.kind));
    if (!row?.result) throw new RpcError(ErrorCode.threadNotFound, 'No reply is recorded at that point in this Group.');
    return { reportId: row.id, result: row.result as KeptResult };
  }

  result(id: string, seq: number) {
    return this.threads.result(this.resultRecord(id, seq).result);
  }

  resume(id: string) {
    this.store.change(id, book => {
      if (book.group.archivedAt) throw new Error('This Group is archived.');
      book.frozen = false;
    });
    this.recover();
    return this.read(id);
  }

  archive(id: string, revision: number) {
    const book = this.store.freeze(id, this.runner.isoNow(), revision);
    this.runner.notify({ method: 'bots.groups.updated', params: {} });
    return this.stopBook(book);
  }

  assertIdleForArchive(id: string) {
    const book = this.store.get(id);
    if ((!book.frozen && (book.posts.length > 0 || book.round?.status === 'running' || book.round?.status === 'finalizing')) ||
        this.groupTasks(id).some(task => !('outcome' in task.state))) {
      throw new RpcError(ErrorCode.busy, 'This Group is still working. Archive it after the work ends.');
    }
  }

  stop(id: string) {
    return this.stopBook(this.store.freeze(id, this.runner.isoNow()));
  }

  private async stopBook(book: GroupBook) {
    const stopped = this.stopThreads(book.group.id, Object.values(book.threads).map(link => link.threadId));
    const tasksStopped = await this.stopTasks?.(book.group.id) !== false;
    return { group: book.group, stopped, tasksStopped };
  }

  taskOrigin(rec: ThreadRecord): GroupInput | undefined {
    const book = this.threads.check(rec);
    const turnId = this.runner.threads.get(rec.id)?.rt.turn?.turnId;
    const slot = book.round?.slots.find(slot => slot.status === 'speaking' && slot.threadId === rec.id && slot.turnId === turnId);
    if (book.frozen || !book.round || !slot || !turnId || slot.summary) return undefined;
    return { groupId: book.group.id, roundId: book.round.id, callId: slot.callId };
  }

  taskActive(task: SavedTask): boolean | undefined {
    const ref = task.group;
    if (!ref) return undefined;
    const decision = this.queue(task.sourceThreadId, ref);
    return decision === 'wait' ? undefined : decision === 'allow';
  }

  taskReply(task: SavedTask): boolean {
    const ref = task.group;
    if (!ref || !('outcome' in task.state)) return false;
    const active = this.taskActive(task);
    if (active === undefined) return false;
    if (!active) return true; // The Group already stopped this call.
    const book = this.store.get(ref.groupId);
    if (!book.events.some(row => row.kind === 'task-result' && row.taskId === task.id)) {
      const { outcome } = task.state;
      this.store.change(ref.groupId, next => {
        const row = this.store.append(next, 'task-result', this.runner.isoNow(), {
          roundId: ref.roundId, callId: ref.callId, taskId: task.id, memberId: task.botId, threadId: task.threadId,
          result: outcome.result, text: outcome.result?.text ?? outcome.summary, outcome: task.state.status,
        });
        const child = next.round?.slots.find(slot => slot.callId === ref.callId);
        const batch = next.batches.find(batch => batch.key === child?.batchKey);
        batch?.results.push(row.seq);
      });
    }
    return true;
  }

  private stopThreads(groupId: string, ids: string[]) {
    const stopped: string[] = [];
    const failed: string[] = [];
    for (const id of ids) {
      try { this.threads.stop(groupId, id); stopped.push(id); }
      catch { failed.push(id); }
    }
    return { stopped, failed };
  }

  queue(threadId: string, ref: GroupInput): 'allow' | 'wait' | 'drop' {
    if (!this.owns()) return 'wait';
    try {
      const st = this.runner.threads.get(threadId);
      if (!st || st.rt.deleted) return 'drop';
      const link = st.rec.botLink;
      if (st.rec.copied || st.rec.privateBotId || link?.groupId !== ref.groupId) return 'drop';
      const book = this.store.get(ref.groupId);
      const saved = book.threads[link.botId];
      if (book.group.archivedAt || saved?.threadId !== st.rec.id || saved.id !== link.conversationId ||
          !this.store.member(book.group, link.botId)) return 'drop';
      const { round } = book;
      if (book.group.id !== ref.groupId || book.frozen || round?.id !== ref.roundId ||
          round.status === 'stopped' || round.status === 'done') return 'drop';
      return round.slots.some(slot => slot.callId === ref.callId && slot.status === 'speaking' && slot.threadId === threadId) ? 'allow' : 'drop';
    } catch {
      return 'wait';
    }
  }

  delegate(threadId: string, operationId: string, to: string[], note: string): { key: string; count: number } {
    const st = this.runner.threads.get(threadId);
    if (!this.owns() || !st || !st.rt.turn || st.rt.deleted) throw new Error('Only a speaking member can call its Group.');
    return this.delegateFrom(st.rec, st.rt.turn.turnId, operationId, to, note);
  }

  delegateKept(record: ThreadRecord, turnId: string, operationId: string, to: string[], note: string) {
    return this.delegateFrom(record, turnId, operationId, to, note, true);
  }

  say(threadId: string, text: string): void {
    const st = this.runner.threads.get(threadId);
    if (!st?.rt.turn || st.rt.deleted) throw new Error('Only a speaking member can update its Group.');
    const { group, round, origin } = this.speakingCall(st.rec, st.rt.turn.turnId, 'post');
    const update = text.trim();
    if (!update || update.length > 2000) throw new Error('Write a Group update of up to 2,000 characters.');
    this.store.change(group.id, book => {
      this.store.append(book, 'say', this.runner.isoNow(), { roundId: round.id, memberId: origin.id, text: update });
    });
  }

  private speakingCall(record: ThreadRecord, turnId: string, action: 'post' | 'delegate') {
    if (!this.owns()) throw new RpcError(ErrorCode.busy, 'Wait for the primary Runner to take the Group.');
    const { group, round, frozen } = this.threads.check(record);
    const origin = round?.slots.find(slot => slot.status === 'speaking' && slot.threadId === record.id && slot.turnId === turnId);
    if (frozen || !origin || origin.summary || round?.status !== 'running') throw new Error(`This Group call cannot ${action}.`);
    return { group, round, origin };
  }

  private delegateFrom(record: ThreadRecord, turnId: string, operationId: string, to: string[], note: string, kept?: true) {
    const { group, origin } = this.speakingCall(record, turnId, 'delegate');
    const accepted = this.store.change(group.id, book => this.register(book, origin, operationId, to, note), kept);
    // A kept turn can leave a durable batch, but cannot start other work
    // while the primary is still taking the execution Threads.
    if (!kept) this.recover();
    return accepted;
  }

  private register(book: GroupBook, origin: GroupCall, operationId: string, to: string[], note: string) {
    const current = book.round!;
    const known = book.batches.find(batch => batch.origin === origin.callId && batch.operationId === operationId);
    const prior = book.events.find(row => row.kind === 'batch' && row.batchId === known?.key);
    const targets = [...new Set(to)];
    if (known) {
      if (known.note !== note || JSON.stringify(prior?.memberIds) !== JSON.stringify(targets)) throw new Error('That operation already names different Group work.');
      return { key: known.key, count: targets.length };
    }
    const ancestors = new Set([origin.id]);
    let parent = origin.batchKey;
    while (parent && ancestors.size < 4) {
      const batch = book.batches.find(item => item.key === parent);
      const caller = current.slots.find(slot => slot.callId === batch?.origin);
      if (!caller || ancestors.has(caller.id)) throw new Error('This Group call has a cycle.');
      ancestors.add(caller.id);
      parent = caller.batchKey;
    }
    if (ancestors.size >= 4 || targets.some(id => ancestors.has(id)) || book.batches.length >= ROUND_CALLS) {
      throw new Error('This Group call exceeds its delegation limit.');
    }
    const peers = targets.flatMap(id => this.store.member(book.group, id) ?? []);
    if (!targets.length || peers.length !== targets.length) throw new Error('Choose active members of this Group.');
    const key = randomUUID();
    const round = structuredClone(current);
    const batches = structuredClone(book.batches);
    const calls = callIn(round, peers, note, origin.id, { batchKey: key, replaceDelegation: true });
    const next: GroupBatch = {
      key, by: origin.id, origin: origin.callId, operationId, note,
      pending: calls.map(call => call.callId), doneIds: [], results: [],
    };
    // DS-Bot registerBatch carries completed work from a batch emptied by
    // an overlapping call. Keep the earlier receipt for the caller.
    for (const peer of peers) {
      const previous = batches.find(batch => !batch.summary && batch.by === origin.id &&
        batch.pending.some(id => current.slots.some(slot => slot.callId === id && slot.id === peer.id && live(slot))));
      if (!previous) continue;
      previous.pending = previous.pending.filter(id => current.slots.some(slot => slot.callId === id && slot.id !== peer.id && live(slot)));
      if (previous.pending.length) continue;
      next.doneIds.push(...previous.doneIds);
      next.results.push(...previous.results);
      previous.doneIds = [];
      previous.results = [];
    }
    const owed = batches.filter(batch => !batch.summary && (batch.pending.length || batch.results.length)).length;
    if (round.slots.length + owed + 1 > ROUND_CALLS) throw new Error('This Group call exceeds its delegation limit.');
    batches.push(next);
    book.round = round;
    book.batches = batches;
    this.store.append(book, 'batch', this.runner.isoNow(), { roundId: current.id, batchId: key, memberIds: targets });
    return { key, count: calls.length };
  }

  activeCount(): number {
    return this.store.list().reduce((count, group) => count + (this.store.get(group.id).round?.slots.filter(slot => slot.status === 'speaking').length ?? 0), 0);
  }

  recover(): void {
    if (!this.owns()) return;
    const groups = this.store.list().filter(group => !group.archivedAt);
    // Settle every saved result before counting capacity for new admissions.
    for (const group of groups) this.settle(group.id);
    for (const group of groups) {
      // Calls which fail before entering the Runner emit no Thread event.
      // Continue through that saved state without waiting for a wake from it.
      for (let i = 0; i < ROUND_CALLS; i++) {
        if (!this.dispatch(group.id)) break;
      }
    }
  }

  private settle(id: string): void {
    const book = this.store.get(id);
    if (book.frozen || !book.round || book.round.status === 'done' || book.round.status === 'stopped') return;
    for (const slot of book.round.slots.filter(slot => slot.status === 'speaking')) {
      if (!this.store.member(book.group, slot.id)) {
        this.complete(id, slot, { kind: 'failed', reason: 'This member no longer belongs to the Group.' });
        if (slot.threadId) this.stopThreads(id, [slot.threadId]);
        continue;
      }
      const pendingTask = this.groupTasks(id, book.round.id).some(task => task.group?.callId === slot.callId &&
        (!('outcome' in task.state) || (task.state.reply && !task.state.reply.sent)));
      if (pendingTask) continue;
      const proof = this.threads.read(slot);
      if (proof.kind === 'done' || proof.kind === 'failed') this.complete(id, slot, proof);
    }
    this.advance(id);
  }

  private complete(id: string, slot: GroupCall, outcome: { kind: 'done'; result?: KeptResult; worked: boolean } | { kind: 'failed'; reason: string }): void {
    this.store.change(id, book => {
      const round = book.round!;
      const current = round.slots.find(call => call.callId === slot.callId);
      if (!current || current.status !== 'speaking' || book.frozen) return;
      current.status = outcome.kind;
      const result = outcome.kind === 'done' ? outcome.result : undefined;
      if (outcome.kind === 'done' && outcome.result && !current.summary) {
        this.callMentioned(book, current, outcome.result, outcome.worked);
      }
      const row = this.store.append(book, current.summary ? 'summary' : 'result', this.runner.isoNow(), {
        roundId: round.id, memberId: current.id, callId: current.callId, threadId: current.threadId,
        text: outcome.kind === 'failed' ? outcome.reason : result?.text, result, outcome: outcome.kind,
      });
      const batch = book.batches.find(batch => batch.key === current.batchKey);
      if (batch?.pending.includes(current.callId)) {
        batch.pending = batch.pending.filter(id => id !== current.callId);
        batch.doneIds.push(current.id);
        batch.results.push(row.seq);
      }
    });
  }

  private callMentioned(book: GroupBook, slot: GroupCall, result: KeptResult, worked: boolean): void {
    const members = book.group.memberIds.flatMap(id => this.store.member(book.group, id) ?? []);
    const saved = this.threads.result(result);
    if (!saved.whole) return;
    const text = saved.text;
    const prior = book.events.filter(row => row.kind === 'result' && row.memberId === slot.id && row.roundId === book.round?.id)
      .flatMap(row => typeof row.text === 'string' ? [normalizeRelayBody(row.text, members)] : []);
    const idle = !worked && isIdleRelayText(text, members, prior);
    book.idleRelays = idle ? book.idleRelays + 1 : 0;
    if (book.batches.some(batch => batch.origin === slot.callId)) return;
    const targets = groupMentions(text, members).flatMap(span => 'bot' in span ? [span.bot.id] :
      slot.id === book.group.adminId ? members.map(member => member.id) : []).filter(id => id !== slot.id);
    if (!targets.length) return;
    try {
      if (idle && book.idleRelays >= IDLE_RELAY_LIMIT) throw new Error('Write a message to continue after repeated acknowledgements.');
      this.register(book, slot, 'member-mentions', targets, text.slice(0, 30_000).toWellFormed());
    } catch (error) {
      this.store.append(book, 'notice', this.runner.isoNow(), {
        roundId: book.round?.id, callId: slot.callId, text: error instanceof Error ? error.message : 'The Group could not call its members.',
      });
    }
  }

  private advance(id: string): boolean {
    const book = this.store.get(id);
    if (book.frozen || !book.round || book.round.status === 'done' || book.round.status === 'stopped') return false;
    const round = book.round;
    const finished = (id: string) => !round.slots.some(slot => slot.callId === id && live(slot));
    const ready = book.batches.filter(batch => !batch.summary && batch.results.length && finished(batch.origin) &&
      batch.pending.every(finished) && this.store.member(book.group, batch.by));
    const status = round.slots.some(slot => live(slot) && !slot.summary) ? 'running'
      : round.slots.some(live) || ready.length ? 'finalizing' : 'done';
    if (!ready.length && status === round.status) return false;
    const completed = this.store.change(id, next => {
      const saved = next.round!;
      // Save summary admission with the round. Replaying child results
      // after a restart cannot create a second summary call.
      for (const batch of ready) {
        const asker = this.store.member(next.group, batch.by);
        const slot = next.batches.find(row => row.key === batch.key);
        if (!asker || !slot) continue;
        const existing = next.batches.find(other => other.origin === batch.origin && other.summary &&
          saved.slots.some(call => call.callId === other.summary && call.status === 'waiting'));
        if (existing) {
          slot.summary = existing.summary;
        } else if (saved.slots.length < ROUND_CALLS) {
          const [summary] = callIn(saved, [asker], 'Summarize the finished Group work.', undefined, { summary: true });
          slot.summary = summary.callId;
        }
      }
      saved.status = status;
      return status === 'done' && next.group.autoMemory ? next : undefined;
    });
    if (completed) this.reviewRound?.(completed);
    return true;
  }

  private summaryInput(book: GroupBook, slot: GroupCall): string {
    const sequences = new Set(book.batches.filter(batch => batch.summary === slot.callId).flatMap(batch => batch.results));
    const lines = book.events.filter(row => sequences.has(row.seq)).map(row => {
      const member = typeof row.memberId === 'string' && this.store.member(book.group, row.memberId);
      const saved = row.result ? this.threads.result(row.result as KeptResult) : undefined;
      const body = saved?.text ?? row.text ?? '';
      const available = saved?.whole === false ? ` [The full reply for Group message #${row.seq} is unavailable.]` : '';
      return `${member ? member.name : 'Former member'}: ${String(body)}${available}`;
    });
    return lines.length ? `Summarize the finished Group work.\n\n${lines.join('\n')}` : slot.note ?? '';
  }

  private dispatch(id: string): boolean {
    this.store.startNext(id);
    const book = this.store.get(id);
    if (book.frozen || !book.round || book.round.status === 'done' || book.round.status === 'stopped') return false;
    const candidates = book.round.slots.filter(slot => slot.status === 'speaking' || startable(book.round!, slot));
    for (const candidate of candidates) {
      const current = this.store.get(id);
      const round = current.round;
      const slot = round?.slots.find(slot => slot.callId === candidate.callId);
      if (!round || !slot || current.frozen) continue;
      if (!this.store.member(current.group, slot.id)) {
        if (slot.status === 'waiting') this.store.change(id, next => {
          const expired = next.round?.slots.find(call => call.callId === slot.callId);
          if (expired) expired.status = 'stopped';
        });
        continue;
      }
      if (slot.status === 'waiting') {
        if (this.activeCount() + this.otherActive() >= BOT_WORKSPACE_CONCURRENCY || !startable(round, slot)) continue;
        this.threads.reserve(id, slot);
      }
      this.admit(id, slot.callId);
    }
    return this.advance(id);
  }

  private admit(id: string, callId: string): void {
    const book = this.store.get(id);
    const round = book.round!;
    const slot = round.slots.find(call => call.callId === callId);
    if (!slot || slot.status !== 'speaking' || this.threads.read(slot).kind !== 'new') return;
    try {
      this.threads.take(book, slot, round.id, slot.summary ? this.summaryInput(book, slot) : slot.note ?? '');
    } catch {
      if (this.threads.read(slot).kind === 'new') this.complete(id, slot, { kind: 'failed', reason: 'The Runner could not start this Group call.' });
    }
  }
}

// Round and batch coordination adapts DS-Bot groups.js at d104d9ca18d69a35460f14e15dff4d553181433a.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
import { randomUUID } from 'node:crypto';
import { ErrorCode, RpcError, type PermissionMode } from '../protocol.ts';
import { raises } from '../access.ts';
import type { TimerHandle } from '../clock.ts';
import type { Runner } from '../runner.ts';
import { cutOut, type ThreadRecord } from '../store.ts';
import { isIdleRelayText, normalizeRelayBody } from './group-idle.ts';
import { range } from './group-ledger.ts';
import { groupMentions } from './group-mentions.ts';
import { callIn, startable, type GroupCall } from './group-round.ts';
import { GroupThreads, type GroupInput, type SpeechResult, type StepSpeechEvent } from './group-threads.ts';
import { keepResult, type KeptResult } from './handoff-result.ts';
import { groupReviewOwnerText, selectGroupReviewInput, type VerifiedGroupReviewReply } from './ported/group-review-input.ts';
import { searchGroupBook } from './ported/group-search.js';
import { BOT_WORKSPACE_CONCURRENCY, type SavedTask } from './task-journal.ts';
import { isOwnerGroupPost, type Group, type GroupBatch, type GroupBook, type GroupDraft, type GroupEvent, type GroupReviewLanguage, type GroupSchedule, type GroupSettingsBinding, type GroupSettingsCommand, type GroupSpeech, type GroupStore, type GroupUpdate } from './group-store.ts';

const ROUND_CALLS = 32;
const IDLE_RELAY_LIMIT = 6;
const ROOM_STEP_GAP_MS = 30_000;
const TEAM_TOOL = /^(?:mcp__threadbear__|(?:list_bots|message_bot|call_group_members|post_to_group|end_turn|ask_user|ask_secret)$)/;
const PRIVATE_TOOL = /^(?:mcp__threadbear__)?(?:end_turn|ask_user|ask_secret)$|^(?:AskUserQuestion|request_user_input)$/;
type Options = {
  runner: Runner; store: GroupStore; owns: () => boolean; otherActive?: () => number;
  narrow?: (id: string, cap: PermissionMode) => void;
  tasks?: (id: string, roundId?: string) => SavedTask[];
  stopTasks?: (id: string, threads?: readonly string[]) => Promise<boolean>;
  // The runtime must verify supervisor support and protect the durable format
  // before returning. A missing hook keeps legacy admission semantics.
  protectExtraDelegation?: (kept?: true) => void;
  // The primary Bridge enables speech only after checking ownership and the
  // supervisor/transfer format that preserves our saved receipts.
  protectStepSpeech?: () => void;
  protectReading?: () => void;
  onStepSpeech?: (threadId: string) => void;
  onReviewState?: (groupId: string, settledThrough?: number) => void;
  beforeArchive?: (groupId: string) => void;
};

function live(slot: GroupCall): boolean {
  return slot.status === 'speaking' || slot.status === 'waiting';
}

function finishedResult(row: GroupEvent | undefined): row is GroupEvent & { result: KeptResult } {
  return !!row?.result && ((row.kind === 'result' && (row.outcome === 'done' || row.outcome === 'step')) ||
    (row.kind === 'task-result' && row.outcome === 'completed'));
}

// Match GroupThreads' speech writer without opening its writable Thread log.
// If the writer's transformation changes, the kept fingerprint fails closed.
function exactSpeechLine(text: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = text.replace(/[<＜]tool_call[>＞][\s\S]*?(?:[<＜]\/tool_call[>＞]|$)/g, '')
    .replace(/[<＜]function=[\w.-]+[>＞][\s\S]*?(?:[<＜]\/function[>＞]|$)/g, '')
    .replace(/[<＜](?:\/(?:parameter|function|tool_call)|parameter=[\w.-]+)[>＞]\s*/g, '')
    .replace(new RegExp(`^\\s*\\**${escaped}\\**\\s*[:：]\\s*`), '').trim();
  return /^\s*[[【(（]\s*pass\s*[\]】)）]|^\s*pass\s*[.。!！]?\s*$/i.test(line) ? '' : line;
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
  private readonly protectExtraDelegation?: Options['protectExtraDelegation'];
  private readonly protectStepSpeech?: Options['protectStepSpeech'];
  private readonly protectReading?: Options['protectReading'];
  private readonly onStepSpeech?: Options['onStepSpeech'];
  private readonly onReviewState?: Options['onReviewState'];
  private readonly beforeArchive?: Options['beforeArchive'];
  private readonly stepTimers = new Map<string, { due: number; timer: TimerHandle }>();

  constructor({ runner, store, owns, otherActive = () => 0, narrow, tasks = () => [], stopTasks, protectExtraDelegation,
    protectStepSpeech, onStepSpeech, protectReading, onReviewState, beforeArchive }: Options) {
    this.runner = runner;
    this.store = store;
    this.threads = new GroupThreads(runner, store);
    this.owns = owns;
    this.otherActive = otherActive;
    this.narrow = narrow;
    this.groupTasks = tasks;
    this.stopTasks = stopTasks;
    this.protectExtraDelegation = protectExtraDelegation;
    this.protectStepSpeech = protectStepSpeech;
    this.onStepSpeech = onStepSpeech;
    this.protectReading = protectReading;
    this.onReviewState = onReviewState;
    this.beforeArchive = beforeArchive;
  }

  create(draft: GroupDraft, operationId?: string) {
    return this.store.create(draft, operationId, this.runner.isoNow(),
      groupId => this.runner.notify({ method: 'bots.groups.activity', params: { groupId } }));
  }

  update(id: string, revision: number, draft: GroupUpdate) {
    return this.store.writeAfterHistoryRevoked(() => {
      const old = this.store.get(id);
      return this.afterUpdate(id, old, this.store.update(id, revision, draft));
    });
  }

  private async afterUpdate(id: string, old: GroupBook, profile: Group) {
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

  updateSettings(id: string, command: GroupSettingsCommand, binding: GroupSettingsBinding) {
    return this.store.writeAfterHistoryRevoked(() => {
      const result = this.store.updateSettings(id, command, binding);
      if (result.status !== 'saved' || result.replayed) return result;
      // Same recovery as update(). These settings do not remove members or lower
      // a ceiling, so there are no Threads or tasks to stop or narrow here.
      try { this.recover(); }
      catch { return { ...result, recoveryFailed: true as const }; }
      return result;
    });
  }

  post(id: string, operationId: string, text: string, scheduled?: GroupSchedule, reviewLanguage?: GroupReviewLanguage) {
    const post = this.store.post(id, operationId, text, this.runner.isoNow(), scheduled, this.protectReading,
      scheduled ? undefined : () => this.runner.notify({ method: 'bots.groups.activity', params: { groupId: id } }), reviewLanguage);
    this.recover();
    return post;
  }

  withdraw(id: string, scheduleId: string, cause: 'deleted' | 'paused'): void {
    const book = this.store.get(id);
    const queued = book.posts.filter(post => post.schedule?.id === scheduleId);
    const round = book.round?.schedule?.id === scheduleId ? book.round : undefined;
    const waiting = round?.slots.filter(slot => slot.status === 'waiting' && !slot.batchKey && !slot.summary) ?? [];
    // A retry may find a stopped or completed round after the Group save
    // succeeded and writing a member queue receipt failed. Recheck queues
    // by the Group and schedule, even when that round is no longer current.
    const memberThreads = new Map<string, Set<string>>();
    for (const { threadId } of Object.values(book.threads)) {
      const st = this.runner.threads.get(threadId);
      const calls = st?.rec.queue.flatMap(input => {
        const group = input.botInput?.group;
        return input.scheduleId === scheduleId && group?.groupId === id ? [group.callId] : [];
      });
      if (calls?.length) memberThreads.set(threadId, new Set(calls));
    }
    const held = round?.slots.filter(slot => slot.status === 'speaking' && slot.threadId &&
      memberThreads.get(slot.threadId)?.has(slot.callId)) ?? [];
    if (!queued.length && !waiting.length && !held.length && !memberThreads.size) return;
    const ids = new Set([...waiting, ...held].map(slot => slot.callId));
    if (queued.length || ids.size) this.store.change(id, next => {
      next.posts = next.posts.filter(post => post.schedule?.id !== scheduleId);
      for (const slot of next.round?.slots ?? []) if (ids.has(slot.callId)) slot.status = 'stopped';
      this.store.append(next, 'schedule-withdrawn', this.runner.isoNow(), { scheduleId, roundId: round?.id });
    });
    for (const threadId of memberThreads.keys()) this.runner.dropScheduled(threadId, scheduleId, cause);
    this.recover();
  }

  read(id: string, from?: number, to?: number, localTaskDetails = false) {
    const book = this.store.get(id);
    return {
      group: book.group, frozen: book.frozen, round: book.round && {
        ...book.round, slots: book.round.slots.map(({ reading: _reading, ...slot }) => slot),
      },
      queued: book.posts.length, threads: book.threads,
      tasks: book.round ? this.groupTasks(id, book.round.id).map(task => ({
        id: task.id, threadId: task.threadId, callId: task.group?.callId, status: task.state.status,
        title: !localTaskDetails && (task.localGroupFolder || task.localGroupTask) ? 'Group Task' : task.title,
      })) : [],
      events: range(book.events, from ?? Math.max(1, (book.events.at(-1)?.seq ?? 1) - 99), to)
        .filter(event => event.kind !== 'group-created'),
    };
  }

  find(id: string, query: string, before?: number) {
    const { events } = this.store.get(id);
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

  // Internal only. An eventual paired caller must separately prove current
  // workspace/route authority and scrub/bound the verified body before delivery.
  readExactReply(groupId: string, eventId: string, seq: number): { text: string; whole: true } | undefined {
    if (!this.owns() || this.runner.draining || !eventId || !Number.isSafeInteger(seq) || seq < 1) return;
    try {
      const book = this.store.get(groupId);
      if (book.group.id !== groupId || book.group.archivedAt) return;
      const rows = book.events.filter(row => row.id === eventId || row.seq === seq);
      const [row] = rows;
      if (rows.length !== 1 || row.id !== eventId || row.seq !== seq) return;
      // A Group task needs its own exact journal, originating call and work
      // turn proof. The row + Thread task link alone are not that proof.
      if (!(row.kind === 'result' && (row.outcome === 'done' || row.outcome === 'step') ||
          row.kind === 'summary' && row.outcome === 'done') || row.taskId !== undefined) return;
      return this.exactParticipantReply(book, row);
    } catch {
      // Invalid book, missing/corrupt record or unreadable evidence. Do not
      // try another log or return the saved preview as the whole reply.
      return undefined;
    }
  }

  private exactParticipantReply(book: GroupBook, row: GroupEvent): { text: string; whole: true } | undefined {
    const { memberId, callId, roundId, threadId } = row;
    if (typeof memberId !== 'string' || typeof callId !== 'string' || !callId ||
        typeof roundId !== 'string' || !roundId || typeof threadId !== 'string' || !this.store.member(book.group, memberId)) return;
    const saved = book.threads[memberId];
    const result = row.result as SpeechResult | undefined;
    if (saved?.threadId !== threadId || result?.source?.threadId !== threadId ||
        typeof result.text !== 'string' || !result.text || row.text !== result.text) return;
    const turnId = this.threads.messageId(callId);
    if (book.round?.id === roundId) {
      const calls = book.round.slots.filter(slot => slot.callId === callId);
      const [call] = calls;
      if (calls.length !== 1 || call.id !== memberId || call.threadId !== threadId || call.turnId !== turnId ||
          Boolean(call.summary) !== (row.kind === 'summary')) return;
    }

    const state = this.runner.threads.get(threadId);
    const matches = (rec: ThreadRecord | undefined): rec is ThreadRecord => {
      const link = rec?.botLink;
      return !!rec && rec.id === threadId && !rec.copied && !rec.archivedAt && !rec.privateBotId && !rec.moved &&
        link?.groupId === book.group.id && link.botId === memberId && link.conversationId === saved.id && link.taskId === undefined;
    };
    if (!state || state.rt.deleted || state.rt.closing || state.rt.editing || state.rt.moving ||
        !matches(state.rec) || this.runner.privateBotOf(threadId)) return;
    const record = this.runner.store.load(threadId);
    if (!matches(record)) return;
    const excluded = (seq: number) => cutOut(state.rec, seq) || cutOut(record, seq);

    const { speech, source } = result;
    // Short speech aggregates don't store their complete sequence list. Do
    // not reconstruct them by guessing which part(s) the writer used.
    if (speech === undefined && (row.outcome === 'step' || row.posted !== undefined)) return;
    if (speech !== undefined && (!speech || typeof speech.name !== 'string' || !Array.isArray(speech.seqs))) return;
    const seqs = speech?.seqs ?? [source.seq];
    if (!seqs.length || seqs[0] !== source.seq || seqs.some((seq, i) =>
      !Number.isSafeInteger(seq) || seq < 1 || (i > 0 && seq <= seqs[i - 1]) || excluded(seq))) return;

    // Same local Thread, fresh read-only view: unlike log() this cannot
    // truncate a torn append and never uses another Runner's Thread evidence.
    const log = this.runner.store.peerLog(threadId);
    const through = log.lastSeq;
    const events = log.read(1, through);
    if (events.length !== through || events.some((event, i) => event?.seq !== i + 1 || event.threadId !== threadId)) return;
    const inputs = events.filter(event => event.type === 'user.message' && (event.turnId === turnId ||
      event.botInput?.id === turnId || event.botInput?.group?.callId === callId));
    const [input] = inputs;
    if (inputs.length !== 1 || input.type !== 'user.message' || input.turnId !== turnId || input.sentAs || excluded(input.seq) ||
        state.rec.interruptedMessages?.includes(input.seq) || record.interruptedMessages?.includes(input.seq)) return;
    const ref = input.botInput;
    if (ref?.id !== turnId || ref.conversationId !== saved.id || ref.source?.kind !== 'runner' ||
        ref.group?.groupId !== book.group.id || ref.group.roundId !== roundId || ref.group.callId !== callId) return;
    // A user.message is written before dispatch. Require one successful
    // completion of this exact turn; an unsettled or ambiguously retried step
    // can still be shown as a saved Group line but isn't a verified whole body.
    const ends = events.filter(event => event.type === 'turn.completed' && event.turnId === turnId);
    const [end] = ends;
    if (ends.length !== 1 || end.type !== 'turn.completed' || end.outcome !== 'completed' || end.needs === 'you' ||
        end.groupFolderHeld || (end.botInputDelivery !== undefined && end.botInputDelivery !== 'acknowledged') || excluded(end.seq)) return;

    const parts: string[] = [];
    for (const seq of seqs) {
      const event = events[seq - 1];
      if (seq <= input.seq || seq >= end.seq || event?.type !== 'assistant.text' || event.turnId !== turnId ||
          typeof event.text !== 'string' || typeof event.itemId !== 'string' || !event.itemId || event.itemId.includes('/') ||
          event.summary || (!speech && event.narration)) return;
      const text = speech ? exactSpeechLine(event.text, speech.name) : event.text;
      if (text) parts.push(text);
    }
    const text = parts.join('\n\n');
    if (!text.trim() || !text.isWellFormed()) return;
    const kept = keepResult(source, text);
    if (kept.text !== result.text || kept.length !== result.length || kept.hash !== result.hash) return;
    return { text, whole: true };
  }

  reviewInput(id: string, since: number | undefined, redact: (text: string) => string) {
    if (!this.owns()) return undefined;
    const book = this.store.get(id);
    const input = this.reviewInputFromBook(book, since, redact);
    if (!input) return undefined;
    const keeperChange = this.store.currentReviewKeeperChange(book, this.store.workspaceIdentity());
    return { ...input, keeperChange };
  }

  reviewInputFromBook(book: GroupBook, since: number | undefined, redact: (text: string) => string, savedThrough?: number) {
    if (!this.owns()) return undefined;
    const { group } = book;
    const events = savedThrough === undefined ? book.events : book.events.filter(row => row.seq <= savedThrough);
    if (savedThrough === undefined ? !this.reviewReady(book) :
        book.frozen || group.archivedAt || events.at(-1)?.seq !== savedThrough || !events.some(isOwnerGroupPost)) return undefined;
    const keeper = this.store.reviewKeeper(group);
    if (!keeper) return undefined;
    const ownerPostIds = new Set<string>();
    const ownerPosts: { id: string; seq: number; text: string }[] = [];
    const replies = new Map<string, VerifiedGroupReviewReply>();
    for (const row of events) {
      if (isOwnerGroupPost(row) && typeof row.text === 'string') {
        ownerPostIds.add(row.id);
        const text = groupReviewOwnerText(row.text, redact);
        if (text) ownerPosts.push({ id: row.id, seq: row.seq, text });
      }
      if (finishedResult(row) || (row.kind === 'summary' && row.outcome === 'done' && row.result)) {
        const reply = this.reviewReply(book, row);
        if (reply) replies.set(row.id, reply);
      }
    }
    const members = group.memberIds.flatMap(memberId => {
      const member = this.store.member(group, memberId);
      return member ? [`${member.name}${member.id === group.adminId ? ' (admin)' : ''}`] : [];
    });
    let contiguousThrough = since ?? 0;
    for (const row of events) {
      if (row.seq <= contiguousThrough) continue;
      if (row.seq !== contiguousThrough + 1) break;
      contiguousThrough = row.seq;
    }
    return { group, keeper, members, ownerPosts, contiguousThrough, settledThrough: events.at(-1)?.seq ?? 0,
      input: selectGroupReviewInput({ groupName: group.title, rows: events, since, ownerPostIds, replies, redact }) };
  }

  private reviewReady({ group, events, frozen, posts, round }: GroupBook): boolean {
    return !frozen && !group.archivedAt && !posts.length && (!round || round.status === 'done') &&
      events.some(isOwnerGroupPost);
  }

  reviewStatus(groupId: string): number | undefined {
    if (!this.owns()) return undefined;
    const book = this.store.get(groupId);
    return this.reviewReady(book) ? book.events.at(-1)?.seq : undefined;
  }

  private reviewReply(book: GroupBook, row: GroupEvent): VerifiedGroupReviewReply | undefined {
    const result = row.result as SpeechResult | undefined;
    if (!result?.source || typeof result.text !== 'string' || row.threadId !== result.source.threadId || typeof row.memberId !== 'string') return;
    const member = this.store.member(book.group, row.memberId);
    const state = this.runner.threads.get(result.source.threadId);
    const link = state?.rec.botLink;
    if (!member || !state || state.rt.deleted || state.rec.copied || state.rec.privateBotId || !link ||
        link.groupId !== book.group.id || link.botId !== member.id) return;
    if (row.kind === 'task-result') {
      if (!link.taskId || link.taskId !== row.taskId) return;
    } else {
      const reserved = book.threads[member.id];
      if (link.taskId || reserved?.threadId !== row.threadId || reserved.id !== link.conversationId) return;
    }
    const seqs = result.speech?.seqs ?? [result.source.seq];
    const log = this.runner.store.log(result.source.threadId);
    if ((result.speech && typeof result.speech.name !== 'string') || !Array.isArray(seqs) ||
        !seqs.length || seqs[0] !== result.source.seq ||
        seqs.some(seq => !Number.isSafeInteger(seq) || seq < 1 || cutOut(state.rec, seq) ||
          log.read(seq, seq)[0]?.type !== 'assistant.text')) return;
    return { name: member.name, result: this.threads.result(result) };
  }

  resume(id: string, localTaskDetails = false) {
    this.store.change(id, book => {
      if (book.group.archivedAt) throw new Error('This Group is archived.');
      book.frozen = false;
    });
    this.recover();
    return this.read(id, undefined, undefined, localTaskDetails);
  }

  archive(id: string, revision: number) {
    return this.store.writeAfterHistoryRevoked(() => {
      this.beforeArchive?.(id);
      return this.stopBook(this.store.freeze(id, this.runner.isoNow(), revision));
    });
  }

  stop(id: string) {
    return this.stopBook(this.store.freeze(id, this.runner.isoNow()));
  }

  private async stopBook(book: GroupBook) {
    this.onReviewState?.(book.group.id);
    const stopped = this.stopThreads(book.group.id, Object.values(book.threads).map(link => link.threadId));
    const tasksStopped = await this.stopTasks?.(book.group.id) !== false;
    return { group: book.group, stopped, tasksStopped };
  }

  taskOrigin(rec: ThreadRecord): GroupInput | undefined {
    const groupId = rec.botLink?.groupId;
    const current = groupId && this.threads.speaking(rec.id, groupId);
    if (!current || current.slot.summary || !current.book.round) return undefined;
    return { groupId: current.book.group.id, roundId: current.book.round.id, callId: current.slot.callId };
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
        if (child) this.batchOfSlot(next, child)?.results.push(row.seq);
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

  // DS-Bot showSteps/roomStepText: the latest completed text might still be the
  // final reply. A later text or tool boundary turns it into a step. Only the
  // local Bridge's ordered, post-append notifications may enter this method.
  recordStepSpeech(ref: StepSpeechEvent): boolean {
    if (!this.owns() || !this.protectStepSpeech) return false;
    const live = this.threads.speechEvent(ref);
    if (!live || live.slot.summary || live.event.seq <= (live.book.stepSpeech?.[live.slot.callId]?.through ?? 0)) return false;
    const { slot, event } = live;
    if (event.type === 'assistant.text' && (event.summary || live.blocked || live.book.stepSpeech?.[slot.callId]?.seen.includes(event.itemId))) return false;
    this.protectStepSpeech();
    const changed = this.store.change(ref.groupId, book => {
      book.stepSpeechUsed = true;
      const speech = (book.stepSpeech ??= {})[slot.callId] ??= {
        through: event.seq, held: [], seen: [], called: [], posted: [], worked: false,
      };
      speech.through = event.seq;
      if (event.type === 'approval.requested') return false;
      if (event.type === 'question.requested' || event.type === 'secret.requested') {
        delete speech.candidate;
        return false;
      }
      if (event.type === 'tool.call' && PRIVATE_TOOL.test(event.name)) return false;
      if (event.type === 'tool.call' && !TEAM_TOOL.test(event.name)) {
        speech.worked = true;
        book.idleRelays = 0;
      }
      const prior = speech.candidate === undefined ? undefined : this.threads.speechItem(slot, speech.candidate);
      if (event.type === 'tool.call' && live.blocked) return false;
      const step = prior && !prior.final && (event.type === 'tool.call' || prior.itemId !== event.itemId) ? prior : undefined;
      if (step) {
        speech.seen.push(step.itemId);
        delete speech.candidate;
      }
      if (event.type === 'assistant.text') speech.candidate = event.seq;
      if (!step) return false;
      const text = this.threads.speechText(slot, [step.seq]);
      if (!text) return false;
      const named = this.speechTargets(book, slot, text).length > 0;
      if (!named && speech.lastLine !== undefined && text === this.threads.speechText(slot, [speech.lastLine])) return false;
      speech.lastLine = step.seq;
      speech.held.push(step.seq);
      const now = this.runner.clock.now();
      return speech.lastAt === undefined || named || now >= speech.lastAt + ROOM_STEP_GAP_MS
        ? this.flushStepSpeech(book, slot, speech) : false;
    });
    this.armStepSpeech(ref.groupId, slot);
    if (changed) this.onStepSpeech?.(ref.threadId);
    return changed;
  }

  stopStepSpeech(): void {
    for (const { timer } of this.stepTimers.values()) timer.cancel();
    this.stepTimers.clear();
  }

  recordInputAccepted(groupId: string, threadId: string, inputId: string): boolean {
    return this.owns() && !!this.protectReading && this.threads.recordInputReceipt(groupId, threadId, inputId, this.protectReading);
  }

  private recoverReading(book: GroupBook, slot: GroupCall): void {
    if (!this.protectReading) return;
    const confirmed = this.threads.inputReceipt(book, slot);
    if (!confirmed) return;
    const seen = book.seen?.[slot.id];
    if (seen?.threadId === confirmed.threadId && seen.sessionId === confirmed.sessionId && seen.through >= confirmed.through) return;
    this.protectReading();
    this.store.change(book.group.id, current => {
      (current.seen ??= {})[slot.id] = confirmed;
    });
  }

  private armStepSpeech(groupId: string, slot: GroupCall): void {
    const old = this.stepTimers.get(slot.callId);
    const speech = this.store.get(groupId).stepSpeech?.[slot.callId];
    const due = speech?.held.length && speech.lastAt !== undefined ? speech.lastAt + ROOM_STEP_GAP_MS : undefined;
    if (due !== undefined && old?.due === due) return;
    old?.timer.cancel();
    this.stepTimers.delete(slot.callId);
    if (due === undefined || !slot.threadId || !this.protectStepSpeech) return;
    const threadId = slot.threadId;
    const timer = this.runner.clock.setTimeout(() => {
      this.stepTimers.delete(slot.callId);
      if (!this.owns()) return;
      try {
        const live = this.threads.speaking(threadId, groupId);
        if (!live || live.blocked || live.slot.callId !== slot.callId) return;
        this.protectStepSpeech?.();
        const changed = this.store.change(groupId, book => {
          const speech = book.stepSpeech?.[slot.callId];
          return !!speech && this.flushStepSpeech(book, live.slot, speech);
        });
        if (changed) this.onStepSpeech?.(threadId);
      } catch {
        this.runner.notice('warning', 'A saved Group progress line could not be posted.');
      }
    }, Math.max(0, due - this.runner.clock.now()));
    this.stepTimers.set(slot.callId, { due, timer });
  }

  private flushStepSpeech(book: GroupBook, slot: GroupCall, speech: GroupSpeech): boolean {
    const result = this.threads.speechResult(slot, speech.held);
    if (!result) return false;
    const text = this.threads.result(result);
    if (!text.whole) return false;
    speech.lastPosted = speech.held;
    speech.held = [];
    speech.lastAt = this.runner.clock.now();
    // DS-Bot say: make the line visible and admit any calls in the same save.
    const row = this.store.append(book, 'result', this.runner.isoNow(), {
      roundId: book.round?.id, memberId: slot.id, callId: slot.callId, threadId: slot.threadId,
      text: result.text, result, outcome: 'step',
    });
    speech.posted.push(row.seq);
    this.routeStepSpeech(book, slot, text.text, speech);
    return true;
  }

  private speechTargets(book: GroupBook, slot: GroupCall, text: string,
    members = book.group.memberIds.flatMap(id => this.store.member(book.group, id) ?? [])): string[] {
    const canBroadcast = this.store.effectiveAdmin(book.group)?.id === slot.id;
    return [...new Set(groupMentions(text, members).flatMap(span => 'bot' in span ? [span.bot.id] :
      canBroadcast ? members.map(member => member.id) : []))].filter(id => id !== slot.id);
  }

  // DS-Bot callFrom: an ordinary mention uses a round slot, not the explicit
  // delegation receipt/summary mechanism. Keep the existing admission caps.
  private routeStepSpeech(book: GroupBook, slot: GroupCall, text: string, speech: GroupSpeech): void {
    const round = book.round!;
    if (slot.summary || round.status !== 'running') return;
    const targets = this.speechTargets(book, slot, text);
    const called = new Set(speech.called);
    for (const batch of book.batches.filter(batch => batch.origin === slot.callId)) {
      const row = book.events.find(row => row.kind === 'batch' && row.batchId === batch.key);
      if (Array.isArray(row?.memberIds)) for (const id of row.memberIds) if (typeof id === 'string') called.add(id);
    }
    const members = book.group.memberIds.flatMap(id => this.store.member(book.group, id) ?? []);
    const prior = book.events.filter(row => row.kind === 'result' && row.memberId === slot.id && row.roundId === round.id)
      .slice(0, -1).flatMap(row => typeof row.text === 'string' ? [normalizeRelayBody(row.text, members)] : []);
    const idle = !speech.worked && slot.by !== undefined && isIdleRelayText(text, members, prior);
    book.idleRelays = idle ? book.idleRelays + 1 : speech.worked || slot.by !== undefined ? 0 : book.idleRelays;
    const pending = targets.filter(id => !called.has(id));
    if (!pending.length) return;
    speech.called.push(...pending);
    try {
      if (idle && book.idleRelays >= IDLE_RELAY_LIMIT) throw new Error('Write a message to continue after repeated acknowledgements.');
      const ancestors = this.callAncestors(book, slot);
      if (ancestors.size >= 4 || pending.some(id => ancestors.has(id))) throw new Error('This Group call exceeds its delegation limit.');
      const peers = pending.flatMap(id => this.store.member(book.group, id) ?? []);
      const proposed = structuredClone(round);
      const calls = callIn(proposed, peers, `${slot.name} mentioned you`, slot.id);
      const owed = book.batches.filter(batch => !batch.summary && (batch.pending.length || batch.results.length)).length;
      if (proposed.slots.length + owed > ROUND_CALLS) throw new Error('This Group call exceeds its delegation limit.');
      round.slots = proposed.slots;
      round.batches = proposed.batches;
      for (const call of calls) (book.stepOrigins ??= {})[call.callId] = slot.callId;
    } catch (error) {
      this.store.append(book, 'notice', this.runner.isoNow(), {
        roundId: round.id, callId: slot.callId, text: error instanceof Error ? error.message : 'The Group could not call its members.',
      });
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

  private delegateFrom(record: ThreadRecord, turnId: string, operationId: string, to: string[], note: string, kept?: true) {
    if (!this.owns()) throw new RpcError(ErrorCode.busy, 'Wait for the primary Runner to take the Group.');
    const book = this.threads.check(record);
    const { group, round, frozen } = book;
    const origin = round?.slots.find(slot => slot.status === 'speaking' && slot.threadId === record.id && slot.turnId === turnId);
    if (frozen || !origin || origin.summary || round?.status !== 'running') throw new Error('This Group call cannot delegate.');
    const targets = [...new Set(to)];
    const known = book.batches.find(batch => batch.origin === origin.callId && batch.operationId === operationId);
    if (known) {
      const prior = book.events.find(row => row.kind === 'batch' && row.batchId === known.key);
      if (known.note !== note || JSON.stringify(prior?.memberIds) !== JSON.stringify(targets)) throw new Error('That operation already names different Group work.');
      return { key: known.key, count: targets.length };
    }
    const accepted = this.store.change(group.id, next => this.register(next, origin, operationId, targets, note, kept), kept);
    // A kept turn can leave a durable batch, but cannot start other work
    // while the primary is still taking the execution Threads.
    if (!kept) this.recover();
    return accepted;
  }

  private register(book: GroupBook, origin: GroupCall, operationId: string, to: string[], note: string, kept?: true) {
    const current = book.round!;
    const targets = [...new Set(to)];
    const extra = book.batches.some(batch => batch.origin === origin.callId);
    if (extra && !this.protectExtraDelegation) throw new Error('Call all the members for this work together.');
    const ancestors = this.callAncestors(book, origin);
    if (ancestors.size >= 4 || targets.some(id => ancestors.has(id)) || book.batches.length >= ROUND_CALLS) {
      throw new Error('This Group call exceeds its delegation limit.');
    }
    const peers = targets.flatMap(id => this.store.member(book.group, id) ?? []);
    if (!targets.length || peers.length !== targets.length) throw new Error('Choose active members of this Group.');

    // Prepare both the reservations and the batch changes before touching the
    // book. A failed admission must not leak into a saved final-mention notice.
    const round = structuredClone(current);
    const batches = structuredClone(book.batches);
    const key = randomUUID();
    const calls = callIn(round, peers, note, origin.id, { batchKey: key, replaceDelegation: !!this.protectExtraDelegation });
    const replaced = calls.some(call => current.slots.some(slot => slot.callId === call.callId && slot.batchKey !== undefined));
    const next: GroupBatch = { key, by: origin.id, origin: origin.callId, operationId, note,
      pending: calls.map(slot => slot.callId), doneIds: [], results: [] };
    let tookOver = false;
    if (this.protectExtraDelegation) {
      for (const peer of peers) {
        // DS-Bot registerBatch: an overlapping callee moves to the newest
        // batch of this caller; only an emptied batch donates finished work.
        const previous = batches.find(batch => !batch.summary && batch.by === origin.id &&
          batch.pending.some(id => current.slots.some(slot => slot.callId === id && slot.id === peer.id && live(slot))));
        if (!previous) continue;
        tookOver = true;
        previous.pending = previous.pending.filter(id => current.slots.some(slot => slot.callId === id && slot.id !== peer.id && live(slot)));
        if (!previous.pending.length) {
          next.doneIds.push(...previous.doneIds);
          next.results.push(...previous.results);
          // Keep the receipt and ancestry, not a second obligation to wake.
          previous.doneIds = [];
          previous.results = [];
        }
      }
    }
    const owed = batches.filter(batch => !batch.summary && (batch.pending.length || batch.results.length)).length;
    if (round.slots.length + owed + 1 > ROUND_CALLS) throw new Error('This Group call exceeds its delegation limit.');
    if ((extra || tookOver || replaced) && this.protectExtraDelegation) {
      this.protectExtraDelegation(kept);
      book.extraDelegation = true;
    }
    batches.push(next);
    book.round = round;
    book.batches = batches;
    this.store.append(book, 'batch', this.runner.isoNow(), { roundId: round.id, batchId: key, memberIds: targets });
    return { key, count: calls.length };
  }

  private callAncestors(book: GroupBook, origin: GroupCall): Set<string> {
    const ancestors = new Set([origin.id]);
    const parentOf = (slot: GroupCall) => slot.batchKey ? book.batches.find(batch => batch.key === slot.batchKey)?.origin
      : book.stepOrigins?.[slot.callId];
    let parent = parentOf(origin);
    while (parent && ancestors.size < 4) {
      const caller = book.round?.slots.find(slot => slot.callId === parent);
      if (!caller || ancestors.has(caller.id)) throw new Error('This Group call has a cycle.');
      ancestors.add(caller.id);
      parent = parentOf(caller);
    }
    return ancestors;
  }

  private batchOfSlot(book: GroupBook, slot: GroupCall): GroupBatch | undefined {
    if (!slot.batchKey) return undefined;
    const own = book.batches.find(batch => batch.key === slot.batchKey);
    // DS-Bot batchOfSlot: a still-open original batch keeps results. When
    // takeover emptied it, the older speaking turn can settle the new batch
    // for this member and caller, ahead of the follow-up delivery.
    if (own?.pending.length && !own.summary) return own;
    return book.batches.find(batch => batch.by === slot.by && !batch.summary && batch.pending.some(id =>
      book.round?.slots.some(call => call.callId === id && call.id === slot.id && live(call))));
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
      if (this.onReviewState) this.onReviewState(group.id, this.reviewStatus(group.id));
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
      this.recoverReading(book, slot);
      const pendingTask = this.groupTasks(id, book.round.id).some(task => task.group?.callId === slot.callId &&
        (!('outcome' in task.state) || (task.state.reply && !task.state.reply.sent)));
      if (pendingTask) continue;
      const proof = this.threads.read(slot);
      if (proof.kind === 'done' || proof.kind === 'failed') this.complete(id, slot, proof);
      else if (book.stepSpeech?.[slot.callId] && slot.threadId && this.threads.speaking(slot.threadId, id)?.blocked === false) {
        this.armStepSpeech(id, slot);
      }
    }
    this.advance(id);
  }

  private complete(id: string, slot: GroupCall, outcome: { kind: 'done'; result?: KeptResult; worked: boolean } | { kind: 'failed'; reason: string }): void {
    this.store.change(id, book => {
      const round = book.round!;
      const current = round.slots.find(call => call.callId === slot.callId);
      if (!current || current.status !== 'speaking' || book.frozen) return;
      const speech = book.stepSpeech?.[current.callId];
      if (speech) {
        if (!this.protectStepSpeech) throw new Error('Group speech needs an updated Runner supervisor.');
        this.protectStepSpeech();
        delete book.stepSpeech?.[current.callId];
        if (!Object.keys(book.stepSpeech ?? {}).length) delete book.stepSpeech;
      }
      current.status = outcome.kind;
      const result = outcome.kind !== 'done' ? undefined : speech && !current.summary
        ? this.finishStepSpeech(current, speech) : outcome.result;
      const posted = outcome.kind === 'done' && (result !== undefined || speech?.lastPosted !== undefined);
      if (outcome.kind === 'done' && result && !current.summary && !speech) this.callMentioned(book, current, result, outcome.worked);
      const row = this.store.append(book, current.summary ? 'summary' : 'result', this.runner.isoNow(), {
        roundId: round.id, memberId: current.id, callId: current.callId, threadId: current.threadId,
        text: outcome.kind === 'failed' ? outcome.reason : result?.text, result, outcome: outcome.kind,
        ...(speech && { posted }),
      });
      if (speech && outcome.kind === 'done' && result) {
        const text = this.threads.result(result);
        if (text.whole) this.routeStepSpeech(book, current, text.text, speech);
      }
      const batch = this.batchOfSlot(book, current);
      if (batch) {
        batch.pending = batch.pending.filter(id => !round.slots.some(call => call.callId === id && call.id === current.id));
        batch.doneIds.push(current.id);
        if (outcome.kind === 'done') batch.results.push(...speech?.posted ?? []);
        if (result) batch.results.push(row.seq);
      }
    });
    this.stepTimers.get(slot.callId)?.timer.cancel();
    this.stepTimers.delete(slot.callId);
  }

  private finishStepSpeech(slot: GroupCall, speech: GroupSpeech) {
    const seq = speech.candidate;
    const final = seq === undefined ? undefined : this.threads.speechItem(slot, seq);
    const closing = final && !final.narration ? this.threads.speechText(slot, [final.seq]) : undefined;
    const repeated = closing && (
      (speech.lastLine !== undefined && closing === this.threads.speechText(slot, [speech.lastLine])) ||
      (!speech.held.length && speech.lastPosted && closing === this.threads.speechText(slot, speech.lastPosted))
    );
    return this.threads.speechResult(slot, closing && !repeated && final ? [...speech.held, final.seq] : speech.held);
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
    const targets = this.speechTargets(book, slot, text, members);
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
    const settled = book.batches.filter(batch => !batch.summary && batch.results.length && finished(batch.origin) &&
      batch.pending.every(finished) && this.store.member(book.group, batch.by));
    const results = settled.length ? new Set(book.events.filter(finishedResult).map(event => event.seq)) : undefined;
    const ready = settled.filter(batch => batch.results.some(seq => results?.has(seq)));
    const status = round.slots.some(slot => live(slot) && !slot.summary) ? 'running'
      : round.slots.some(live) || ready.length ? 'finalizing' : 'done';
    if (!ready.length && status === round.status) return false;
    this.store.change(id, next => {
      const saved = next.round!;
      // Save summary admission with the round. Replaying child results
      // after a restart cannot create a second summary call.
      for (const batch of ready) {
        const asker = this.store.member(next.group, batch.by);
        const slot = next.batches.find(row => row.key === batch.key);
        if (!asker || !slot) continue;
        // Like DS-Bot giveResults, combine work into a wake that was not
        // delivered yet. Only extra delegation may write shared summary IDs.
        if (next.batches.some(other => other.key !== batch.key && other.origin === batch.origin)) {
          const waiting = saved.slots.find(call => call.summary && call.id === asker.id && call.status === 'waiting');
          if (waiting) {
            slot.summary = waiting.callId;
            continue;
          }
        }
        if (saved.slots.length >= ROUND_CALLS) continue;
        const [summary] = callIn(saved, [asker], 'Summarize the finished Group work.', undefined, { summary: true });
        slot.summary = summary.callId;
      }
      saved.status = status;
    });
    return true;
  }

  private summaryInput(book: GroupBook, callId: string): string {
    const sequences = new Set(book.batches.filter(batch => batch.summary === callId).flatMap(batch => batch.results));
    // DS-Bot's finishedLines resolves each retained line once in sequence order.
    // The Group book keeps references, and the Thread log keeps the full reply.
    const lines = book.events.filter(row => sequences.has(row.seq)).filter(finishedResult).map(row => {
      const result = this.threads.result(row.result);
      const member = typeof row.memberId === 'string' && this.store.member(book.group, row.memberId);
      const body = result.whole ? result.text : `${result.text}\n\n[The full result is unavailable.]`;
      return `${member ? member.name : 'Former member'}: ${body}`;
    });
    if (!lines.length) throw new Error('This Group summary has no finished results.');
    return `Summarize the finished Group work.\n\n${lines.join('\n')}`;
  }

  private dispatch(id: string): boolean {
    this.store.startNext(id, this.protectReading);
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
      this.threads.take(book, slot, round.id, slot.summary ? this.summaryInput(book, slot.callId) : slot.note ?? '', this.protectReading);
    } catch {
      if (this.threads.read(slot).kind === 'new') this.complete(id, slot, { kind: 'failed', reason: 'The Runner could not start this Group call.' });
    }
  }
}

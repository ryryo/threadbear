// DS-Bot groupSessionFor, groups.js L828–861. The durable member reservation
// uses Threadbear's Thread, queue and event log instead of a DSH group Session.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
import { randomUUID } from 'node:crypto';
import { ceilingMode, lowerMode } from '../access.ts';
import type { BotInputRef, PersistedEvent } from '../protocol.ts';
import type { Runner } from '../runner.ts';
import type { ThreadRecord } from '../store.ts';
import { botThreadOptions } from './conversations.ts';
import { checkGroupFolderRoots, identifyGroupFolder, requireGroupFolder } from './group-folder.ts';
import { groupHistoryFor } from './group-history.ts';
import { keepResult, resultText, type KeptResult } from './handoff-result.ts';
import type { GroupCall } from './group-round.ts';
import type { GroupBook, GroupStore } from './group-store.ts';

export type GroupInput = NonNullable<BotInputRef['group']>;
type SpeechEventType = 'assistant.text' | 'tool.call' | 'approval.requested' | 'question.requested' | 'secret.requested';
export type StepSpeechEvent = Pick<GroupInput, 'groupId'> & { threadId: string; eventSeq: number; eventType: SpeechEventType };
type GroupText = Extract<PersistedEvent, { type: 'assistant.text' }>;
export type SpeechResult = KeptResult & { speech?: { name: string; seqs: number[] } };

// DS-Bot groups.js stripOwnName/isPass and turns.js stripWrittenCalls, adapted
// at the ThreadStore boundary. These are the Group's words, not tool arguments.
const TAG_OPEN = '[<＜]';
const TAG_CLOSE = '[>＞]';
const TOOL_CALL_TAG = `${TAG_OPEN}tool_call${TAG_CLOSE}`;
const FUNCTION_TAG = `${TAG_OPEN}function=[\\w.-]+${TAG_CLOSE}`;
const PARAMETER_TAG = `${TAG_OPEN}parameter=[\\w.-]+${TAG_CLOSE}`;
const CLOSING_TAG = `${TAG_OPEN}/(?:parameter|function|tool_call)${TAG_CLOSE}`;
const ownItem = (itemId?: string) => itemId !== undefined && itemId !== '' && !itemId.includes('/');

function cleanSpeech(text: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const line = text
    .replace(new RegExp(`${TOOL_CALL_TAG}[\\s\\S]*?(?:${TAG_OPEN}/tool_call${TAG_CLOSE}|$)`, 'g'), '')
    .replace(new RegExp(`${FUNCTION_TAG}[\\s\\S]*?(?:${TAG_OPEN}/function${TAG_CLOSE}|$)`, 'g'), '')
    .replace(new RegExp(`(?:${CLOSING_TAG}|${PARAMETER_TAG})\\s*`, 'g'), '')
    .replace(new RegExp(`^\\s*\\**${escaped}\\**\\s*[:：]\\s*`), '').trim();
  return /^\s*[[【(（]\s*pass\s*[\]】)）]|^\s*pass\s*[.。!！]?\s*$/i.test(line) ? '' : line;
}

type Proof =
  | { kind: 'new' | 'waiting' | 'unknown' }
  | { kind: 'done'; result?: KeptResult; worked: boolean }
  | { kind: 'failed'; reason: string };

export class GroupThreads {
  private readonly runner: Runner;
  private readonly groups: GroupStore;

  constructor(runner: Runner, groups: GroupStore) {
    this.runner = runner;
    this.groups = groups;
  }

  check(rec: ThreadRecord): GroupBook {
    const link = rec.botLink;
    if (!link?.groupId || rec.copied || rec.privateBotId) throw new Error('This is not a Group participant Thread.');
    const book = this.groups.get(link.groupId);
    const saved = book.threads[link.botId];
    if (book.group.archivedAt || saved?.threadId !== rec.id || saved.id !== link.conversationId || !this.groups.member(book.group, link.botId)) {
      throw new Error('This Thread no longer belongs to an active Group member.');
    }
    return book;
  }

  workFolder(rec: ThreadRecord, book = this.check(rec)): { cwd: string; identity: string } | undefined {
    if (!book.workFolderBinding && !book.localFolderUsed) return undefined;
    const owner = this.groups.workspaceIdentity();
    if (!book.workFolderBinding) {
      const member = this.groups.member(book.group, rec.botLink!.botId);
      const binding = identifyGroupFolder(member?.workFolder ?? this.runner.cfg.defaults.cwd, owner);
      this.runner.checkBotFolder(binding.canonicalPath);
      return { cwd: binding.canonicalPath, identity: JSON.stringify(binding) };
    }
    const folder = requireGroupFolder(book.workFolderBinding, owner);
    checkGroupFolderRoots(folder, this.runner.groupFolderProtectedRoots());
    this.runner.checkBotFolder(folder);
    return { cwd: folder, identity: JSON.stringify(book.workFolderBinding) };
  }

  taskWorkFolder(rec: ThreadRecord) {
    const book = this.check(rec);
    if (book.workFolderBinding) return this.workFolder(rec, book);
    if (!book.localFolderUsed) return undefined;
    const member = this.groups.member(book.group, rec.botLink!.botId);
    return { defaultCwd: member?.workFolder ?? this.runner.cfg.defaults.cwd };
  }

  speaking(threadId: string, groupId: string) {
    const st = this.runner.threads.get(threadId);
    const turn = st?.rt.turn;
    if (!st || !turn?.dispatched || !turn.botGroupAtAdapter ||
        turn.local || turn.auto || turn.foreignOutput || turn.interruptRequested ||
        st.rt.deleted || st.rt.closing || st.rt.moving || st.rec.moved || this.runner.draining ||
        st.rec.copied || st.rec.privateBotId || st.rec.botLink?.groupId !== groupId) return undefined;
    const { botId, conversationId } = st.rec.botLink;
    const book = this.groups.get(groupId);
    const { round } = book;
    const saved = book.threads[botId];
    const member = this.groups.member(book.group, botId);
    if (!round || (round.status !== 'running' && round.status !== 'finalizing') || book.frozen || book.group.archivedAt ||
        !member || saved?.threadId !== threadId || saved.id !== conversationId) return undefined;
    const slot = round.slots.find(slot => slot.status === 'speaking' && slot.id === botId &&
      slot.threadId === threadId && slot.turnId === turn.turnId);
    if (!slot || slot.turnId !== this.messageId(slot.callId)) return undefined;
    const inputSeq = turn.inputs?.get(turn.turnId);
    if (!inputSeq || turn.cancelledMessages?.has(turn.turnId)) return undefined;
    const log = this.runner.store.log(threadId);
    const input = log.read(inputSeq, inputSeq)[0];
    if (input?.type !== 'user.message' || input.seq !== inputSeq || input.threadId !== threadId || input.turnId !== turn.turnId ||
        input.botInput?.source.kind !== 'runner' || input.botInput.id !== turn.turnId || input.botInput.conversationId !== saved.id) return undefined;
    const ref = input.botInput.group;
    if (ref?.groupId !== groupId || ref.roundId !== round.id || ref.callId !== slot.callId) return undefined;
    return { book, slot, inputSeq, log, blocked: st.rt.approvals.size > 0 };
  }

  speechEvent(ref: StepSpeechEvent) {
    if (!Number.isSafeInteger(ref.eventSeq) || ref.eventSeq < 1) return undefined;
    const live = this.speaking(ref.threadId, ref.groupId);
    if (!live || ref.eventSeq <= live.inputSeq || ref.eventSeq > live.log.lastSeq) return undefined;
    const event = live.log.read(ref.eventSeq, ref.eventSeq)[0];
    if (event?.type !== ref.eventType || event.seq !== ref.eventSeq || event.threadId !== ref.threadId ||
        event.turnId !== live.slot.turnId) return undefined;
    if ((event.type === 'assistant.text' || event.type === 'tool.call') && !ownItem(event.itemId)) return undefined;
    return { ...live, event };
  }

  recordInputReceipt(groupId: string, threadId: string, inputId: string, protect: () => void): boolean {
    const live = this.speaking(threadId, groupId);
    const state = this.runner.threads.get(threadId);
    const sessionId = state?.rec.nativeSessionId;
    if (!live?.slot.reading || !state || !sessionId || live.slot.turnId !== inputId) return false;
    const previous = state.rec.botGroupReceipt;
    if (previous?.callId === live.slot.callId && previous.roundId === live.book.round?.id && previous.sessionId === sessionId) return true;
    protect();
    state.rec.botGroupReceipt = { groupId, roundId: live.book.round!.id, callId: live.slot.callId, inputSeq: live.inputSeq, sessionId };
    try {
      this.runner.store.save(state.rec);
    } catch (error) {
      state.rec.botGroupReceipt = previous;
      throw error;
    }
    return true;
  }

  inputReceipt(book: GroupBook, slot: GroupCall) {
    if (!slot.reading || !slot.threadId || !book.round || !this.groups.member(book.group, slot.id)) return undefined;
    const link = book.threads[slot.id];
    if (link?.threadId !== slot.threadId) return undefined;
    const record = this.runner.store.load(slot.threadId);
    const receipt = record?.botGroupReceipt;
    if (!record || !receipt || record.copied || record.privateBotId || record.botLink?.groupId !== book.group.id ||
        record.botLink.botId !== slot.id || record.botLink.conversationId !== link.id || record.nativeSessionId !== receipt.sessionId ||
        receipt.groupId !== book.group.id || receipt.roundId !== book.round.id || receipt.callId !== slot.callId ||
        !Number.isSafeInteger(receipt.inputSeq) || receipt.inputSeq < 1) return undefined;
    const input = this.runner.store.log(slot.threadId).read(receipt.inputSeq, receipt.inputSeq)[0];
    if (input?.type !== 'user.message' || input.threadId !== slot.threadId || input.turnId !== this.messageId(slot.callId) ||
        input.botInput?.source.kind !== 'runner' || input.botInput.id !== input.turnId || input.botInput.conversationId !== link.id ||
        input.botInput.group?.callId !== receipt.callId ||
        input.botInput.group.groupId !== receipt.groupId || input.botInput.group.roundId !== receipt.roundId) return undefined;
    return { threadId: slot.threadId, sessionId: receipt.sessionId, through: slot.reading.through };
  }

  speechItem(slot: GroupCall, seq: number): GroupText | undefined {
    if (!slot.threadId) return undefined;
    const event = this.runner.store.log(slot.threadId).read(seq, seq)[0];
    return event?.type === 'assistant.text' && event.seq === seq && event.threadId === slot.threadId &&
      event.turnId === slot.turnId && ownItem(event.itemId) ? event : undefined;
  }

  speechText(slot: GroupCall, seqs: number[]): string | undefined {
    const lines: string[] = [];
    for (const seq of seqs) {
      const item = this.speechItem(slot, seq);
      if (!item) return undefined;
      const line = cleanSpeech(item.text, slot.name);
      if (line) lines.push(line);
    }
    return lines.join('\n\n');
  }

  speechResult(slot: GroupCall, seqs: number[]): SpeechResult | undefined {
    const text = this.speechText(slot, seqs);
    if (!text || !slot.threadId) return undefined;
    const result: SpeechResult = keepResult({ threadId: slot.threadId, seq: seqs[0] }, text);
    if (result.length !== undefined) result.speech = { name: slot.name, seqs };
    return result;
  }

  reserve(groupId: string, slot: GroupCall): string {
    const book = this.groups.get(groupId);
    const current = book.round?.slots.find(call => call.callId === slot.callId && call.status === 'waiting');
    if (!current || book.frozen || !this.groups.member(book.group, current.id)) throw new Error('This Group call is no longer waiting for a member.');
    return this.groups.change(groupId, next => {
      const link = next.threads[slot.id] ??= { id: randomUUID(), threadId: randomUUID(), sessionId: randomUUID() };
      const reserved = next.round?.slots.find(call => call.callId === slot.callId && call.status === 'waiting');
      if (!reserved) throw new Error('This Group call changed before reservation.');
      reserved.threadId = link.threadId;
      reserved.turnId = this.messageId(slot.callId);
      reserved.status = 'speaking';
      return link.threadId;
    });
  }

  messageId(callId: string): string {
    return `bot-group:${callId}`;
  }

  private open(book: GroupBook, slot: GroupCall): ThreadRecord | undefined {
    const { runner, groups } = this;
    const link = book.threads[slot.id];
    const bot = groups.member(book.group, slot.id);
    if (!link || !bot || slot.threadId !== link.threadId || book.frozen || book.group.archivedAt) return undefined;
    const existing = runner.threads.get(link.threadId);
    if (existing) {
      this.check(existing.rec);
      return existing.rec;
    }
    // A draining Runner can still own a kept Thread. Never recreate its
    // record, nor read absence from this process as proof of no delivery.
    if (runner.store.load(link.threadId)) return undefined;
    const ceiling = lowerMode(book.group.ceiling, book.round?.schedule?.ceiling ?? 'full');
    const defaults = botThreadOptions(runner, bot, ceiling);
    const rec = runner.makeThread({ ...defaults, text: '', title: `${book.group.title} · ${bot.name}`, worktree: false }, {
      id: link.threadId, sessionId: link.sessionId,
      botLink: { botId: bot.id, groupId: book.group.id, conversationId: link.id },
    }).st.rec;
    this.check(rec);
    return rec;
  }

  take(book: GroupBook, slot: GroupCall, roundId: string, text: string, protectReading?: () => void): boolean {
    const rec = this.open(book, slot);
    if (!rec) return false;
    const bot = this.groups.member(book.group, slot.id);
    if (!bot) return false;
    const scheduled = book.round?.schedule;
    const savedLimit = lowerMode(book.group.ceiling, scheduled?.ceiling ?? 'full');
    const ceiling = ceilingMode(lowerMode(savedLimit, bot.permissionCeiling ?? 'full'));
    // As in DS-Bot's unseenLines, the member already has its own messages.
    const others = book.events.filter(row => row.roundId === roundId && row.memberId !== bot.id &&
      ['result', 'task-result'].includes(row.kind) && typeof row.text === 'string').slice(-12);
    const nearby = others.map(row => {
      const member = typeof row.memberId === 'string' && this.groups.member(book.group, row.memberId);
      return `${member ? member.name : 'Former member'}: ${String(row.text)}`;
    });
    let body = nearby.length && !slot.summary ? [
      text, '', 'Updates from the current Group call:', ...nearby,
    ].join('\n') : text;
    if (protectReading && !slot.summary) {
      const seen = book.seen?.[slot.id];
      const after = seen?.threadId === rec.id && seen.sessionId === rec.nativeSessionId ? seen.through : undefined;
      const reading = slot.reading ?? { through: book.events.at(-1)?.seq ?? 0, after };
      if (!slot.reading) {
        protectReading();
        this.groups.change(book.group.id, next => {
          const live = next.round?.slots.find(row => row.callId === slot.callId && row.status === 'speaking');
          if (!live || next.frozen || next.round?.id !== roundId) throw new Error('The Group input expired before saving its reading window.');
          live.reading = reading;
        });
      }
      const admissions = new Map(book.events.flatMap(row => row.kind === 'post-admitted' && typeof row.postSeq === 'number'
        ? [[row.postSeq, row.seq] as const] : []));
      const waiting = new Set(book.posts.map(post => post.seq));
      const source = book.round!.sourceSeq;
      const start = admissions.get(source) ?? source;
      const rows = book.events.flatMap(row => {
        if (!['post', 'result', 'task-result', 'summary'].includes(row.kind) || typeof row.text !== 'string' || row.outcome === 'failed') return [];
        const admitted = admissions.get(row.seq);
        if (row.kind === 'post' && admitted === undefined && (row.awaitingRound || waiting.has(row.seq))) return [];
        return [{ ...row, seq: admitted ?? row.seq, sourceSeq: row.seq, text: row.text,
          botId: typeof row.memberId === 'string' ? row.memberId : undefined }];
      }).sort((a, b) => a.seq - b.seq);
      const { earlier, current } = groupHistoryFor(rows, slot.id, reading.after, start, reading.through);
      const line = (row: (typeof rows)[number]) => {
        const member = row.botId && this.groups.member(book.group, row.botId);
        return `${member ? member.name : row.botId ? 'Former member' : 'The user'}: ${row.text}`;
      };
      const updates = current.filter(row => row.sourceSeq !== slot.sourceSeq &&
        !(slot.sourceSeq === undefined && row.sourceSeq === source && row.text === text));
      body = [text,
        earlier.length ? `Earlier in the group, before this round (context only):\n${earlier.map(line).join('\n')}` : '',
        updates.length ? `This round so far (oldest first):\n${updates.map(line).join('\n')}` : '',
      ].filter(Boolean).join('\n\n');
    }
    // DS-Bot roomPrompt reads the saved notice for every member admission.
    if (book.group.notice) body = `Group notice (shared instructions for every member):\n${book.group.notice}\n\n${body}`;
    this.runner.send(rec.id, body, [], {
      origin: scheduled ? 'schedule' : 'runner', scheduleId: scheduled?.id, queue: true, messageId: this.messageId(slot.callId), ceiling,
      botSource: { kind: 'runner' }, botGroup: { groupId: book.group.id, roundId, callId: slot.callId },
    });
    return true;
  }

  read(slot: GroupCall): Proof {
    if (!slot.threadId) return { kind: 'new' };
    const { runner } = this;
    const st = runner.threads.get(slot.threadId);
    if (!st) return runner.store.load(slot.threadId) ? { kind: 'waiting' } : { kind: 'new' };
    if (st.rt.deleted) return { kind: 'failed', reason: 'This Group member’s Thread was deleted.' };
    const log = runner.store.log(st.rec.id);
    const lines = log.read(1, log.lastSeq);
    if (lines.length !== log.lastSeq) return { kind: 'unknown' };
    const input = lines.find(row => row.type === 'user.message' && row.botInput?.group?.callId === slot.callId);
    if (!input) {
      if (st.rec.queue.some(queued => queued.botInput?.group?.callId === slot.callId)) {
        runner.kickQueue(st);
        return { kind: 'waiting' };
      }
      return { kind: 'new' };
    }
    if (!input.turnId) return { kind: 'unknown' };
    if (st.rt.turn?.turnId === input.turnId) return { kind: 'waiting' };
    const end = lines.findLast(row => row.seq > input.seq && row.turnId === input.turnId && row.type === 'turn.completed');
    if (st.rec.botGroupDispatchTurnId === input.turnId &&
        st.rec.queue.some(queued => queued.turnId === input.turnId && queued.botInput?.group?.callId === slot.callId) &&
        (end === undefined || (end.type === 'turn.completed' && end.groupFolderHeld))) {
      runner.kickQueue(st);
      return { kind: 'waiting' };
    }
    if (end?.type !== 'turn.completed' || end.needs === 'you') return { kind: 'waiting' };
    if (end.outcome !== 'completed') return { kind: 'failed', reason: end.error ?? 'The Group member stopped before replying.' };
    const reply = lines.findLast(row => row.seq > input.seq && row.seq < end.seq && row.turnId === input.turnId &&
      row.type === 'assistant.text' && !row.narration && !row.summary && row.text.trim());
    const worked = lines.some(row => row.seq > input.seq && row.seq < end.seq && row.turnId === input.turnId && row.type === 'tool.call');
    return { kind: 'done', worked, ...(reply?.type === 'assistant.text' && { result: keepResult({ threadId: st.rec.id, seq: reply.seq }, reply.text) }) };
  }

  result(value: SpeechResult) {
    return resultText(value, source => {
      const log = this.runner.store.log(source.threadId);
      const row = log.read(source.seq, source.seq)[0];
      if (row?.type !== 'assistant.text') return undefined;
      const { speech } = value;
      if (!speech) return row.text;
      if (speech.seqs[0] !== source.seq || !row.turnId) return undefined;
      return this.speechText({ id: '', callId: '', status: 'done', threadId: source.threadId, turnId: row.turnId, name: speech.name }, speech.seqs);
    });
  }

  stop(groupId: string, threadId: string): void {
    const { runner } = this;
    const st = runner.threads.get(threadId);
    if (!st || st.rec.botLink?.groupId !== groupId || st.rec.copied) return;
    st.rec.queue = st.rec.queue.filter(input => input.botInput?.group?.groupId !== groupId);
    try {
      runner.store.save(st.rec);
    } finally {
      try { runner.interrupt(threadId, { byMike: true }); }
      finally {
        try { st.rt.session?.kill(); }
        finally { runner.stopSubagents(st); runner.markDirty(st); }
      }
    }
  }
}

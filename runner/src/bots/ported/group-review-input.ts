// Derived from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/src/host/memory-review.js (groupBatch, fitted, and the input side of reviewBatch).
// Copyright 2026 Fei2411 and the DS Bot contributors.
// SPDX-License-Identifier: Apache-2.0
import { fitted } from './review-lines.js';
import { unquoted } from '../review-events.ts';

const REVIEW_FIRST_LINES = 6;
const REVIEW_CONTEXT_LINES = 4;
const REVIEW_TEXT_MAX = 16_000;

// The subset of the native durable Group event used to select review lines.
export type GroupReviewLedgerRow = {
  id: string;
  seq: number;
  kind: string;
  text?: unknown;
  schedule?: unknown;
  outcome?: unknown;
  reviewLanguage?: unknown;
};

export type VerifiedGroupReviewReply = { name: string; result: { text: string; whole: boolean } };

export type GroupReviewInputOptions = {
  groupName: string;
  // One authorized, ordered ledger snapshot, already bounded by the caller's
  // settled-round boundary. The caller handles gaps and recovery before selection.
  rows: readonly GroupReviewLedgerRow[];
  since?: number;
  // Only IDs of posts with authenticated human provenance; not display roles.
  ownerPostIds: ReadonlySet<string>;
  // By ledger event ID. Supply only visible replies whose source was authorized
  // and checked by the existing result resolver. Never use row.text for a reply.
  replies: ReadonlyMap<string, VerifiedGroupReviewReply>;
  redact: (text: string) => string;
};

export type GroupReviewInputLine = { id: string; seq: number; who: 'user' | 'bot'; text: string; language?: 'en' | 'ja' };

export type GroupReviewInput = {
  where: string;
  earlier: GroupReviewInputLine[];
  fresh: GroupReviewInputLine[];
  // Only fitted fresh human lines count as evidence. Like upstream, language
  // inference can use their unclipped bodies, without the speaker prefix.
  ownerTexts: string[];
  source?: { id: string; seq: number; label: string };
  initialSince?: number;
  through?: number;
  more: boolean;
};

type ReviewLine = GroupReviewInputLine & { ownerText?: string };

export function groupReviewOwnerText(text: string, redact: GroupReviewInputOptions['redact']): string {
  return unquoted(redact(text));
}

function lineOf(row: GroupReviewLedgerRow, { ownerPostIds, replies, redact }: GroupReviewInputOptions): ReviewLine | undefined {
  const { id, seq, kind, outcome } = row;
  if (kind === 'post' && row.schedule === undefined && ownerPostIds.has(id) && typeof row.text === 'string') {
    const ownerText = groupReviewOwnerText(row.text, redact);
    if (ownerText) {
      const language = row.reviewLanguage === 'en' || row.reviewLanguage === 'ja' ? row.reviewLanguage : undefined;
      return { id, seq, who: 'user', text: `User: ${ownerText}`, ownerText, ...(language !== undefined && { language }) };
    }
  }
  const spoken = (kind === 'result' && (outcome === 'done' || outcome === 'step')) ||
    (kind === 'summary' && outcome === 'done') || (kind === 'task-result' && outcome === 'completed');
  const reply = spoken ? replies.get(id) : undefined;
  if (!reply?.result.whole) return undefined;
  const text = redact(reply.result.text);
  if (!text.trim()) return undefined;
  const name = redact(reply.name);
  // Same reserved names as the upstream speakerOf helper (shared/mentions.js).
  const speaker = ['user', 'you'].includes(name.trim().toLowerCase()) ? `Bot "${name}"` : name;
  return { id, seq, who: 'bot', text: `${speaker}: ${text}` };
}

function clipped({ id, seq, who, text, language }: ReviewLine): GroupReviewInputLine {
  // Reuse the ported reviewLine clipping via fitted for one line. The Group
  // pass counts the source's text lengths; the DM port also counts separators.
  return { id, seq, who, text: fitted([{ who, text }], { name: '' }).texts[0], ...(language !== undefined && { language }) };
}

export function selectGroupReviewInput(options: GroupReviewInputOptions): GroupReviewInput {
  const { since, rows, redact } = options;
  const name = redact(options.groupName);
  const where = `the group chat "${name}"`;
  const log: ReviewLine[] = [];
  for (const row of rows) {
    const line = lineOf(row, options);
    if (line) log.push(line);
  }
  const lastUser = log.findLastIndex(line => line.who === 'user');
  const start = since === undefined
    ? Math.max(0, Math.min(log.length - REVIEW_FIRST_LINES, lastUser === -1 ? log.length : lastUser))
    : log.findIndex(line => line.seq > since);
  if (start === -1 || start === log.length) return { where, earlier: [], fresh: [], ownerTexts: [], more: false };

  const fresh: GroupReviewInputLine[] = [];
  const ownerTexts: string[] = [];
  let source: GroupReviewInput['source'];
  let used = 0;
  // Same oldest-first fit as upstream: the first overflowing line starts the
  // next batch. Earlier context is clipped separately, outside this budget.
  for (let i = start; i < log.length; i++) {
    const line = log[i];
    const ready = clipped(line);
    if (fresh.length > 0 && used + ready.text.length > REVIEW_TEXT_MAX) break;
    fresh.push(ready);
    used += ready.text.length;
    if (line.ownerText !== undefined) {
      ownerTexts.push(line.ownerText);
      source = { id: line.id, seq: line.seq, label: `group "${name}" #${line.seq}` };
    }
  }
  return {
    where, fresh, ownerTexts,
    earlier: log.slice(Math.max(0, start - REVIEW_CONTEXT_LINES), start).map(clipped),
    ...(source && { source }),
    ...(since === undefined && { initialSince: fresh[0].seq - 1 }),
    through: fresh.at(-1)?.seq,
    more: start + fresh.length < log.length,
  };
}

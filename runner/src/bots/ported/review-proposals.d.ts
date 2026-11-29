import type { parseReview } from './memory-entries.js';

type ParsedReview = NonNullable<ReturnType<typeof parseReview>>;

/** Visit the whole parsed answer in write order. Return undefined to reject a row. */
export function collectReviewProposals<T>(
  parsed: { changes: readonly ParsedReview['changes'][number][]; leftOut: readonly unknown[] },
  toProposal: (change: Readonly<ParsedReview['changes'][number]>) => T | undefined,
): { changes: T[]; rejected: number };

/** Decide from settled writer outcomes, never pending proposals. Count completed rereads for this input range only. */
export function shouldRereadReview(
  counts: { kept: number; changed: number },
  completedRereads: number,
  maxRereads?: 4 | 5,
): boolean;

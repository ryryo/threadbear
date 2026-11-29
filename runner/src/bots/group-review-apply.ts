import type { ReviewChange } from './memory-review.ts';
import type { GroupReviewApplyResult, PersonalMemory } from './ported/personal-memory.js';

export type { GroupReviewApplyResult } from './ported/personal-memory.js';

// The caller owns Group authorization, the stable operation ID and the
// checkpoint (including no-op receipts). This applies exactly one proposal.
export function applyGroupReviewChange(memory: PersonalMemory, change: ReviewChange, operationId: string,
  time: string, source?: string, replayOnly = false): GroupReviewApplyResult {
  return memory.changeGroupReview(change, operationId, time, source, replayOnly);
}

// Derived from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a.
// Copyright 2026 Fei2411 and the DS Bot contributors.
// SPDX-License-Identifier: Apache-2.0
// Extracted from ds-bot/src/host/memory-review.js (applyReview and reviewBatch).
// Threadbear collects proposals for approval instead of applying model changes here.
import { REVIEW_CHANGES_MAX } from './memory-copy.js'

const REVIEW_PASSES_MAX = 4

export function collectReviewProposals(parsed, toProposal) {
  const changes = []
  let rejected = parsed.leftOut.length
  // A removal frees room and an edit names an entry as it reads now, so both go
  // before what is new.
  const order = change => ({ remove: 0, edit: 1 })[String(change?.op)] ?? 2
  // The prompt limit is not a cut: visit every well-formed candidate.
  for (const change of parsed.changes.toSorted((a, b) => order(a) - order(b))) {
    const proposal = toProposal(change)
    if (proposal === undefined) rejected++
    else changes.push(proposal)
  }
  return { changes, rejected }
}

// Count only kept outcomes, including no-ops the writer accepted. Pending proposals,
// invalid candidates, and failed writes are not kept; a no-op is never changed.
// The caller tracks completed rereads for this exact input range (zero on the first pass).
export function shouldRereadReview({ kept, changed }, completedRereads, maxRereads = REVIEW_PASSES_MAX) {
  return kept >= REVIEW_CHANGES_MAX && changed > 0 && completedRereads < maxRereads
}

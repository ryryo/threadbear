import path from 'node:path';
import { readRegular } from '../fsutil.ts';
import type { EffortLevel, Provider } from '../protocol.ts';

export type AutoTier = 'lite' | 'standard' | 'heavy' | 'max';
export type AutoEffortTier = 'low' | 'medium' | 'high' | 'max';
export type ScoreDecisionGuard = 'low_confidence' | 'continuation' | 'hysteresis';
export type EffortDecisionGuard = ScoreDecisionGuard | 'tier_bounds';
export type AutoModelMode = 'per_turn' | 'first_turn_only';
export type AutoModelApiTier = 'free' | 'paid';
export type AutoModelPreset = 'balanced' | 'save_quota' | 'quality_first';
export type AutoModelRouteOverride = { model?: string; effort?: EffortLevel | null };
export type AutoModelProviderRoutes = Partial<Record<AutoTier, AutoModelRouteOverride>>;
export type AutoModelConfig = {
  mode: AutoModelMode;
  apiTier: AutoModelApiTier;
  preset: AutoModelPreset;
  routes?: Partial<Record<Provider, AutoModelProviderRoutes>>;
};

export const DEFAULT_AUTO_MODEL_CONFIG: AutoModelConfig = { mode: 'per_turn', apiTier: 'free', preset: 'balanced' };

/* eslint-disable mikecann-lint/prefer-kind-discriminant -- Gemini Decisions' wire format names these tags `type`. */
export type DecisionInputBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mime_type: string; resolution?: 'low' | 'medium' | 'high' | 'ultra_high' };

export type DecisionQuestion =
  | { type: 'noul'; instructions: string; criteria?: { true_description?: string; false_description?: string } }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] };


export type DecisionAnswers = {
  complexity: { score: number; confidence: number; probabilities?: Record<string, number> };
  reasoning_depth?: { score: number; confidence: number; probabilities?: Record<string, number> };
  needs_deep_reasoning: { noul: number; confidence: number };
  needs_broad_context: { noul: number; confidence: number };
  is_continuation_reply: { noul: number; confidence: number };
  task_kind: { choice: string; confidence: number };
};

export const AUTO_DECISION_QUESTIONS = {
  complexity: {
    type: 'score',
    instructions: 'Rate the model capability, knowledge breadth, and architectural scope difficulty needed for this user request. Score scope and model-band difficulty only, not the depth of thinking the answer needs.',
    criteria: [
      '0 — Trivial/quick: typo fix, simple Q&A, short translation/summary, one-line command, simple lookup, or a tiny mechanical edit with no logic changes.',
      '1 — Standard development: routine single-file or small multi-file edit, ordinary bug fix, test/doc update, or straightforward design/refactoring for a small-to-medium feature across a few related files (e.g. adding a UI toggle, export flow, API field, or tidying one module).',
      '2 — Complex multi-subsystem: major cross-subsystem redesign, deep codebase-wide investigation, complex protocol or state-machine design, tricky architectural tradeoffs across many interacting modules, or high-risk refactor.',
      '3 — Extreme system-wide/frontier: system-wide architecture from scratch, frontier capability demands, distributed consistency/security/cryptography invariants, or massive multi-stage migration.',
    ],
  },
  reasoning_depth: {
    type: 'score',
    instructions: 'Rate the depth of thinking and reasoning this user request needs, independently of how broad or difficult the model scope is.',
    criteria: [
      '0 — Minimal thinking: direct recall, mechanical edit, formatting, or obvious one-step answer.',
      '1 — Moderate thinking: ordinary coding, clear requirements, routine logic and standard verification.',
      '2 — Deep thinking: tricky logic, subtle bug or race root-cause analysis, careful tradeoff or invariant checking, non-obvious edge cases.',
      '3 — Exhaustive thinking: formal or adversarial reasoning, subtle concurrency/security proofs, deeply entangled state machines where a small oversight breaks correctness.',
    ],
  },
  needs_deep_reasoning: {
    type: 'noul',
    instructions: 'Does answering well require multi-step deep reasoning, careful tradeoff analysis, or catching subtle edge cases?',
    criteria: {
      true_description: 'Requires careful multi-step analysis, root-cause reasoning, or thorough edge-case checking.',
      false_description: 'Can be answered directly with straightforward execution or simple recall.',
    },
  },
  needs_broad_context: {
    type: 'noul',
    instructions: 'Does this request require coordinating changes or understanding across many independent subsystems, architectural boundaries, or a large portion of the codebase?',
    criteria: {
      true_description: 'Requires deep coordination across many distinct subsystems, protocols, or codebase-wide architecture.',
      false_description: 'Standalone question, small tweak, or a normal feature spanning only a few related files in one flow.',
    },
  },
  is_continuation_reply: {
    type: 'noul',
    instructions: "Is this user message a brief confirmation, approval, or direct continuation (e.g., 'go ahead', 'yes', 'do step 2', 'looks good, continue') of an ongoing complex task?",
    criteria: {
      true_description: "Short confirmation/follow-up continuing the previous turn's work without starting a new simpler topic.",
      false_description: 'A standalone new request or a clearly distinct topic with its own difficulty.',
    },
  },
  task_kind: {
    type: 'choice',
    instructions: 'What primary kind of task is the user asking for?',
    criteria: {
      chat_qa: 'General question, explanation, translation, or brainstorming.',
      quick_edit: 'Small localized edit, formatting, renaming, or quick command.',
      standard_dev: 'Ordinary feature design or implementation, small-to-medium refactor, test writing, or routine fix.',
      debugging: 'Investigating failures, logs, flaky behavior, or root causes.',
      architecture: 'Major system-wide architecture, cross-subsystem redesign, security/protocol design, or high-stakes deep review.',
    },
  },
} satisfies Record<keyof DecisionAnswers, DecisionQuestion>;

export type DecisionImageInput =
  | string
  | {
      path?: string;
      mediaType?: string;
      mimeType?: string;
      mime_type?: string;
      data?: string;
    };

type DecisionImageRead =
  | string
  | Buffer
  | { data: string | Buffer; mimeType?: string; mime_type?: string }
  | null
  | undefined;

export type DecisionImageReader = (path: string) => DecisionImageRead;

export type BuildDecisionInputOptions = {
  text: string;
  apiTier?: AutoModelApiTier;
  turnIndex?: number;
  prevAssistantTail?: string;
  images?: readonly DecisionImageInput[];
  readImage?: DecisionImageReader;
};

const FREE_TEXT_CHARS = { head: 3000, tail: 1000 };
const PAID_TEXT_CHARS = { head: 9000, tail: 3000 };
const FREE_PREVIOUS_TAIL_CHARS = 400;
const PAID_PREVIOUS_TAIL_CHARS = 800;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_IMAGES = 4;

function trimMiddle(text: string, head: number, tail: number): string {
  const limit = head + tail;
  if (text.length <= limit) return text;
  return `${text.slice(0, head)}\n...\n${text.slice(text.length - tail)}`;
}

function imagePath(image: DecisionImageInput): string | undefined {
  return typeof image === 'string' ? image : image.path;
}

function imageMime(image: DecisionImageInput, file: string | undefined): string {
  if (typeof image !== 'string') {
    const given = image.mediaType ?? image.mimeType ?? image.mime_type;
    if (given) return given;
  }
  switch (path.extname(file ?? '').toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.gif':
      return 'image/gif';
    case '.webp':
      return 'image/webp';
    case '.png':
    default:
      return 'image/png';
  }
}

function defaultReadImage(file: string): Buffer | undefined {
  return readRegular(file, MAX_IMAGE_BYTES, { noFollow: true }) ?? undefined;
}

function base64Size(data: string): number {
  const compact = data.replace(/\s/g, '').replace(/=+$/, '');
  return Math.floor((compact.length * 3) / 4);
}

function asBase64(read: DecisionImageRead): { data: string; bytes: number; mimeType?: string } | undefined {
  if (!read) return undefined;
  if (typeof read === 'string') return { data: read, bytes: base64Size(read) };
  if (Buffer.isBuffer(read)) return { data: read.toString('base64'), bytes: read.length };
  if (typeof read.data === 'string') {
    return { data: read.data, bytes: base64Size(read.data), mimeType: read.mimeType ?? read.mime_type };
  }
  return { data: read.data.toString('base64'), bytes: read.data.length, mimeType: read.mimeType ?? read.mime_type };
}

function imageBlocks(opts: BuildDecisionInputOptions): DecisionInputBlock[] {
  const out: DecisionInputBlock[] = [];
  for (const image of opts.images ?? []) {
    if (out.length >= MAX_IMAGES) break;
    let read: DecisionImageRead;
    let file: string | undefined;
    if (typeof image !== 'string' && image.data) {
      read = { data: image.data, mimeType: image.mediaType ?? image.mimeType ?? image.mime_type };
    } else {
      file = imagePath(image);
      if (!file) continue;
      try {
        read = opts.readImage ? opts.readImage(file) : defaultReadImage(file);
      } catch {
        continue;
      }
    }
    const data = asBase64(read);
    if (!data || data.bytes <= 0 || data.bytes > MAX_IMAGE_BYTES) continue;
    out.push({ type: 'image', data: data.data, mime_type: data.mimeType ?? imageMime(image, file), resolution: 'low' });
  }
  return out;
}

// The input Decision 2 sees. Free keeps this small enough for the no-key
// quota: no image bytes, only the fact that images were attached. Paid sends
// up to four small images at low resolution.
export function buildDecisionInput(opts: BuildDecisionInputOptions): DecisionInputBlock[] {
  const apiTier = opts.apiTier ?? 'free';
  const paid = apiTier === 'paid';
  const lengths = paid ? PAID_TEXT_CHARS : FREE_TEXT_CHARS;
  const text = trimMiddle(opts.text, lengths.head, lengths.tail);
  const turnIndex = opts.turnIndex ?? 0;
  const images = opts.images ?? [];
  const header = [
    `turn_index: ${turnIndex}`,
    `attached_images: ${images.length}${paid ? '' : ' (not included)'}`,
  ].join('\n');
  const sections = [`${header}\n\n<current_user_message>\n${text}\n</current_user_message>`];
  if (turnIndex > 0 && opts.prevAssistantTail) {
    const count = paid ? PAID_PREVIOUS_TAIL_CHARS : FREE_PREVIOUS_TAIL_CHARS;
    const tail = opts.prevAssistantTail.slice(Math.max(0, opts.prevAssistantTail.length - count));
    sections.push(`<previous_assistant_tail>\n${tail}\n</previous_assistant_tail>`);
  }
  const blocks: DecisionInputBlock[] = [{ type: 'text', text: sections.join('\n\n') }];
  if (paid) blocks.push(...imageBlocks(opts));
  return blocks;
}

export type ScoreDecisionOptions = {
  preset?: AutoModelPreset;
  turnIndex?: number;
  prevTier?: AutoTier;
  prevEffortTier?: AutoEffortTier;
};

export type ScoreDecisionResult = {
  tier: AutoTier;
  score: number;
  effectiveScore: number;
  rawScore: number;
  guardedBy?: ScoreDecisionGuard;
  effortTier: AutoEffortTier;
  effortScore: number;
  rawEffortScore: number;
  effortGuardedBy?: EffortDecisionGuard;
};

const TIER_ORDER: readonly AutoTier[] = ['lite', 'standard', 'heavy', 'max'];
const TIER_MINIMUM: Record<AutoTier, number> = { lite: 0, standard: 0.7, heavy: 1.75, max: 2.6 };
const EFFORT_ORDER: readonly AutoEffortTier[] = ['low', 'medium', 'high', 'max'];
const EFFORT_MINIMUM: Record<AutoEffortTier, number> = { low: 0, medium: 0.7, high: 1.55, max: 2.35 };
const EFFORT_BOUNDS: Record<AutoTier, readonly [AutoEffortTier, AutoEffortTier]> = {
  lite: ['low', 'medium'],
  standard: ['low', 'high'],
  heavy: ['medium', 'max'],
  max: ['high', 'max'],
};
const HYSTERESIS = 0.15;

function tierIndex(tier: AutoTier): number {
  return TIER_ORDER.indexOf(tier);
}

function effortTierIndex(tier: AutoEffortTier): number {
  return EFFORT_ORDER.indexOf(tier);
}

function tierFor(score: number): AutoTier {
  if (score < TIER_MINIMUM.standard) return 'lite';
  if (score < TIER_MINIMUM.heavy) return 'standard';
  if (score < TIER_MINIMUM.max) return 'heavy';
  return 'max';
}

function effortTierFor(score: number): AutoEffortTier {
  if (score < EFFORT_MINIMUM.medium) return 'low';
  if (score < EFFORT_MINIMUM.high) return 'medium';
  if (score < EFFORT_MINIMUM.max) return 'high';
  return 'max';
}

function boundaryBetween(from: AutoTier, to: AutoTier): number {
  return tierIndex(to) > tierIndex(from) ? TIER_MINIMUM[to] : TIER_MINIMUM[from];
}

function effortBoundaryBetween(from: AutoEffortTier, to: AutoEffortTier): number {
  return effortTierIndex(to) > effortTierIndex(from) ? EFFORT_MINIMUM[to] : EFFORT_MINIMUM[from];
}

function clamped(score: number): number {
  const stable = Math.round(score * 1e9) / 1e9;
  return Math.max(0, Math.min(3, stable));
}

// Turns Decision 2's answers into independent model-band and thinking-effort
// tiers. The guards are deliberately ordered on each axis: a continuation does
// not drop below the tier already in use, a low-confidence bottom answer is
// never trusted, and hysteresis stops a borderline score oscillating between
// adjacent tiers turn by turn. The final coherence envelope keeps the two
// independent axes inside the combinations a provider is asked to run.
export function scoreDecision(answers: DecisionAnswers, opts: ScoreDecisionOptions = {}): ScoreDecisionResult {
  const preset = opts.preset ?? 'balanced';

  let rawScore = answers.complexity.score;
  if (answers.needs_broad_context.noul >= 0.75) rawScore += 0.2;
  if (answers.task_kind.choice === 'architecture') rawScore += 0.1;
  if (preset === 'save_quota') rawScore -= 0.25;
  if (preset === 'quality_first') rawScore += 0.25;
  const effectiveScore = clamped(rawScore);
  let tier = tierFor(effectiveScore);
  let guardedBy: ScoreDecisionGuard | undefined;

  if (
    (opts.turnIndex ?? 0) > 0
    && opts.prevTier
    && answers.is_continuation_reply
    && answers.is_continuation_reply.noul >= 0.65
    && tierIndex(tier) < tierIndex(opts.prevTier)
  ) {
    tier = opts.prevTier;
    guardedBy = 'continuation';
  } else if ((answers.complexity.confidence ?? 1) < 0.55 && tier === 'lite') {
    tier = 'standard';
    guardedBy = 'low_confidence';
  } else if (
    (opts.turnIndex ?? 0) > 0
    && opts.prevTier
    && Math.abs(tierIndex(tier) - tierIndex(opts.prevTier)) === 1
  ) {
    const boundary = boundaryBetween(opts.prevTier, tier);
    if (Math.abs(effectiveScore - boundary) < HYSTERESIS) {
      tier = opts.prevTier;
      guardedBy = 'hysteresis';
    }
  }

  const depth = answers.reasoning_depth ?? answers.complexity;
  let rawEffortScore = depth.score;
  if (answers.needs_deep_reasoning.noul >= 0.75) rawEffortScore += 0.4;
  if (answers.task_kind.choice === 'debugging' || answers.task_kind.choice === 'architecture') rawEffortScore += 0.15;
  if (preset === 'save_quota') rawEffortScore -= 0.2;
  if (preset === 'quality_first') rawEffortScore += 0.25;
  const effortScore = clamped(rawEffortScore);
  let effortTier = effortTierFor(effortScore);
  let effortGuardedBy: EffortDecisionGuard | undefined;

  if (
    (opts.turnIndex ?? 0) > 0
    && opts.prevEffortTier
    && answers.is_continuation_reply
    && answers.is_continuation_reply.noul >= 0.65
    && effortTierIndex(effortTier) < effortTierIndex(opts.prevEffortTier)
  ) {
    effortTier = opts.prevEffortTier;
    effortGuardedBy = 'continuation';
  } else if ((depth.confidence ?? 1) < 0.55 && effortTier === 'low') {
    effortTier = 'medium';
    effortGuardedBy = 'low_confidence';
  } else if (
    (opts.turnIndex ?? 0) > 0
    && opts.prevEffortTier
    && Math.abs(effortTierIndex(effortTier) - effortTierIndex(opts.prevEffortTier)) === 1
  ) {
    const boundary = effortBoundaryBetween(opts.prevEffortTier, effortTier);
    if (Math.abs(effortScore - boundary) < HYSTERESIS) {
      effortTier = opts.prevEffortTier;
      effortGuardedBy = 'hysteresis';
    }
  }

  const [minEffort, maxEffort] = EFFORT_BOUNDS[tier];
  if (effortTierIndex(effortTier) < effortTierIndex(minEffort)) {
    effortTier = minEffort;
    effortGuardedBy = 'tier_bounds';
  } else if (effortTierIndex(effortTier) > effortTierIndex(maxEffort)) {
    effortTier = maxEffort;
    effortGuardedBy = 'tier_bounds';
  }

  return {
    tier,
    score: effectiveScore,
    effectiveScore,
    rawScore,
    ...(guardedBy ? { guardedBy } : {}),
    effortTier,
    effortScore,
    rawEffortScore,
    ...(effortGuardedBy ? { effortGuardedBy } : {}),
  };
}

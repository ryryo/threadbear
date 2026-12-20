import type { Account, EffortLevel, ModelChoice, Provider } from '../protocol.ts';
import { exhaustedModelWindow, modelRow } from '../runner/models.ts';
import type { AutoEffortTier, AutoModelProviderRoutes, AutoTier } from './score.ts';

export const AUTO_MODEL_ID = 'auto';
export const AUTO_MODEL_PROVIDERS: readonly Provider[] = ['claude', 'codex', 'antigravity'];

export type ResolvedRoute = {
  tier: AutoTier;
  model: string;
  effort?: EffortLevel;
  quotaFallback?: true;
  overridden?: true;
};

export function isAutoModel(model: string | undefined | null): boolean {
  return model?.trim().toLowerCase() === AUTO_MODEL_ID;
}

export function supportsAutoModel(provider: string | undefined): boolean {
  return provider !== undefined && (AUTO_MODEL_PROVIDERS as readonly string[]).includes(provider);
}

export function defaultEffortTierFor(tier: AutoTier): AutoEffortTier {
  if (tier === 'lite') return 'low';
  if (tier === 'standard') return 'medium';
  if (tier === 'heavy') return 'high';
  return 'max';
}

type ModelPattern = string | RegExp;

const CLAUDE_PATTERNS: Record<AutoTier, readonly ModelPattern[]> = {
  lite: ['haiku', /^claude-haiku/, 'sonnet', /^claude-sonnet/],
  standard: ['sonnet', /^claude-sonnet/],
  heavy: ['opus', /^claude-opus/, /^claude-fable/],
  max: [/^claude-fable-5\[1m\]$/, /^claude-fable/, 'opus', /^claude-opus/],
};

const CODEX_PATTERNS: Record<AutoTier, readonly ModelPattern[]> = {
  lite: ['gpt-6-luna', /-luna$/],
  standard: ['gpt-6.2-sol', /-sol$/, /-terra$/],
  heavy: ['gpt-6.3-astra', 'gpt-6.2-astra', /-astra$/],
  max: ['gpt-6.3-astra', 'gpt-6.2-astra', /-astra$/],
};

const GEMINI_PATTERNS: Record<AutoTier, readonly ModelPattern[]> = {
  lite: ['gemini-4-hydrogen', /-hydrogen$/, /-flash$/],
  standard: ['gemini-4-neon', /-neon$/, 'gemini-helium', /-helium$/],
  heavy: ['gemini-4-carbon', /-carbon$/, /-pro$/],
  max: ['gemini-4-carbon', /-carbon$/, /-pro$/],
};

function patternsFor(account: Account): Record<AutoTier, readonly ModelPattern[]> | undefined {
  if (account.provider === 'claude') return CLAUDE_PATTERNS;
  if (account.provider === 'codex') return CODEX_PATTERNS;
  if (account.provider === 'antigravity') return GEMINI_PATTERNS;
  return undefined;
}

function matches(pattern: ModelPattern, row: ModelChoice): boolean {
  const ids = [row.id, row.model].filter((id): id is string => typeof id === 'string').map((id) => id.toLowerCase());
  if (typeof pattern === 'string') return ids.includes(pattern.toLowerCase());
  return ids.some((id) => pattern.test(id));
}

// Pattern-first, then catalog order: the first pattern is the preferred
// family, while rows already sorted by the CLI keep their order inside it.
function candidatesFor(account: Account, tier: AutoTier): ModelChoice[] {
  const patterns = patternsFor(account)?.[tier];
  const rows = account.models ?? [];
  if (!patterns) return [];
  const out: ModelChoice[] = [];
  for (const pattern of patterns) {
    for (const row of rows) {
      if (!out.includes(row) && matches(pattern, row)) out.push(row);
    }
  }
  return out;
}

const EFFORT_ORDER: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];

function nearestEffort(levels: readonly EffortLevel[], wanted: EffortLevel): EffortLevel | undefined {
  if (levels.includes(wanted)) return wanted;
  const wantedIndex = EFFORT_ORDER.indexOf(wanted);
  if (wantedIndex < 0) return undefined;
  const available = levels.filter((level) => EFFORT_ORDER.includes(level));
  let best: EffortLevel | undefined;
  let bestIndex = -1;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const level of available) {
    const index = EFFORT_ORDER.indexOf(level);
    const distance = Math.abs(index - wantedIndex);
    if (distance < bestDistance || (distance === bestDistance && index < bestIndex)) {
      best = level;
      bestIndex = index;
      bestDistance = distance;
    }
  }
  return best;
}

// When a catalog marks effort support on some rows only, an unmarked row is
// not assumed to support effort. When no row is marked at all, the CLI never
// told us either way and the desired level can be passed through.
function clampEffort(account: Account, row: ModelChoice, wanted: EffortLevel | undefined): EffortLevel | undefined {
  if (!wanted) return undefined;
  if (row.effortLevels !== undefined) {
    if (row.effortLevels.length === 0) return undefined;
    return nearestEffort(row.effortLevels, wanted);
  }
  const anotherRowMarksEffort = (account.models ?? []).some((other) => other !== row && other.effortLevels !== undefined);
  return anotherRowMarksEffort ? undefined : wanted;
}

function rowIsHaiku(row: ModelChoice): boolean {
  return /(?:^|[-/])haiku(?:$|[-/])/.test(`${row.id} ${row.model}`.toLowerCase()) || row.id.toLowerCase() === 'haiku';
}

function desiredEffort(account: Account, effortTier: AutoEffortTier, row: ModelChoice): EffortLevel | undefined {
  if (account.provider === 'claude' && rowIsHaiku(row)) return undefined;
  if (effortTier === 'low') return 'low';
  if (effortTier === 'medium') return 'medium';
  if (effortTier === 'high') return 'high';
  if (account.provider === 'codex') return 'xhigh';
  if (account.provider === 'antigravity') {
    if (row.effortLevels?.includes('max')) return 'max';
    if (row.effortLevels?.includes('xhigh')) return 'xhigh';
    return 'high';
  }
  return 'max';
}

function routeFor(
  tier: AutoTier,
  row: ModelChoice,
  effort: EffortLevel | undefined,
  flags: { quotaFallback?: true; overridden?: true } = {},
): ResolvedRoute {
  return {
    tier,
    model: row.id,
    ...(effort ? { effort } : {}),
    ...(flags.quotaFallback ? { quotaFallback: true } : {}),
    ...(flags.overridden ? { overridden: true } : {}),
  };
}

// Resolves a tier against the login's live catalog. Nothing here assumes a
// model exists because its id was hard-coded: a pattern only selects a row
// the CLI actually offered. A dry model-specific weekly window moves the
// pick to the next matching row when there is one.
export function resolveModelForTier(
  account: Account,
  tier: AutoTier,
  opts: { now?: number; overrides?: AutoModelProviderRoutes; effortTier?: AutoEffortTier } = {},
): ResolvedRoute | undefined {
  if (!supportsAutoModel(account.provider)) return undefined;
  const now = opts.now ?? Date.now();
  let override = opts.overrides?.[tier];
  let overrideRow: ModelChoice | undefined;
  if (override?.model) {
    overrideRow = modelRow(account, override.model);
    if (!overrideRow) override = undefined;
  }

  const candidates = overrideRow ? [overrideRow] : candidatesFor(account, tier);
  if (!candidates.length) return undefined;

  let chosen: ModelChoice | undefined;
  let skippedDry = false;
  if (overrideRow) {
    chosen = overrideRow;
  } else {
    for (const candidate of candidates) {
      if (!exhaustedModelWindow(account, candidate.id, now)) {
        chosen = candidate;
        break;
      }
      skippedDry = true;
    }
    chosen ??= candidates[0];
  }

  const naturalEffort = desiredEffort(account, opts.effortTier ?? defaultEffortTierFor(tier), chosen);
  const wanted = override?.effort === null ? undefined : override?.effort ?? naturalEffort;
  const effort = override?.effort === null ? undefined : clampEffort(account, chosen, wanted);
  return routeFor(tier, chosen, effort, {
    ...(skippedDry && chosen !== candidates[0] ? { quotaFallback: true } : {}),
    ...(override ? { overridden: true } : {}),
  });
}

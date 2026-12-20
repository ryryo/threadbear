import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from '../config.ts';
import type { Account, EffortLevel } from '../protocol.ts';
import { effortTitle, modelRow, modelTitle } from '../runner/models.ts';
import { callGeminiDecisions, geminiApiKey, recordAutoModelUsage } from './client.ts';
import type { DecisionFailureReason } from './client.ts';
import { defaultEffortTierFor, isAutoModel as isAutoModelId, resolveModelForTier, supportsAutoModel } from './resolve.ts';
import { AUTO_DECISION_QUESTIONS, DEFAULT_AUTO_MODEL_CONFIG, buildDecisionInput, scoreDecision } from './score.ts';
import type {
  AutoEffortTier,
  AutoModelConfig,
  AutoTier,
  BuildDecisionInputOptions,
  DecisionAnswers,
  EffortDecisionGuard,
  ScoreDecisionGuard,
} from './score.ts';
import type { DecisionImageInput, DecisionImageReader } from './score.ts';

export { AUTO_MODEL_ID, AUTO_MODEL_PROVIDERS, defaultEffortTierFor, isAutoModel, supportsAutoModel, resolveModelForTier } from './resolve.ts';
export type { ResolvedRoute } from './resolve.ts';
export {
  AUTO_DECISION_QUESTIONS,
  DEFAULT_AUTO_MODEL_CONFIG,
  buildDecisionInput,
  scoreDecision,
} from './score.ts';
export type {
  AutoEffortTier,
  AutoModelApiTier,
  AutoModelConfig,
  AutoModelMode,
  AutoModelPreset,
  AutoModelProviderRoutes,
  AutoModelRouteOverride,
  AutoTier,
  BuildDecisionInputOptions,
  DecisionAnswers,
  DecisionInputBlock,
  DecisionQuestion,
  EffortDecisionGuard,
  ScoreDecisionGuard,
  ScoreDecisionResult,
} from './score.ts';
export {
  GEMINI_DECISION_MODEL,
  GEMINI_DECISIONS_URL,
  GEMINI_KEY_FILE,
  callGeminiDecisions,
  geminiApiKey,
  geminiKeyHint,
  recordAutoModelUsage,
  testGeminiDecisionKey,
  writeGeminiApiKey,
} from './client.ts';
export type { AutoModelUsageEntry, CallGeminiDecisionsOptions, DecisionCallResult, DecisionFailureReason } from './client.ts';

type AutoRouteSource = 'auto' | 'sticky_first_turn' | 'fallback';
type AutoRouteFallbackReason = 'private_folder' | 'no_key' | 'unresolved' | DecisionFailureReason;

export type AutoRouteResult = {
  model: string;
  effort?: EffortLevel;
  tier: AutoTier;
  source: AutoRouteSource;
  fallbackReason?: AutoRouteFallbackReason;
  note: string;
  score?: number;
  guardedBy?: ScoreDecisionGuard;
  effortTier?: AutoEffortTier;
  effortScore?: number;
  effortGuardedBy?: EffortDecisionGuard;
  quotaFallback?: true;
  ms?: number;
};

export type RouteTurnOptions = {
  home: string;
  account: Account;
  text: string;
  cwd?: string;
  turnIndex?: number;
  prevAssistantTail?: string;
  prevTier?: AutoTier;
  prevEffortTier?: AutoEffortTier;
  prevModel?: string;
  prevEffort?: EffortLevel;
  images?: readonly DecisionImageInput[];
  privateFolders?: readonly string[];
  config?: Partial<AutoModelConfig>;
  now?: number;
  fetchImpl?: typeof fetch;
  readImage?: DecisionImageReader;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  apiKey?: string;
  url?: string;
};

function foldPath(p: string): string {
  return process.platform === 'win32' || process.platform === 'darwin' ? p.normalize('NFC').toLowerCase() : p;
}

// Resolves links in the deepest existing part, then puts a missing tail back.
// Private-folder matching must follow the path the filesystem will open, not
// only the spelling the thread or settings happened to use.
function canonicalFolder(p: string): string {
  let head = path.resolve(expandHome(p));
  const tail: string[] = [];
  for (;;) {
    try {
      return foldPath(path.join(fs.realpathSync.native(head), ...tail));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return foldPath(path.join(head, ...tail));
      const up = path.dirname(head);
      if (up === head) return foldPath(path.join(head, ...tail));
      tail.unshift(path.basename(head));
      head = up;
    }
  }
}

// A folder in the list, or anywhere under one. Tildes are expanded, links are
// resolved, and case-insensitive filesystems are folded before comparison; a
// sibling whose name merely shares a prefix is outside it.
export function isPrivateFolder(cwd: string, privateFolders: readonly string[]): boolean {
  const at = canonicalFolder(cwd);
  return privateFolders.some((folder) => {
    const trimmed = folder.trim();
    if (!trimmed) return false;
    const pf = canonicalFolder(trimmed);
    return at === pf || at.startsWith(pf.endsWith(path.sep) ? pf : pf + path.sep);
  });
}

export function effortLevelToTier(effort: EffortLevel | undefined): AutoEffortTier | undefined {
  if (effort === 'low') return 'low';
  if (effort === 'medium') return 'medium';
  if (effort === 'high') return 'high';
  if (effort === 'xhigh' || effort === 'max' || effort === 'ultra' || effort === 'persistent') return 'max';
  return undefined;
}

function tierTitle(tier: AutoTier): string {
  return `${tier.charAt(0).toUpperCase()}${tier.slice(1)}`;
}

function routeText(account: Account, model: string, effort: EffortLevel | undefined): string {
  return `${modelTitle(account, model)} · ${effort ? effortTitle(effort) : 'default effort'}`;
}

function fallbackLabel(reason: AutoRouteFallbackReason): string {
  switch (reason) {
    case 'private_folder':
      return 'private folder';
    case 'no_key':
      return 'no API key';
    case 'rate_limit':
      return 'rate limit';
    case 'http_error':
      return 'HTTP error';
    case 'blocked':
      return 'blocked';
    case 'bad_response':
      return 'bad response';
    case 'timeout':
      return 'timeout';
    case 'network_error':
      return 'network error';
    case 'unresolved':
      return 'no catalog model';
  }
}

function fallbackRoute(
  account: Account,
  config: AutoModelConfig,
  reason: AutoRouteFallbackReason,
  now: number | undefined,
): AutoRouteResult | undefined {
  const resolved = resolveModelForTier(account, 'standard', { now, overrides: config.routes?.[account.provider] });
  if (!resolved) return undefined;
  return {
    ...resolved,
    source: 'fallback',
    fallbackReason: reason,
    effortTier: 'medium',
    note: `Auto fallback → ${routeText(account, resolved.model, resolved.effort)} (${fallbackLabel(reason)})`,
  };
}

function mergedConfig(config: Partial<AutoModelConfig> | undefined): AutoModelConfig {
  return {
    ...DEFAULT_AUTO_MODEL_CONFIG,
    ...(config ?? {}),
    ...(config?.routes ? { routes: config.routes } : {}),
  };
}

// Routes one user turn for the synthetic `auto` model. Private folders and
// missing keys fail closed with respect to data leaving the Mac but open with
// respect to the thread: it still runs, on the provider's standard tier.
export async function routeTurn(opts: RouteTurnOptions): Promise<AutoRouteResult | undefined> {
  if (!supportsAutoModel(opts.account.provider)) return undefined;
  const config = mergedConfig(opts.config);
  const turnIndex = opts.turnIndex ?? 0;
  const prevEffortTier = opts.prevEffortTier ?? effortLevelToTier(opts.prevEffort);

  const stickyRow = opts.prevModel && !isAutoModelId(opts.prevModel) ? modelRow(opts.account, opts.prevModel) : undefined;
  if (config.mode === 'first_turn_only' && turnIndex > 0 && opts.prevModel && stickyRow) {
    return {
      model: opts.prevModel,
      ...(opts.prevEffort ? { effort: opts.prevEffort } : {}),
      tier: opts.prevTier ?? 'standard',
      effortTier: prevEffortTier ?? defaultEffortTierFor(opts.prevTier ?? 'standard'),
      source: 'sticky_first_turn',
      note: '',
    };
  }

  if (opts.cwd && isPrivateFolder(opts.cwd, opts.privateFolders ?? [])) {
    return fallbackRoute(opts.account, config, 'private_folder', opts.now);
  }

  const apiKey = opts.apiKey ?? geminiApiKey(opts.home, opts.env ?? process.env);
  if (!apiKey) return fallbackRoute(opts.account, config, 'no_key', opts.now);

  const inputOptions: BuildDecisionInputOptions = {
    text: opts.text,
    apiTier: config.apiTier,
    turnIndex,
    ...(opts.prevAssistantTail ? { prevAssistantTail: opts.prevAssistantTail } : {}),
    ...(opts.images ? { images: opts.images } : {}),
    ...(opts.readImage ? { readImage: opts.readImage } : {}),
  };
  const input = buildDecisionInput(inputOptions);
  const call = await callGeminiDecisions<DecisionAnswers>({
    apiKey,
    input,
    questions: AUTO_DECISION_QUESTIONS,
    ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.url ? { url: opts.url } : {}),
  });
  recordAutoModelUsage(opts.home, {
    ok: call.ok,
    ms: call.ms,
    ...(call.ok && call.inputTokens !== undefined ? { inputTokens: call.inputTokens } : {}),
    ...(!call.ok ? { error: call.error ?? call.reason } : {}),
  });

  if (!call.ok) return fallbackRoute(opts.account, config, call.reason, opts.now);

  const scored = scoreDecision(call.answers, {
    preset: config.preset,
    turnIndex,
    ...(opts.prevTier ? { prevTier: opts.prevTier } : {}),
    ...(prevEffortTier ? { prevEffortTier } : {}),
  });
  const resolved = resolveModelForTier(opts.account, scored.tier, {
    now: opts.now,
    overrides: config.routes?.[opts.account.provider],
    effortTier: scored.effortTier,
  });
  if (!resolved) return fallbackRoute(opts.account, config, 'unresolved', opts.now);
  return {
    ...resolved,
    source: 'auto',
    score: scored.effectiveScore,
    ...(scored.guardedBy ? { guardedBy: scored.guardedBy } : {}),
    effortTier: scored.effortTier,
    effortScore: scored.effortScore,
    ...(scored.effortGuardedBy ? { effortGuardedBy: scored.effortGuardedBy } : {}),
    ms: call.ms,
    note: `Auto → ${routeText(opts.account, resolved.model, resolved.effort)} (${tierTitle(scored.tier)} · score ${scored.effectiveScore.toFixed(2)} / effort ${scored.effortScore.toFixed(2)} · ${Math.round(call.ms)}ms)`,
  };
}

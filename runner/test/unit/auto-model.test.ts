import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Account, EffortLevel, ModelChoice, Provider } from '../../src/protocol.ts';
import { ledgerPath } from '../../src/models/ledger.ts';
import { guardRunnerPaths } from '../../src/fsutil.ts';
import {
  AUTO_DECISION_QUESTIONS,
  AUTO_MODEL_ID,
  AUTO_MODEL_PROVIDERS,
  DEFAULT_AUTO_MODEL_CONFIG,
  GEMINI_DECISION_MODEL,
  GEMINI_DECISIONS_URL,
  GEMINI_KEY_FILE,
  buildDecisionInput,
  callGeminiDecisions,
  defaultEffortTierFor,
  effortLevelToTier,
  geminiApiKey,
  geminiKeyHint,
  isAutoModel,
  isPrivateFolder,
  recordAutoModelUsage,
  resolveModelForTier,
  routeTurn,
  scoreDecision,
  supportsAutoModel,
  testGeminiDecisionKey,
  writeGeminiApiKey,
} from '../../src/auto-model/index.ts';
import type {
  AutoEffortTier,
  AutoModelApiTier,
  AutoModelConfig,
  AutoModelMode,
  AutoModelPreset,
  AutoModelProviderRoutes,
  AutoModelRouteOverride,
  AutoModelUsageEntry,
  AutoRouteResult,
  AutoTier,
  BuildDecisionInputOptions,
  CallGeminiDecisionsOptions,
  DecisionAnswers,
  DecisionCallResult,
  DecisionFailureReason,
  DecisionInputBlock,
  DecisionQuestion,
  EffortDecisionGuard,
  ResolvedRoute,
  RouteTurnOptions,
  ScoreDecisionGuard,
  ScoreDecisionResult,
} from '../../src/auto-model/index.ts';

function makeAnswers(opts: {
  score?: number;
  confidence?: number;
  reasoning?: number;
  reasoningConfidence?: number;
  deep?: number;
  broad?: number;
  continuation?: number;
  kind?: string;
} = {}): DecisionAnswers {
  return {
    complexity: { score: opts.score ?? 1, confidence: opts.confidence ?? 0.9 },
    reasoning_depth: { score: opts.reasoning ?? opts.score ?? 1, confidence: opts.reasoningConfidence ?? opts.confidence ?? 0.9 },
    needs_deep_reasoning: { noul: opts.deep ?? 0, confidence: 0.9 },
    needs_broad_context: { noul: opts.broad ?? 0, confidence: 0.9 },
    is_continuation_reply: { noul: opts.continuation ?? 0, confidence: 0.9 },
    task_kind: { choice: opts.kind ?? 'standard_dev', confidence: 0.9 },
  };
}

function row(id: string, title: string, effortLevels?: EffortLevel[], model = id): ModelChoice {
  return { id, model, title, ...(effortLevels ? { effortLevels } : {}) };
}

function accountFor(provider: Provider, models: ModelChoice[], usage?: Account['usage']): Account {
  return { id: `${provider}-test`, provider, title: provider, configDir: '/none', models, ...(usage ? { usage } : {}) };
}

function autoConfig(mode: AutoModelMode, apiTier: AutoModelApiTier, preset: AutoModelPreset): AutoModelConfig {
  return { mode, apiTier, preset };
}

function claudeCatalog(): Account {
  return accountFor('claude', [
    row('opus', 'Opus', ['low', 'medium', 'high', 'xhigh', 'max'], 'claude-opus-5-5'),
    row('sonnet', 'Sonnet', ['low', 'medium', 'high'], 'claude-sonnet-4-6'),
    row('haiku', 'Haiku', undefined, 'claude-haiku-5-5'),
    row('claude-fable-5-1[1m]', 'Fable 5.1', ['low', 'medium', 'high', 'xhigh', 'max'], 'claude-fable-5-1'),
  ]);
}

function codexCatalog(): Account {
  return accountFor('codex', [
    row('gpt-6.3-astra', 'GPT-6.3-Astra', ['high', 'xhigh', 'max']),
    row('gpt-6-luna', 'GPT-6-Luna', ['low', 'medium']),
    row('gpt-6.2-sol', 'GPT-6.2-Sol', ['low', 'medium', 'high']),
  ]);
}

function geminiCatalog(): Account {
  return accountFor('antigravity', [
    row('gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high']),
    row('gemini-4-carbon', 'Gemini 4 Carbon', ['low', 'medium', 'high']),
    row('gemini-4-hydrogen', 'Gemini 4 Hydrogen', ['low', 'medium']),
  ]);
}

function tmpHome(t: { after: (fn: () => void) => void }): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'threadbear-auto-model-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function decisionResponse(answers: DecisionAnswers = makeAnswers(), init?: ResponseInit): Response {
  return new Response(JSON.stringify({ answers, usageMetadata: { promptTokenCount: 123 } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...(init ?? {}),
  });
}

// ------------------------------------------------------------- public API

test('auto-model public constants and provider helpers', () => {
  assert.equal(AUTO_MODEL_ID, 'auto');
  assert.deepEqual([...AUTO_MODEL_PROVIDERS], ['claude', 'codex', 'antigravity']);
  assert.equal(isAutoModel('auto'), true);
  assert.equal(isAutoModel(' Auto '), true);
  assert.equal(isAutoModel('gpt-6-luna'), false);
  assert.equal(supportsAutoModel('claude'), true);
  assert.equal(supportsAutoModel('codex'), true);
  assert.equal(supportsAutoModel('antigravity'), true);
  assert.equal(supportsAutoModel('grok'), false);
  assert.deepEqual(DEFAULT_AUTO_MODEL_CONFIG, autoConfig('per_turn', 'free', 'balanced'));
  assert.equal(defaultEffortTierFor('lite'), 'low');
  assert.equal(defaultEffortTierFor('standard'), 'medium');
  assert.equal(defaultEffortTierFor('heavy'), 'high');
  assert.equal(defaultEffortTierFor('max'), 'max');
  assert.equal(effortLevelToTier('low'), 'low');
  assert.equal(effortLevelToTier('medium'), 'medium');
  assert.equal(effortLevelToTier('high'), 'high');
  assert.equal(effortLevelToTier('xhigh'), 'max');
  assert.equal(effortLevelToTier('max'), 'max');
  assert.equal(effortLevelToTier('ultra'), 'max');
  assert.equal(effortLevelToTier('persistent'), 'max');
  assert.equal(effortLevelToTier(undefined), undefined);
  assert.equal(GEMINI_KEY_FILE, 'gemini-api-key');
  assert.equal(GEMINI_DECISIONS_URL, 'https://generativelanguage.googleapis.com/v1beta/decisions');
});

// ---------------------------------------------------------------- score

test('auto-model score: four tier boundaries are exact', () => {
  const tiers: AutoTier[] = ['lite', 'standard', 'heavy', 'max'];
  assert.deepEqual(tiers, ['lite', 'standard', 'heavy', 'max']);
  const at = (score: number) => scoreDecision(makeAnswers({ score })).tier;
  assert.equal(at(0), 'lite');
  assert.equal(at(0.69), 'lite');
  assert.equal(at(0.7), 'standard');
  assert.equal(at(1.74), 'standard');
  assert.equal(at(1.75), 'heavy');
  assert.equal(at(2.59), 'heavy');
  assert.equal(at(2.6), 'max');
});

test('auto-model score: context, architecture, clamps, and presets apply independently of reasoning depth', () => {
  const deepButLocal = scoreDecision(makeAnswers({ score: 1.4, reasoning: 1.4, deep: 0.8, kind: 'debugging' }));
  assert.equal(deepButLocal.tier, 'standard');
  assert.equal(deepButLocal.effortTier, 'high');
  const modestDesign = scoreDecision(makeAnswers({ score: 1.4, reasoning: 1.3, broad: 0.8, deep: 0.8, kind: 'architecture' }));
  assert.equal(modestDesign.effectiveScore, 1.7);
  assert.equal(modestDesign.tier, 'standard');
  assert.equal(modestDesign.effortTier, 'high');
  assert.equal(scoreDecision(makeAnswers({ score: 1.55, broad: 0.8 })).tier, 'heavy');
  assert.equal(scoreDecision(makeAnswers({ score: 1.65, kind: 'architecture' })).tier, 'heavy');
  assert.equal(scoreDecision(makeAnswers({ score: 2.9, deep: 0.8, broad: 0.8 })).effectiveScore, 3);
  assert.equal(scoreDecision(makeAnswers({ score: 0.8 }), { preset: 'save_quota' }).tier, 'lite');
  assert.equal(scoreDecision(makeAnswers({ score: 1.5 }), { preset: 'quality_first' }).tier, 'heavy');
  assert.equal(scoreDecision(makeAnswers({ score: 1.5 }), { preset: 'balanced' }).tier, 'standard');
});

test('auto-model score: reasoning depth drives effort independently of model scope', () => {
  const shallowHard = scoreDecision(makeAnswers({ score: 2.65, reasoning: 0.2 }));
  assert.equal(shallowHard.tier, 'max');
  assert.equal(shallowHard.effortTier, 'high');
  assert.equal(shallowHard.effortGuardedBy, 'tier_bounds');
  const deepLocal = scoreDecision(makeAnswers({ score: 0.9, reasoning: 2.4 }));
  assert.equal(deepLocal.tier, 'standard');
  assert.equal(deepLocal.effortTier, 'high');
  assert.equal(deepLocal.effortGuardedBy, 'tier_bounds');
});

test('auto-model score: effort tier boundaries are exact where the coherence envelope allows them', () => {
  const at = (reasoning: number, score: number) => scoreDecision(makeAnswers({ score, reasoning })).effortTier;
  assert.equal(at(0, 1), 'low');
  assert.equal(at(0.69, 1), 'low');
  assert.equal(at(0.7, 1.8), 'medium');
  assert.equal(at(1.54, 1.8), 'medium');
  assert.equal(at(1.55, 1.8), 'high');
  assert.equal(at(2.34, 1.8), 'high');
  assert.equal(at(2.35, 1.8), 'max');
});

test('auto-model score: effort continuation, low-confidence, and hysteresis guards apply on their own axis', () => {
  const continued = scoreDecision(makeAnswers({ score: 1, reasoning: 0.1, continuation: 0.8 }), { turnIndex: 1, prevEffortTier: 'high' });
  assert.equal(continued.effortTier, 'high');
  assert.equal(continued.effortGuardedBy, 'continuation');

  const lowConfidence = scoreDecision(makeAnswers({ score: 1, reasoning: 0.1, reasoningConfidence: 0.54 }));
  assert.equal(lowConfidence.effortTier, 'medium');
  assert.equal(lowConfidence.effortGuardedBy, 'low_confidence');
  assert.equal(scoreDecision(makeAnswers({ score: 1, reasoning: 0.1, reasoningConfidence: 0.55 })).effortTier, 'low');

  const down = scoreDecision(makeAnswers({ score: 1, reasoning: 0.69 }), { turnIndex: 1, prevEffortTier: 'medium' });
  assert.equal(down.effortTier, 'medium');
  assert.equal(down.effortGuardedBy, 'hysteresis');
  const up = scoreDecision(makeAnswers({ score: 1, reasoning: 0.71 }), { turnIndex: 1, prevEffortTier: 'low' });
  assert.equal(up.effortTier, 'low');
  assert.equal(up.effortGuardedBy, 'hysteresis');
});

test('auto-model score: coherence envelope clamps effort inside each model band', () => {
  const lite = scoreDecision(makeAnswers({ score: 0.2, reasoning: 2.4 }));
  assert.equal(lite.tier, 'lite');
  assert.equal(lite.effortTier, 'medium');
  assert.equal(lite.effortGuardedBy, 'tier_bounds');

  const standard = scoreDecision(makeAnswers({ score: 1, reasoning: 2.4 }));
  assert.equal(standard.tier, 'standard');
  assert.equal(standard.effortTier, 'high');
  assert.equal(standard.effortGuardedBy, 'tier_bounds');

  const heavy = scoreDecision(makeAnswers({ score: 1.8, reasoning: 0.1 }));
  assert.equal(heavy.tier, 'heavy');
  assert.equal(heavy.effortTier, 'medium');
  assert.equal(heavy.effortGuardedBy, 'tier_bounds');

  const max = scoreDecision(makeAnswers({ score: 2.65, reasoning: 0.1 }));
  assert.equal(max.tier, 'max');
  assert.equal(max.effortTier, 'high');
  assert.equal(max.effortGuardedBy, 'tier_bounds');
});

test('auto-model score: a legacy answer without reasoning depth falls back to complexity for effort', () => {
  const legacy = makeAnswers({ score: 1.2, deep: 0.8, kind: 'debugging' }) as Partial<DecisionAnswers>;
  delete legacy.reasoning_depth;
  const scored = scoreDecision(legacy as DecisionAnswers);
  assert.equal(scored.tier, 'standard');
  assert.equal(scored.rawEffortScore, 1.75);
  assert.equal(scored.effortTier, 'high');
});

test('auto-model score: low-confidence lite is guarded up to standard', () => {
  const scored: ScoreDecisionResult = scoreDecision(makeAnswers({ score: 0.1, confidence: 0.54 }));
  const modelGuard: ScoreDecisionGuard | undefined = scored.guardedBy;
  assert.equal(scored.tier, 'standard');
  assert.equal(modelGuard, 'low_confidence');
  assert.equal(scoreDecision(makeAnswers({ score: 0.1, confidence: 0.55 })).tier, 'lite');
});

test('auto-model score: a continuation reply does not drop below the previous tier', () => {
  const scored = scoreDecision(makeAnswers({ score: 0.1, continuation: 0.8 }), { turnIndex: 1, prevTier: 'heavy' });
  assert.equal(scored.tier, 'heavy');
  assert.equal(scored.guardedBy, 'continuation');
  assert.equal(scoreDecision(makeAnswers({ score: 0.1, continuation: 0.8 }), { turnIndex: 0, prevTier: 'heavy' }).tier, 'lite');
  assert.equal(scoreDecision(makeAnswers({ score: 0.1, continuation: 0.4 }), { turnIndex: 1, prevTier: 'heavy' }).tier, 'lite');
});

test('auto-model score: hysteresis holds a borderline tier change', () => {
  const down = scoreDecision(makeAnswers({ score: 0.69 }), { turnIndex: 1, prevTier: 'standard' });
  assert.equal(down.tier, 'standard');
  assert.equal(down.guardedBy, 'hysteresis');
  const up = scoreDecision(makeAnswers({ score: 0.71 }), { turnIndex: 1, prevTier: 'lite' });
  assert.equal(up.tier, 'lite');
  assert.equal(up.guardedBy, 'hysteresis');
  assert.equal(scoreDecision(makeAnswers({ score: 0.5 }), { turnIndex: 1, prevTier: 'standard' }).tier, 'lite');
});

test('auto-model score: guards compose and hysteresis never reverses a multi-tier jump', () => {
  const continued = scoreDecision(makeAnswers({ score: 0.1, confidence: 0.4, continuation: 0.9 }), { turnIndex: 1, prevTier: 'heavy' });
  assert.equal(continued.tier, 'heavy');
  assert.equal(continued.guardedBy, 'continuation');
  assert.equal(scoreDecision(makeAnswers({ score: 2.65 }), { turnIndex: 1, prevTier: 'lite' }).tier, 'max');
  assert.equal(scoreDecision(makeAnswers({ score: 1.8 }), { turnIndex: 1, prevTier: 'lite' }).tier, 'heavy');
  assert.equal(scoreDecision(makeAnswers({ score: 2.65 }), { turnIndex: 1, prevTier: 'standard' }).tier, 'max');
});

// ------------------------------------------------------------- input build

test('auto-model input: free mode trims text and previous tail, and never sends images', () => {
  const text = 'x'.repeat(5000);
  const options: BuildDecisionInputOptions = {
    text,
    apiTier: 'free',
    turnIndex: 1,
    prevAssistantTail: 'a'.repeat(500),
    images: ['/tmp/a.png', { path: '/tmp/b.jpg', mediaType: 'image/jpeg' }],
  };
  const input: DecisionInputBlock[] = buildDecisionInput(options);
  assert.equal(input.length, 1);
  assert.equal(input[0]?.type, 'text');
  if (input[0]?.type !== 'text') return;
  const expected = `${'x'.repeat(3000)}\n...\n${'x'.repeat(1000)}`;
  assert.ok(input[0].text.includes(expected));
  assert.ok(input[0].text.includes('attached_images: 2 (not included)'));
  assert.ok(input[0].text.includes('a'.repeat(400)));
  assert.ok(!input[0].text.includes('a'.repeat(401)));
  assert.equal(input.some((block) => block.type === 'image'), false);
});

test('auto-model input: previous assistant tail is sent only after the first turn', () => {
  const first = buildDecisionInput({ text: 'hi', apiTier: 'paid', turnIndex: 0, prevAssistantTail: 'old' });
  const second = buildDecisionInput({ text: 'hi', apiTier: 'paid', turnIndex: 1, prevAssistantTail: 'z'.repeat(900) });
  if (first[0]?.type !== 'text' || second[0]?.type !== 'text') throw new Error('expected text blocks');
  assert.ok(!first[0].text.includes('previous_assistant_tail'));
  assert.ok(second[0].text.includes('z'.repeat(800)));
  assert.ok(!second[0].text.includes('z'.repeat(801)));
});

test('auto-model input: paid mode skips empty images and never reads runner secrets', (t) => {
  const root = tmpHome(t);
  const home = path.join(root, 'home');
  const secrets = path.join(home, 'secrets');
  fs.mkdirSync(secrets, { recursive: true });
  const secret = path.join(secrets, 'runner-token');
  fs.writeFileSync(secret, 'secret-token');
  const hardLink = path.join(root, 'image.png');
  fs.linkSync(secret, hardLink);
  guardRunnerPaths({ secrets: [secrets], home: [home] });
  try {
    const protectedInput = buildDecisionInput({ text: 'hi', apiTier: 'paid', images: [secret, hardLink] });
    assert.equal(protectedInput.some((block) => block.type === 'image'), false);
    const emptyInput = buildDecisionInput({
      text: 'hi',
      apiTier: 'paid',
      images: ['/fake/empty.png', { path: '/fake/blank.png', data: ' \n\t' }],
      readImage: (file) => file === '/fake/empty.png' ? Buffer.alloc(0) : undefined,
    });
    assert.equal(emptyInput.some((block) => block.type === 'image'), false);
  } finally {
    guardRunnerPaths({ secrets: [], home: [] });
  }
});

test('auto-model input: paid mode trims wider and attaches at most four small images', (t) => {
  const home = tmpHome(t);
  const file = path.join(home, 'shot.png');
  const bytes = Buffer.from('tiny png bytes');
  fs.writeFileSync(file, bytes);
  const tiny = Buffer.from('x').toString('base64');
  const large = Buffer.alloc(2 * 1024 * 1024 + 1, 1).toString('base64');
  const input = buildDecisionInput({
    text: 'y'.repeat(13000),
    apiTier: 'paid',
    images: [
      file,
      { path: '/missing.png', data: tiny, mediaType: 'image/png' },
      { path: '/large.png', data: large, mediaType: 'image/png' },
      { path: '/3.png', data: tiny, mediaType: 'image/png' },
      { path: '/4.png', data: tiny, mediaType: 'image/png' },
      { path: '/5.png', data: tiny, mediaType: 'image/png' },
    ],
  });
  if (input[0]?.type !== 'text') throw new Error('expected a text block');
  assert.ok(input[0].text.includes(`${'y'.repeat(9000)}\n...\n${'y'.repeat(3000)}`));
  const images = input.filter((block) => block.type === 'image');
  assert.equal(images.length, 4);
  assert.deepEqual(images[0], { type: 'image', data: bytes.toString('base64'), mime_type: 'image/png', resolution: 'low' });
  assert.ok(images.every((image) => image.type === 'image' && image.resolution === 'low'));
});

// ---------------------------------------------------------------- resolve

test('auto-model resolve: Claude tiers resolve dynamically and Haiku has no effort', () => {
  const account = claudeCatalog();
  const lite: ResolvedRoute | undefined = resolveModelForTier(account, 'lite');
  assert.equal(lite?.model, 'haiku');
  assert.equal(lite?.effort, undefined);
  assert.deepEqual(resolveModelForTier(account, 'standard'), { tier: 'standard', model: 'sonnet', effort: 'medium' });
  assert.deepEqual(resolveModelForTier(account, 'heavy'), { tier: 'heavy', model: 'opus', effort: 'high' });
  assert.equal(resolveModelForTier(account, 'max')?.model, 'claude-fable-5-1[1m]');
  assert.equal(resolveModelForTier(account, 'max')?.effort, 'max');
});

test('auto-model resolve: Claude lite falls back from Haiku to Sonnet with low effort', () => {
  const account = accountFor('claude', [row('sonnet', 'Sonnet', ['low', 'medium'], 'claude-sonnet-4-6')]);
  assert.deepEqual(resolveModelForTier(account, 'lite'), { tier: 'lite', model: 'sonnet', effort: 'low' });
});

test('auto-model resolve: Codex and Gemini tiers use live catalog rows and clamp effort', () => {
  const codex = codexCatalog();
  assert.deepEqual(resolveModelForTier(codex, 'lite'), { tier: 'lite', model: 'gpt-6-luna', effort: 'low' });
  assert.deepEqual(resolveModelForTier(codex, 'standard'), { tier: 'standard', model: 'gpt-6.2-sol', effort: 'medium' });
  assert.deepEqual(resolveModelForTier(codex, 'heavy'), { tier: 'heavy', model: 'gpt-6.3-astra', effort: 'high' });
  assert.deepEqual(resolveModelForTier(codex, 'max'), { tier: 'max', model: 'gpt-6.3-astra', effort: 'xhigh' });

  const gemini = geminiCatalog();
  assert.deepEqual(resolveModelForTier(gemini, 'lite'), { tier: 'lite', model: 'gemini-4-hydrogen', effort: 'low' });
  assert.deepEqual(resolveModelForTier(gemini, 'standard'), { tier: 'standard', model: 'gemini-4-neon', effort: 'medium' });
  assert.deepEqual(resolveModelForTier(gemini, 'heavy'), { tier: 'heavy', model: 'gemini-4-carbon', effort: 'high' });
  assert.deepEqual(resolveModelForTier(gemini, 'max'), { tier: 'max', model: 'gemini-4-carbon', effort: 'high' });
});

test('auto-model resolve: non-diagonal Standard × High routes keep each provider catalog model', () => {
  const effortTier: AutoEffortTier = 'high';
  assert.deepEqual(resolveModelForTier(geminiCatalog(), 'standard', { effortTier }), { tier: 'standard', model: 'gemini-4-neon', effort: 'high' });
  assert.deepEqual(resolveModelForTier(claudeCatalog(), 'standard', { effortTier }), { tier: 'standard', model: 'sonnet', effort: 'high' });
  assert.deepEqual(resolveModelForTier(codexCatalog(), 'standard', { effortTier }), { tier: 'standard', model: 'gpt-6.2-sol', effort: 'high' });
});

test('auto-model resolve: non-diagonal Standard × Low and Heavy × Medium routes resolve independently', () => {
  assert.deepEqual(resolveModelForTier(geminiCatalog(), 'standard', { effortTier: 'low' }), { tier: 'standard', model: 'gemini-4-neon', effort: 'low' });
  assert.deepEqual(resolveModelForTier(geminiCatalog(), 'heavy', { effortTier: 'medium' }), { tier: 'heavy', model: 'gemini-4-carbon', effort: 'medium' });
  assert.deepEqual(resolveModelForTier(claudeCatalog(), 'heavy', { effortTier: 'medium' }), { tier: 'heavy', model: 'opus', effort: 'medium' });
});

test('auto-model resolve: coherence-clamped lite effort still leaves Claude Haiku without effort', () => {
  const scored = scoreDecision(makeAnswers({ score: 0.2, reasoning: 2.4 }));
  assert.equal(scored.tier, 'lite');
  assert.equal(scored.effortTier, 'medium');
  const effortGuard: EffortDecisionGuard | undefined = scored.effortGuardedBy;
  assert.equal(effortGuard, 'tier_bounds');
  assert.deepEqual(resolveModelForTier(claudeCatalog(), scored.tier, { effortTier: scored.effortTier }), { tier: 'lite', model: 'haiku' });
});

test('auto-model resolve: unprobed Antigravity catalogs never receive unsupported max effort', () => {
  const unprobed = accountFor('antigravity', [row('gemini-4-carbon', 'Gemini 4 Carbon', undefined)]);
  assert.deepEqual(resolveModelForTier(unprobed, 'max', { effortTier: 'max' }), { tier: 'max', model: 'gemini-4-carbon', effort: 'high' });
});

test('auto-model resolve: a dry model window moves to the next candidate', () => {
  const account = claudeCatalog();
  account.usage = {
    readAt: new Date().toISOString(),
    source: 'live',
    windows: [{ kind: 'weekly_model', title: 'Weekly Opus', remainingPercent: 0, resetsAt: '2099-01-01T00:00:00Z' }],
  };
  const resolved = resolveModelForTier(account, 'heavy', { now: Date.parse('2026-12-19T00:00:00Z') });
  assert.equal(resolved?.model, 'claude-fable-5-1[1m]');
  assert.equal(resolved?.quotaFallback, true);
});

test('auto-model resolve: cataloged overrides win and unknown override models are ignored', () => {
  const account = codexCatalog();
  const override: AutoModelRouteOverride = { model: 'gpt-6.2-sol', effort: 'high' };
  const overrides: AutoModelProviderRoutes = { max: override };
  const overridden = resolveModelForTier(account, 'max', { overrides });
  assert.deepEqual(overridden, { tier: 'max', model: 'gpt-6.2-sol', effort: 'high', overridden: true });
  const ignored = resolveModelForTier(account, 'max', { overrides: { max: { model: 'not-in-catalog', effort: 'low' } } });
  assert.equal(ignored?.model, 'gpt-6.3-astra');
  assert.equal(ignored?.overridden, undefined);
});

test('auto-model resolve: an explicit ultra or persistent override is kept when the model supports it', () => {
  const account = accountFor('codex', [
    row('gpt-6.3-astra', 'GPT-6.3-Astra', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']),
  ]);
  for (const effort of ['ultra', 'persistent'] as const) {
    assert.equal(resolveModelForTier(account, 'max', { overrides: { max: { model: 'gpt-6.3-astra', effort } } })?.effort, effort);
  }
});

// ---------------------------------------------------------------- client

test('auto-model client: posts the decision request and parses answers', async () => {
  const seen: { url: unknown; init?: RequestInit }[] = [];
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    seen.push({ url, init });
    return decisionResponse();
  }) as typeof fetch;
  const input = buildDecisionInput({ text: 'hello' });
  const questions: Record<string, DecisionQuestion> = AUTO_DECISION_QUESTIONS;
  const request: CallGeminiDecisionsOptions = { apiKey: 'secret-key', input, questions, fetchImpl };
  const result: DecisionCallResult = await callGeminiDecisions(request);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.answers.complexity.score, 1);
    assert.equal(result.inputTokens, 123);
  }
  assert.equal(seen[0]?.url, GEMINI_DECISIONS_URL);
  assert.equal(seen[0]?.init?.method, 'POST');
  const headers = seen[0]?.init?.headers as Record<string, string>;
  assert.equal(headers['Content-Type'], 'application/json');
  assert.equal(headers['x-goog-api-key'], 'secret-key');
  const body = JSON.parse(String(seen[0]?.init?.body)) as { model: string; input: unknown; questions: unknown };
  assert.equal(body.model, GEMINI_DECISION_MODEL);
  assert.deepEqual(body.input, input);
  assert.deepEqual(body.questions, AUTO_DECISION_QUESTIONS);
});

test('auto-model client: 429 and 500 are failure results, not exceptions', async () => {
  for (const [status, reason] of [[429, 'rate_limit'], [500, 'http_error']] as const satisfies readonly (readonly [number, DecisionFailureReason])[]) {
    const fetchImpl = (async () => new Response('no', { status })) as typeof fetch;
    const result = await callGeminiDecisions({ apiKey: 'k', input: [], questions: AUTO_DECISION_QUESTIONS, fetchImpl });
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.reason, reason);
      assert.equal(result.status, status);
    }
  }
});

test('auto-model client: timeout and blocked responses are failure results', async () => {
  const stalled = (async (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  })) as typeof fetch;
  const timeout = await callGeminiDecisions({ apiKey: 'k', input: [], questions: AUTO_DECISION_QUESTIONS, timeoutMs: 10, fetchImpl: stalled });
  assert.equal(timeout.ok, false);
  if (!timeout.ok) assert.equal(timeout.reason, 'timeout');

  const blocked = await callGeminiDecisions({
    apiKey: 'k',
    input: [],
    questions: AUTO_DECISION_QUESTIONS,
    fetchImpl: (async () => new Response(JSON.stringify({ prompt_feedback: { block_reason: 'SAFETY' } }))) as typeof fetch,
  });
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.reason, 'blocked');
});

test('auto-model client: a response body stalled past the timeout is a timeout, not bad JSON', async () => {
  const hangingBody = (async () => ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: () => new Promise(() => {}),
  }) as Response) as typeof fetch;
  const result = await callGeminiDecisions({ apiKey: 'k', input: [], questions: AUTO_DECISION_QUESTIONS, timeoutMs: 10, fetchImpl: hangingBody });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'timeout');
});

test('auto-model client: malformed answers are a bad response', async () => {
  const fetchImpl = (async () => new Response(JSON.stringify({ answers: { complexity: { score: 'high' } } }))) as typeof fetch;
  const result = await callGeminiDecisions({ apiKey: 'k', input: [], questions: AUTO_DECISION_QUESTIONS, fetchImpl });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'bad_response');
});

test('auto-model client: key test sends one minimal noul question', async () => {
  const seen: unknown[] = [];
  const result = await testGeminiDecisionKey({
    apiKey: 'k',
    fetchImpl: (async (_url: unknown, init?: RequestInit) => {
      seen.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ answers: { test: { noul: 1, confidence: 0.99 } } }));
    }) as typeof fetch,
  });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.answers.test.noul, 1);
  const body = seen[0] as { questions: Record<string, unknown> };
  assert.deepEqual(Object.keys(body.questions), ['test']);
});

test('auto-model usage: direct usage entries append without throwing', (t) => {
  const home = tmpHome(t);
  const entry: AutoModelUsageEntry = { ok: true, ms: 7, inputTokens: 3 };
  recordAutoModelUsage(home, entry);
  const line = JSON.parse(fs.readFileSync(ledgerPath(home), 'utf8').trim()) as Record<string, unknown>;
  assert.equal(line.feature, 'auto-model');
  assert.equal(line.ok, true);
  assert.equal(line.ms, 7);
  assert.equal(line.inputTokens, 3);
});

test('auto-model key file: writes 0600, reads, hints, prefers file, and deletes', (t) => {
  const home = tmpHome(t);
  writeGeminiApiKey(home, 'abcdefgh1234');
  const file = path.join(home, 'secrets', 'gemini-api-key');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  assert.equal(geminiApiKey(home, {}), 'abcdefgh1234');
  assert.deepEqual(geminiKeyHint(home, {}), { hasKey: true, source: 'file', hint: '••••1234' });
  assert.equal(geminiApiKey(home, { GEMINI_API_KEY: 'env-env-env' }), 'abcdefgh1234');
  writeGeminiApiKey(home, null);
  assert.equal(fs.existsSync(file), false);
  assert.equal(geminiApiKey(home, { GEMINI_API_KEY: 'env-env-env' }), 'env-env-env');
  assert.deepEqual(geminiKeyHint(home, { GEMINI_API_KEY: 'env-env-env' }), { hasKey: true, source: 'env', hint: '••••-env' });
  assert.deepEqual(geminiKeyHint(home, {}), { hasKey: false });
});

// --------------------------------------------------------------- routing

test('auto-model routeTurn: private folders fall back without any network call or ledger line', async (t) => {
  const home = tmpHome(t);
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return decisionResponse();
  }) as typeof fetch;
  const options: RouteTurnOptions = {
    home,
    account: codexCatalog(),
    text: 'secret work',
    cwd: '/work/client/app',
    privateFolders: ['/work/client'],
    apiKey: 'key',
    fetchImpl,
  };
  const result: AutoRouteResult | undefined = await routeTurn(options);
  assert.equal(calls, 0);
  assert.equal(result?.source, 'fallback');
  assert.equal(result?.fallbackReason, 'private_folder');
  assert.equal(result?.effortTier, 'medium');
  assert.equal(result?.model, 'gpt-6.2-sol');
  assert.match(result?.note ?? '', /Auto fallback → GPT-6\.2-Sol · Medium \(private folder\)/);
  assert.equal(fs.existsSync(ledgerPath(home)), false);
  assert.equal(isPrivateFolder('/work/client-other', ['/work/client']), false);
});

test('auto-model private folder: links and platform case folding cannot bypass protection', (t) => {
  const root = tmpHome(t);
  const real = path.join(root, 'RealSecret');
  const link = path.join(root, 'linked');
  fs.mkdirSync(real, { recursive: true });
  try {
    fs.symlinkSync(real, link, 'dir');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('symlinks need permission here');
      return;
    }
    throw error;
  }
  assert.equal(isPrivateFolder(path.join(link, 'future', 'tail'), [real]), true);
  assert.equal(isPrivateFolder(path.join(real, 'inside'), [link]), true);
  assert.equal(isPrivateFolder(path.join(root, 'RealSecretOther'), [real]), false);
  if (process.platform === 'darwin' || process.platform === 'win32') {
    const mixed = path.join(root, 'realsecret', 'inside');
    assert.equal(isPrivateFolder(mixed, [real]), true);
  }
});

test('auto-model routeTurn: first_turn_only reuses the first route without another decision call', async (t) => {
  const home = tmpHome(t);
  let calls = 0;
  const result = await routeTurn({
    home,
    account: codexCatalog(),
    text: 'yes, do that',
    turnIndex: 1,
    prevModel: 'gpt-6.2-sol',
    prevEffort: 'medium',
    prevTier: 'standard',
    config: autoConfig('first_turn_only', 'free', 'balanced'),
    apiKey: 'key',
    fetchImpl: (async () => {
      calls++;
      return decisionResponse();
    }) as typeof fetch,
  });
  assert.equal(calls, 0);
  assert.deepEqual(result, { model: 'gpt-6.2-sol', effort: 'medium', tier: 'standard', effortTier: 'medium', source: 'sticky_first_turn', note: '' });
});

test('auto-model routeTurn: first_turn_only rejects a stale, foreign, or auto previous model', async (t) => {
  const home = tmpHome(t);
  for (const prevModel of ['sonnet', 'auto']) {
    let calls = 0;
    const result = await routeTurn({
      home,
      account: codexCatalog(),
      text: 'continue',
      turnIndex: 1,
      prevModel,
      prevEffort: 'medium',
      prevTier: 'standard',
      config: autoConfig('first_turn_only', 'free', 'balanced'),
      apiKey: 'key',
      fetchImpl: (async () => {
        calls++;
        return decisionResponse();
      }) as typeof fetch,
    });
    assert.equal(calls, 1, prevModel);
    assert.equal(result?.source, 'auto', prevModel);
    assert.notEqual(result?.model, prevModel === 'auto' ? 'auto' : 'sonnet');
    assert.equal(result?.model, 'gpt-6.2-sol');
  }
});

test('auto-model routeTurn: API failure fails open to standard and records usage', async (t) => {
  const home = tmpHome(t);
  const result = await routeTurn({
    home,
    account: codexCatalog(),
    text: 'implement the thing',
    apiKey: 'key',
    fetchImpl: (async () => new Response('broken', { status: 500 })) as typeof fetch,
  });
  assert.equal(result?.source, 'fallback');
  assert.equal(result?.fallbackReason, 'http_error');
  assert.equal(result?.effortTier, 'medium');
  assert.equal(result?.model, 'gpt-6.2-sol');
  const lines = fs.readFileSync(ledgerPath(home), 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]?.feature, 'auto-model');
  assert.equal(lines[0]?.job, 'decide');
  assert.equal(lines[0]?.model, GEMINI_DECISION_MODEL);
  assert.equal(lines[0]?.ok, false);
  assert.equal(lines[0]?.outputTokens, 0);
});

test('auto-model routeTurn: a successful decision routes and writes a concise note', async (t) => {
  const home = tmpHome(t);
  const result = await routeTurn({
    home,
    account: codexCatalog(),
    text: 'what does this one function do?',
    apiKey: 'key',
    fetchImpl: (async () => decisionResponse(makeAnswers({ score: 0.2, kind: 'chat_qa' }))) as typeof fetch,
  });
  assert.equal(result?.source, 'auto');
  assert.equal(result?.tier, 'lite');
  assert.equal(result?.model, 'gpt-6-luna');
  assert.equal(result?.effort, 'low');
  assert.match(result?.note ?? '', /^Auto → GPT-6-Luna · Low \(Lite · score 0\.20 \/ effort 0\.20 · \d+ms\)$/);
  const line = JSON.parse(fs.readFileSync(ledgerPath(home), 'utf8').trim()) as { ok: boolean; inputTokens?: number };
  assert.equal(line.ok, true);
  assert.equal(line.inputTokens, 123);
});

test('auto-model routeTurn: Standard × High is an independent non-diagonal route on every provider', async (t) => {
  const home = tmpHome(t);
  const answers = makeAnswers({ score: 1.0, reasoning: 1.8, deep: 0.85, kind: 'debugging' });
  const cases = [
    [geminiCatalog(), 'gemini-4-neon'],
    [claudeCatalog(), 'sonnet'],
    [codexCatalog(), 'gpt-6.2-sol'],
  ] as const;
  for (const [account, model] of cases) {
    const result = await routeTurn({
      home,
      account,
      text: 'a localized but subtle race needs root-cause analysis',
      apiKey: 'key',
      fetchImpl: (async () => decisionResponse(answers)) as typeof fetch,
    });
    assert.equal(result?.tier, 'standard');
    assert.equal(result?.effortTier, 'high');
    assert.equal(result?.effortGuardedBy, 'tier_bounds');
    assert.equal(result?.model, model);
    assert.equal(result?.effort, 'high');
  }
});

test('auto-model routeTurn: Standard × Low and Heavy × Medium are independent non-diagonal routes', async (t) => {
  const home = tmpHome(t);
  const standardLow = await routeTurn({
    home,
    account: geminiCatalog(),
    text: 'small localized edit',
    apiKey: 'key',
    fetchImpl: (async () => decisionResponse(makeAnswers({ score: 0.9, reasoning: 0.2 }))) as typeof fetch,
  });
  assert.equal(standardLow?.tier, 'standard');
  assert.equal(standardLow?.effortTier, 'low');
  assert.equal(standardLow?.model, 'gemini-4-neon');
  assert.equal(standardLow?.effort, 'low');

  const answers = makeAnswers({ score: 1.6, broad: 0.9, reasoning: 0.9, deep: 0.1 });
  for (const [account, model] of [[geminiCatalog(), 'gemini-4-carbon'], [claudeCatalog(), 'opus']] as const) {
    const result = await routeTurn({
      home,
      account,
      text: 'broad but mechanically clear refactor',
      apiKey: 'key',
      fetchImpl: (async () => decisionResponse(answers)) as typeof fetch,
    });
    assert.equal(result?.tier, 'heavy');
    assert.equal(result?.effortTier, 'medium');
    assert.equal(result?.model, model);
    assert.equal(result?.effort, 'medium');
  }
});

test('auto-model routeTurn: no key never calls the API and falls back to standard', async (t) => {
  const home = tmpHome(t);
  let calls = 0;
  const result = await routeTurn({
    home,
    account: codexCatalog(),
    text: 'hello',
    env: {},
    fetchImpl: (async () => {
      calls++;
      return decisionResponse();
    }) as typeof fetch,
  });
  assert.equal(calls, 0);
  assert.equal(result?.fallbackReason, 'no_key');
  assert.equal(result?.effortTier, 'medium');
  assert.equal(result?.model, 'gpt-6.2-sol');
});

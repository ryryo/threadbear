import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteFileSync } from '../fsutil.ts';
import { Ledger } from '../models/ledger.ts';
import type { DecisionAnswers, DecisionInputBlock, DecisionQuestion } from './score.ts';

export const GEMINI_DECISIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/decisions';
export const GEMINI_DECISION_MODEL = 'gemini-decision-2';
export const GEMINI_KEY_FILE = 'gemini-api-key';

export type DecisionFailureReason = 'rate_limit' | 'http_error' | 'blocked' | 'bad_response' | 'timeout' | 'network_error';

type DecisionCallSuccess<TAnswers = DecisionAnswers> = {
  ok: true;
  answers: TAnswers;
  ms: number;
  inputTokens?: number;
};

type DecisionCallFailure = {
  ok: false;
  reason: DecisionFailureReason;
  ms: number;
  status?: number;
  error?: string;
};

export type DecisionCallResult<TAnswers = DecisionAnswers> = DecisionCallSuccess<TAnswers> | DecisionCallFailure;

function keyFile(home: string): string {
  return path.join(home, 'secrets', GEMINI_KEY_FILE);
}

function readKeyFile(home: string): string | undefined {
  try {
    const key = fs.readFileSync(keyFile(home), 'utf8').trim();
    return key || undefined;
  } catch {
    return undefined;
  }
}

export function geminiApiKey(home: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const file = readKeyFile(home);
  if (file) return file;
  const fromEnv = env.GEMINI_API_KEY?.trim();
  return fromEnv || undefined;
}

export function geminiKeyHint(home: string, env: NodeJS.ProcessEnv = process.env): { hasKey: boolean; source?: 'file' | 'env'; hint?: string } {
  const file = readKeyFile(home);
  const key = file ?? env.GEMINI_API_KEY?.trim();
  if (!key) return { hasKey: false };
  return {
    hasKey: true,
    source: file ? 'file' : 'env',
    hint: key.length >= 8 ? `••••${key.slice(-4)}` : '••••',
  };
}

export function writeGeminiApiKey(home: string, key: string | null): void {
  const secrets = path.join(home, 'secrets');
  const file = keyFile(home);
  if (key === null) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(secrets, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(secrets, 0o700);
  } catch {
    // Windows has no Unix mode bits; the runner makes the folder private there.
  }
  atomicWriteFileSync(file, `${key.trim()}\n`, 0o600);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // As above, mode bits are best-effort off Unix.
  }
}

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function answersValid(value: unknown, questions: Record<string, DecisionQuestion>): boolean {
  if (!isObject(value)) return false;
  for (const [key, question] of Object.entries(questions)) {
    const answer = value[key];
    if (!isObject(answer) || !finiteNumber(answer.confidence)) return false;
    if (question.type === 'score' && !finiteNumber(answer.score)) return false;
    if (question.type === 'noul' && !finiteNumber(answer.noul)) return false;
    if (question.type === 'choice' && typeof answer.choice !== 'string') return false;
  }
  return true;
}

function numberField(object: unknown, names: readonly string[]): number | undefined {
  if (!isObject(object)) return undefined;
  for (const name of names) {
    const value = object[name];
    if (finiteNumber(value)) return value;
  }
  return undefined;
}

function inputTokensOf(body: JsonObject): number | undefined {
  const usage = body.usageMetadata ?? body.usage;
  return numberField(usage, ['promptTokenCount', 'prompt_tokens', 'inputTokens', 'input_tokens']);
}

function blockReasonOf(body: JsonObject): string | undefined {
  const feedback = body.prompt_feedback ?? body.promptFeedback;
  if (!isObject(feedback)) return undefined;
  const reason = feedback.block_reason ?? feedback.blockReason;
  return typeof reason === 'string' && reason ? reason : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type CallGeminiDecisionsOptions = {
  apiKey: string;
  input: DecisionInputBlock[];
  questions: Record<string, DecisionQuestion>;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  url?: string;
};

// One Decision 2 call. This is a control-plane call, so every failure is
// data for the caller's fallback path rather than an exception.
export async function callGeminiDecisions<TAnswers = DecisionAnswers>(opts: CallGeminiDecisionsOptions): Promise<DecisionCallResult<TAnswers>> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? 2500;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = opts.url ?? GEMINI_DECISIONS_URL;
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const ms = () => Date.now() - started;
  const failure = (reason: DecisionFailureReason, extra: { status?: number; error?: string } = {}): DecisionCallFailure => ({
    ok: false,
    reason,
    ms: ms(),
    ...(extra.status !== undefined ? { status: extra.status } : {}),
    ...(extra.error ? { error: extra.error } : {}),
  });

  const redact = (text: string) => (opts.apiKey ? text.replaceAll(opts.apiKey, '[REDACTED]') : text);
  const abortFromCaller = () => controller.abort(opts.signal?.reason);
  try {
    if (opts.signal?.aborted) return failure('network_error', { error: 'aborted' });
    opts.signal?.addEventListener('abort', abortFromCaller, { once: true });
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error(`Gemini Decisions timed out after ${timeoutMs}ms`));
        reject(new Error(`Gemini Decisions timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const run = async (): Promise<DecisionCallResult<TAnswers>> => {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': opts.apiKey },
        body: JSON.stringify({ model: GEMINI_DECISION_MODEL, input: opts.input, questions: opts.questions }),
        signal: controller.signal,
      });

      if (response.status === 429) return failure('rate_limit', { status: response.status, error: redact(response.statusText) });
      if (!response.ok) return failure('http_error', { status: response.status, error: redact(response.statusText) });

      let body: unknown;
      try {
        body = await response.json();
      } catch (error) {
        if (timedOut) return failure('timeout', { error: redact(errorMessage(error)) });
        if (opts.signal?.aborted) return failure('network_error', { error: 'aborted' });
        return failure('bad_response', { error: 'response was not JSON' });
      }
      if (!isObject(body)) return failure('bad_response', { error: 'response was not a JSON object' });
      const blocked = blockReasonOf(body);
      if (blocked) return failure('blocked', { error: blocked });
      const answers = body.answers ?? body.decisions;
      if (!answersValid(answers, opts.questions)) return failure('bad_response', { error: 'answers were missing or malformed' });
      const inputTokens = inputTokensOf(body);
      return {
        ok: true,
        answers: answers as TAnswers,
        ms: ms(),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
      };
    };
    const pending = run();
    // Prevent unhandled rejection if the underlying fetch/body fails after timeout wins the race.
    void pending.catch(() => undefined);
    return await Promise.race([pending, timeout]);
  } catch (error) {
    return failure(timedOut ? 'timeout' : 'network_error', { error: redact(errorMessage(error)) });
  } finally {
    if (timer) clearTimeout(timer);
    opts.signal?.removeEventListener('abort', abortFromCaller);
  }
}

type KeyTestAnswers = { test: { noul: number; confidence: number } };

export function testGeminiDecisionKey(opts: { apiKey: string; timeoutMs?: number; fetchImpl?: typeof fetch; url?: string }): Promise<DecisionCallResult<KeyTestAnswers>> {
  return callGeminiDecisions<KeyTestAnswers>({
    apiKey: opts.apiKey,
    input: [{ type: 'text', text: 'Answer whether one equals one.' }],
    questions: {
      test: {
        type: 'noul',
        instructions: 'Is one equal to one?',
        criteria: { true_description: 'One equals one.', false_description: 'One does not equal one.' },
      },
    },
    timeoutMs: opts.timeoutMs ?? 5000,
    fetchImpl: opts.fetchImpl,
    url: opts.url,
  });
}

export type AutoModelUsageEntry = {
  ok: boolean;
  ms: number;
  inputTokens?: number;
  error?: string;
};

export function recordAutoModelUsage(home: string, entry: AutoModelUsageEntry): void {
  try {
    new Ledger(home).add({
      ts: new Date().toISOString(),
      feature: 'auto-model',
      job: 'decide',
      model: GEMINI_DECISION_MODEL,
      ok: entry.ok,
      ms: entry.ms,
      ...(entry.inputTokens !== undefined ? { inputTokens: entry.inputTokens } : {}),
      outputTokens: 0,
      ...(entry.error ? { error: entry.error } : {}),
    });
  } catch {
    // The ledger is a record; routing must never fail because it could not append.
  }
}

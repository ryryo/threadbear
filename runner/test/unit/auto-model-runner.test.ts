import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FakeAccounts, makeHarness, tick, tmpDir } from '../helpers/fakes.ts';
import type { Account, EffortLevel, ModelChoice } from '../../src/protocol.ts';
import { SettingsService, settingsMethods } from '../../src/settings.ts';
import { GEMINI_KEY_FILE, writeGeminiApiKey, type DecisionAnswers } from '../../src/auto-model/index.ts';

function row(id: string, title: string, effortLevels?: EffortLevel[], model = id): ModelChoice {
  return { id, model, title, ...(effortLevels ? { effortLevels } : {}) };
}

const CODEX_AUTO_ACCOUNT: Account = {
  id: 'codex-main',
  provider: 'codex',
  title: 'Codex · main@example.com',
  configDir: '/tmp/codex-main',
  defaultModel: 'gpt-6.2-sol',
  models: [
    row('gpt-6-luna', 'GPT-6-Luna', ['low', 'medium']),
    row('gpt-6.2-sol', 'GPT-6.2-Sol', ['low', 'medium', 'high']),
    row('gpt-6.3-astra', 'GPT-6.3-Astra', ['medium', 'high', 'xhigh']),
  ],
};

const CLAUDE_AUTO_ACCOUNT: Account = {
  id: 'claude-main',
  provider: 'claude',
  title: 'main@example.com',
  configDir: '/tmp/claude-main',
  defaultModel: 'sonnet',
  models: [
    row('haiku', 'Haiku', undefined, 'claude-haiku-5-5'),
    row('sonnet', 'Sonnet', ['low', 'medium', 'high'], 'claude-sonnet-4-6'),
    row('opus', 'Opus', ['low', 'medium', 'high', 'max'], 'claude-opus-5-5'),
  ],
};

function decisionPayload(opts: { score: number; confidence?: number; reasoning?: number; reasoningConfidence?: number; deep?: number; broad?: number; continuation?: number; kind?: string }): Response {
  const answers: DecisionAnswers = {
    complexity: { score: opts.score, confidence: opts.confidence ?? 0.9 },
    reasoning_depth: { score: opts.reasoning ?? opts.score, confidence: opts.reasoningConfidence ?? opts.confidence ?? 0.9 },
    needs_deep_reasoning: { noul: opts.deep ?? 0, confidence: 0.9 },
    needs_broad_context: { noul: opts.broad ?? 0, confidence: 0.9 },
    is_continuation_reply: { noul: opts.continuation ?? 0, confidence: 0.9 },
    task_kind: { choice: opts.kind ?? 'standard_dev', confidence: 0.9 },
  };
  return new Response(JSON.stringify({ answers, usageMetadata: { promptTokenCount: 90 } }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

test('auto-model runner: cold start routes Lite, turn 2 upgrades live session to Heavy, turn 3 keeps Heavy via continuation', async () => {
  const home = tmpDir();
  const cwd = tmpDir();
  writeGeminiApiKey(home, 'AIzaSyTestRunnerKey1234');

  const replies = [
    decisionPayload({ score: 0.2, kind: 'quick_edit' }), // Turn 1: Lite
    decisionPayload({ score: 1.8, deep: 0.2, kind: 'architecture' }), // Turn 2: Heavy
    decisionPayload({ score: 0.1, continuation: 0.9, kind: 'chat_qa' }), // Turn 3: continuation -> stays Heavy
  ];
  let fetchCalls = 0;
  const autoModelFetch: typeof fetch = async () => replies[fetchCalls++]!;

  const h = makeHarness(home, {}, {
    accounts: new FakeAccounts([CLAUDE_AUTO_ACCOUNT, CODEX_AUTO_ACCOUNT]),
    autoModelFetch,
  });

  // Turn 1 (cold start)
  const created = h.runner.create({ text: 'fix typo in readme', cwd, accountId: 'codex-main', model: 'auto' });
  assert.equal(created.thread.model, 'auto');
  assert.equal(created.thread.effort, undefined);
  await tick(10);

  assert.equal(fetchCalls, 1);
  assert.equal(h.codex.sessions.length, 1);
  const s = h.codex.sessions[0]!;
  assert.equal(s.opts.model, 'gpt-6-luna', 'cold start uses resolved Lite model, never literal auto');
  assert.equal(s.opts.effort, 'low');
  assert.notEqual(s.opts.model, 'auto');

  const notes1 = h.events(created.thread.id).filter((e) => e.type === 'system.note').map((e) => e.text as string);
  assert.ok(notes1.some((n) => n.includes('Auto →') && n.includes('GPT-6-Luna') && n.includes('Lite')), `expected auto note, got ${JSON.stringify(notes1)}`);

  s.init('native-codex-1', 'gpt-6-luna');
  s.effort('low');
  s.text('m1', 'Fixed the typo in README.md.');
  s.result('completed');
  await tick(6);

  // Thread still has synthetic model='auto'
  const after1 = h.runner.get(created.thread.id);
  assert.equal(after1.model, 'auto');
  assert.equal(after1.modelInUse, 'gpt-6-luna');
  assert.equal(after1.effortInUse, 'low');

  // Turn 2 (live session switches model & effort in-place, no new session)
  h.runner.send(created.thread.id, 'redesign the distributed locking protocol across all services');
  await tick(10);

  assert.equal(fetchCalls, 2);
  assert.equal(h.codex.sessions.length, 1, 'must reuse the same live session');
  assert.deepEqual(s.models, ['gpt-6.3-astra']);
  assert.deepEqual(s.efforts, ['high']);

  s.text('m2', 'Here is the distributed lock redesign plan.');
  s.result('completed');
  await tick(6);

  // Turn 3 (short continuation reply keeps Heavy tier -> no setModel/setEffort downgrade)
  h.runner.send(created.thread.id, 'ok go ahead');
  await tick(10);

  assert.equal(fetchCalls, 3);
  assert.equal(h.codex.sessions.length, 1);
  assert.deepEqual(s.models, ['gpt-6.3-astra'], 'continuation guard keeps Heavy without downgrading');
  assert.deepEqual(s.efforts, ['high']);
  s.result('completed');
  await tick(4);
});

test('auto-model runner: Standard × High is kept on a short continuation reply', async () => {
  const home = tmpDir();
  const cwd = tmpDir();
  writeGeminiApiKey(home, 'AIzaSyTestStandardHigh1234');

  const replies = [
    decisionPayload({ score: 1.0, reasoning: 1.8, deep: 0.85, kind: 'debugging' }),
    decisionPayload({ score: 0.1, reasoning: 0.1, continuation: 0.9, kind: 'chat_qa' }),
  ];
  let fetchCalls = 0;
  const autoModelFetch: typeof fetch = async () => replies[fetchCalls++]!;

  const h = makeHarness(home, {}, {
    accounts: new FakeAccounts([CODEX_AUTO_ACCOUNT]),
    autoModelFetch,
  });

  const created = h.runner.create({ text: 'debug a subtle but localized race', cwd, accountId: 'codex-main', model: 'auto' });
  await tick(10);

  assert.equal(fetchCalls, 1);
  const s = h.codex.sessions[0]!;
  assert.equal(s.opts.model, 'gpt-6.2-sol');
  assert.equal(s.opts.effort, 'high');
  const notes = h.events(created.thread.id).filter((e) => e.type === 'system.note').map((e) => e.text as string);
  assert.ok(notes.some((n) => /Standard · score 1\.00 \/ effort 2\.35/.test(n)), `expected two-axis note, got ${JSON.stringify(notes)}`);

  s.init('native-codex-standard-high', 'gpt-6.2-sol');
  s.effort('high');
  s.text('m1', 'Found the localized race.');
  s.result('completed');
  await tick(6);

  h.runner.send(created.thread.id, 'ok go ahead');
  await tick(10);

  assert.equal(fetchCalls, 2);
  assert.equal(h.codex.sessions.length, 1);
  assert.deepEqual(s.models, [], 'continuation keeps the Standard model without a downgrade');
  assert.deepEqual(s.efforts, [], 'continuation keeps High effort instead of dropping to Medium');
  s.result('completed');
  await tick(4);
});

test('auto-model runner: Claude Lite selects Haiku without effort, and Runner.update never passes literal auto to CLI', async () => {
  const home = tmpDir();
  const cwd = tmpDir();
  writeGeminiApiKey(home, 'AIzaSyTestClaudeKey5678');

  const autoModelFetch: typeof fetch = async () => decisionPayload({ score: 0.15, kind: 'chat_qa' });
  const h = makeHarness(home, {}, {
    accounts: new FakeAccounts([CLAUDE_AUTO_ACCOUNT, CODEX_AUTO_ACCOUNT]),
    autoModelFetch,
  });

  const created = h.runner.create({ text: 'what does git rebase do?', cwd, accountId: 'claude-main', model: 'auto' });
  await tick(10);

  const s = h.adapter.sessions[0]!;
  assert.equal(s.opts.model, 'haiku');
  assert.equal(s.opts.effort, undefined, 'Claude Lite Haiku omits effort');
  s.init('native-claude-1', 'haiku');
  s.result('completed');
  await tick(6);

  // Switch away from auto to explicit sonnet -> clears autoState and sends setModel('sonnet')
  h.runner.update({ threadId: created.thread.id, model: 'sonnet', effort: 'medium' });
  await tick(4);
  assert.deepEqual(s.models, ['sonnet']);
  assert.deepEqual(s.efforts, ['medium']);

  // Switch back to auto -> must NOT call s.setModel('auto')
  h.runner.update({ threadId: created.thread.id, model: 'auto' });
  await tick(4);
  assert.deepEqual(s.models, ['sonnet'], 'switching to auto must not pass literal auto to live CLI');
  assert.equal(h.runner.get(created.thread.id).model, 'auto');
  assert.equal(h.runner.get(created.thread.id).effort, undefined);
});

test('auto-model runner: first_turn_only skips Decision 2 API call on Turn 2+', async () => {
  const home = tmpDir();
  const cwd = tmpDir();
  writeGeminiApiKey(home, 'AIzaSyTestFirstTurn9012');

  let fetchCalls = 0;
  const autoModelFetch: typeof fetch = async () => {
    fetchCalls++;
    return decisionPayload({ score: 1.9, kind: 'debugging' });
  };

  const h = makeHarness(
    home,
    { autoModel: { mode: 'first_turn_only', apiTier: 'free', preset: 'balanced' } },
    { accounts: new FakeAccounts([CODEX_AUTO_ACCOUNT]), autoModelFetch },
  );

  const created = h.runner.create({ text: 'debug race condition in scheduler', cwd, accountId: 'codex-main', model: 'auto' });
  await tick(10);
  assert.equal(fetchCalls, 1);
  const s = h.codex.sessions[0]!;
  assert.equal(s.opts.model, 'gpt-6.3-astra');
  assert.equal(s.opts.effort, 'high');
  s.init('native-codex-ft', 'gpt-6.3-astra');
  s.result('completed');
  await tick(6);

  h.runner.send(created.thread.id, 'thanks, one quick typo fix');
  await tick(10);
  assert.equal(fetchCalls, 1, 'Turn 2 must not call Gemini Decisions in first_turn_only mode');
  assert.deepEqual(s.models, [], 'Turn 2 keeps Turn 1 route');
  s.result('completed');
});

test('auto-model runner: private folder makes zero network calls and falls back to Standard tier', async () => {
  const home = tmpDir();
  const secretCwd = tmpDir();
  writeGeminiApiKey(home, 'AIzaSyTestPrivateKey3456');

  let fetchCalls = 0;
  const autoModelFetch: typeof fetch = async () => {
    fetchCalls++;
    throw new Error('must not be called for private folders');
  };

  const h = makeHarness(
    home,
    { models: { pool: null, privateFolders: [secretCwd], providers: undefined } },
    { accounts: new FakeAccounts([CODEX_AUTO_ACCOUNT]), autoModelFetch },
  );

  const created = h.runner.create({ text: 'confidential payroll logic', cwd: secretCwd, accountId: 'codex-main', model: 'auto' });
  await tick(10);

  assert.equal(fetchCalls, 0, 'private folder must never call Gemini Decisions API');
  const s = h.codex.sessions[0]!;
  assert.equal(s.opts.model, 'gpt-6.2-sol', 'falls back to Standard tier');
  assert.equal(s.opts.effort, 'medium');
  const notes = h.events(created.thread.id).filter((e) => e.type === 'system.note').map((e) => e.text as string);
  assert.ok(notes.some((n) => n.includes('private folder')));
  s.result('completed');
});

test('auto-model settings: setGeminiKey writes 0600, notifies scrubber, masks in get(), testGeminiKey works, and null removes', async () => {
  const h = makeHarness();
  const writtenSecrets: (string | null)[] = [];
  const svc = new SettingsService({
    config: h.cfg,
    publish: () => {},
    testGeminiKeyFn: async ({ apiKey }) => (
      apiKey === 'AIzaSySuperSecret9999'
        ? { ok: true, answers: { test: { noul: 0.99, confidence: 0.99 } }, ms: 42 }
        : { ok: false, reason: 'http_error', status: 401, error: 'Unauthorized', ms: 42 }
    ),
  });
  svc.onSecretWritten = (v) => writtenSecrets.push(v);
  const methods = settingsMethods(svc);

  const rawKey = 'AIzaSySuperSecret9999';
  const saved = (await methods['settings.setGeminiKey']!({ key: rawKey })) as { settings: ReturnType<SettingsService['get']> };
  assert.equal(saved.settings.autoModel.hasKey, true);
  assert.equal(saved.settings.autoModel.keySource, 'file');
  assert.equal(saved.settings.autoModel.keyHint, '••••9999');
  assert.equal(JSON.stringify(saved).includes(rawKey), false, 'raw key must never appear in settings response');
  assert.deepEqual(writtenSecrets, [rawKey]);

  const keyPath = path.join(h.home, 'secrets', GEMINI_KEY_FILE);
  assert.equal(fs.readFileSync(keyPath, 'utf8').trim(), rawKey);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  }

  const tested = (await methods['settings.testGeminiKey']!({})) as { ok: boolean; ms: number };
  assert.equal(tested.ok, true);
  assert.equal(tested.ms, 42);

  const updated = (await methods['settings.update']!({
    autoModel: { mode: 'first_turn_only', apiTier: 'paid', preset: 'save_quota' },
  })) as { settings: ReturnType<SettingsService['get']> };
  assert.equal(updated.settings.autoModel.mode, 'first_turn_only');
  assert.equal(updated.settings.autoModel.apiTier, 'paid');
  assert.equal(updated.settings.autoModel.preset, 'save_quota');

  const cleared = (await methods['settings.setGeminiKey']!({ key: null })) as { settings: ReturnType<SettingsService['get']> };
  assert.equal(fs.existsSync(keyPath), false);
  assert.equal(cleared.settings.autoModel.hasKey, false);
  assert.deepEqual(writtenSecrets, [rawKey, null]);
});

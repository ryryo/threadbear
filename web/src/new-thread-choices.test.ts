import { test } from 'node:test';
import assert from 'node:assert/strict';
import { choiceValue, defaultRunner, effortTitle, efforts, keeps, models, type AccountModels } from './new-thread-choices.ts';

const opus = { id: 'opus', title: 'Opus', effortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] };
const gpt = { id: 'gpt', title: 'GPT', effortLevels: ['low', 'medium', 'high', 'ultra'] };

test('models: Claude first, each once, only the runner’s own logins', () => {
  const accounts = [
    { runnerId: 'a', provider: 'codex', models: [gpt] },
    { runnerId: 'a', provider: 'claude', models: [opus] },
    { runnerId: 'a', provider: 'claude', models: [opus] },
    { runnerId: 'b', provider: 'claude', models: [{ id: 'other', title: 'Other' }] },
  ];
  assert.deepEqual(models(accounts, 'a').map((m) => m.id), ['opus', 'gpt']);
  assert.deepEqual(models(accounts, 'b').map((m) => m.id), ['other']);
  assert.deepEqual(models(accounts).map((m) => m.id), ['opus', 'other', 'gpt']);
});

test('models: an account from before API 20 has none, not a broken list', () => {
  assert.deepEqual(models([{ runnerId: 'a', provider: 'claude' }], 'a'), []);
});


test('models: Auto once for each provider that can route it, with that provider’s login', () => {
  const list = models([
    { runnerId: 'a', id: 'claude-main', provider: 'claude', models: [opus] },
    { runnerId: 'a', id: 'codex-main', provider: 'codex', models: [gpt] },
    { runnerId: 'a', id: 'antigravity-main', provider: 'antigravity', models: [{ id: 'gemini-4-neon', title: 'Gemini Neon' }] },
    { runnerId: 'a', id: 'claude-1', provider: 'claude', models: [{ id: 'haiku', title: 'Haiku' }] },
    { runnerId: 'a', id: 'cursor-main', provider: 'cursor', models: [{ id: 'cursor-fast', title: 'Cursor Fast' }] },
  ], 'a');
  const autos = list.filter((m) => m.id === 'auto');
  assert.deepEqual(autos.map((m) => [m.title, m.provider, m.accountId, choiceValue(m)]), [
    ['Auto · Claude', 'claude', 'claude-main', 'auto:claude'],
    ['Auto · Codex', 'codex', 'codex-main', 'auto:codex'],
    ['Auto · Gemini', 'antigravity', 'antigravity-main', 'auto:antigravity'],
  ]);
  assert.deepEqual(list.map((m) => choiceValue(m)), ['auto:claude', 'opus', 'haiku', 'auto:codex', 'gpt', 'auto:antigravity', 'gemini-4-neon', 'cursor-fast']);
  assert.deepEqual(efforts(autos[0]), []);
  assert.equal(keeps('high', autos[0]), false);
});

test('models: a CLI model called auto is left out; the synthetic row stands for it', () => {
  const list = models([{ runnerId: 'a', id: 'claude-main', provider: 'claude', models: [{ id: 'auto', title: 'Not the router' }, opus] }], 'a');
  assert.deepEqual(list.map((m) => [m.id, choiceValue(m)]), [['auto', 'auto:claude'], ['opus', 'opus']]);
});

test('efforts follow the model, Claude’s levels with none picked', () => {
  assert.deepEqual(efforts(gpt), ['low', 'medium', 'high', 'ultra']);
  assert.deepEqual(efforts(undefined), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(keeps('ultra', opus), false);
  assert.equal(keeps('high', opus), true);
  assert.equal(keeps('', opus), true);
  assert.equal(effortTitle('xhigh'), 'Extra high');
});

test('efforts: a model with no levels has none, unless it is Claude’s', () => {
  const list = models([
    { runnerId: 'a', provider: 'claude', models: [{ id: 'haiku', title: 'Haiku' }] },
    { runnerId: 'a', provider: 'opencode', models: [{ id: 'gemini', title: 'Gemini' }] },
  ]);
  assert.deepEqual(efforts(list.find((m) => m.id === 'haiku')), ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.deepEqual(efforts(list.find((m) => m.id === 'gemini')), []);
  assert.equal(keeps('high', list.find((m) => m.id === 'gemini')), false);
});

test('defaultRunner: first placed online, else the main one', () => {
  const rs = [
    { runnerId: 'x', placed: true },
    { runnerId: 'y', placed: true },
    { runnerId: 'm', main: true },
  ];
  assert.equal(defaultRunner(rs, (r) => r.runnerId === 'y')?.runnerId, 'y');
  assert.equal(defaultRunner(rs, (r) => r.runnerId === 'm')?.runnerId, 'm');
  // A sleeping main Mac isn't where it lands: no guess, so every runner's models.
  assert.equal(defaultRunner(rs, () => false), undefined);
  assert.equal(defaultRunner([{ runnerId: 'm', main: true, draining: true }], () => true), undefined);
});

test('models: malformed rows are passed over, not a crash', () => {
  const rows = [null, 'x', { runnerId: 'a', provider: 'claude', models: [null, { id: '', title: 'Blank' }, { id: 'ok', title: '' }, { id: 'odd', title: 'Odd', effortLevels: 'high' }] }] as unknown as AccountModels[];
  const list = models(rows, 'a');
  assert.deepEqual(list.map((m) => [m.id, m.title]), [['ok', 'ok'], ['odd', 'Odd']]);
  assert.deepEqual(efforts(list[1]), ['low', 'medium', 'high', 'xhigh', 'max']);
});

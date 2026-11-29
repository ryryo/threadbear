// Cases adapted from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/test/memory.test.js (tidy), with the Runner's journal and model seam.
// Copyright 2026 Fei2411 and the DS Bot contributors.
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { CliResponse } from '../../../src/models/claude-pool.ts';
import { ledgerPath, type UsageLine } from '../../../src/models/ledger.ts';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
import { BotRepository } from '../../../src/bots/repository.ts';
import { MemoryPanel } from '../../../src/bots/memory-panel.ts';
import { BotReviews } from '../../../src/bots/reviews.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';

const dayMs = 86_400_000;
const facts = (count: number) => Array.from({ length: count }, (_, i) => `Fact ${i + 1}`);
const line = (text: string, id: string, extra = '') => `- ${text} [id: ${id}${extra}]`;
const numberedLines = (prompt: string) => prompt.split('\n').filter(row => /^\[\d+\] /.test(row));
const modelText = (text: string): CliResponse => ({ ok: true, text });
const modelChanges = (changes: object[]) => modelText(JSON.stringify({ changes }));

function fixture(ask: (prompt: string, system: string) => Promise<CliResponse>) {
  const { home, runner, clock } = makeHarness(tmpDir());
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'fixture-runner');
  const bot = repo.create({ name: 'Editor' });
  repo.setModelBinding(bot.id, bot.revision, { provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const dir = join(root, 'memory', bot.id);
  const reopen = () => new PersonalMemory(dir);
  const memory = reopen();
  memory.add('Keep this owner note', {}, runner.isoNow());
  const main = join(dir, 'MEMORY.md');
  const journal = join(dir, 'journal.jsonl');
  let protections = 0;
  const reviews = new BotReviews({ root, repo, runner, enabled: () => true, redact: String, askers: {
    claude: async ({ account, model, prompt, system }) => {
      assert.equal(account.id, 'claude-3');
      assert.equal(model, 'claude-sonnet-4-6');
      return ask(prompt, system);
    },
  } });
  return {
    home, clock, dir, main, journal, memory, reopen, now: () => runner.isoNow(),
    today: () => runner.isoNow().slice(0, 10), protections: () => protections,
    tidy: (operationId: string, revision = memory.revision()) =>
      reviews.tidy(bot.id, reopen, revision, operationId, () => { protections++; }),
  };
}

function seed(f: ReturnType<typeof fixture>, open: string[], extras: string[] = [], topics: string[] = []) {
  const pinned = f.memory.list(f.today())[0];
  const original = ['# Memory', '', ...open.map((text, i) => line(text, `fact-${i + 1}`)),
    line(pinned.text, pinned.id, '; pinned: user'), ...extras, '', '## Index',
    ...topics.map(topic => `- [[${topic}]]`), ''].join('\n');
  writeFileSync(f.main, original);
  return original;
}

function visible(f: ReturnType<typeof fixture>) {
  return f.reopen().panelEntries(f.today()).entries.map(({ id, text, pinned, expired, topic }) => ({ id, text, pinned, expired, topic }));
}

// Source tidy() numbers every open entry, and applyTidy() uses those same numbers.
test('tidy sends the complete open set, including a linked topic entry after 100', async () => {
  let prompt = '';
  let system = '';
  const f = fixture(async (p, s) => {
    prompt = p;
    system = s;
    return modelChanges([{ op: 'retire', entry: 105, why: 'released' }]);
  });
  const open = facts(105);
  seed(f, open.slice(0, 99), [line('Ended release', 'ended', '; until: 2026-10-25')], ['release']);
  writeFileSync(join(f.dir, 'release.md'), ['# release', '',
    ...open.slice(99).map((text, i) => line(text, `fact-${i + 100}`)), ''].join('\n'));
  const before = visible(f);
  const result = await f.tidy('whole-scope');
  const numbered = numberedLines(prompt);
  assert.equal(numbered.length, 105, 'the model must see every eligible entry');
  assert.deepEqual(numbered, open.map((text, i) => `[${i + 1}] (${i < 99 ? 'MEMORY.md' : 'release'}) ${text}`));
  assert.match(system, /at most 21 entries/);
  assert.deepEqual(result.counts, { merged: 0, moved: 0, retired: 2 });
  assert.deepEqual(visible(f), before.filter(note => !['ended', 'fact-105'].includes(note.id)));
  assert.equal(f.reopen().revision(), result.revision);
});

test('tidy follows the original topic name order and includes an unlinked topic', async () => {
  const f = fixture(async prompt => {
    assert.deepEqual(numberedLines(prompt).slice(-2), ['[8] (amber) Unlinked', '[9] (violet) Linked']);
    return modelChanges([{ op: 'retire', entry: 8 }]);
  });
  seed(f, facts(7), [], ['violet']);
  const amber = join(f.dir, 'amber.md');
  const violet = join(f.dir, 'violet.md');
  const unlinked = `# amber\n\n${line('Unlinked', 'unlinked')}\n`;
  const linked = `# violet\n\n${line('Linked', 'linked')}\n`;
  writeFileSync(amber, unlinked);
  writeFileSync(violet, linked);
  const result = await f.tidy('unlinked-topic');
  assert.equal(result.counts.retired, 1);
  assert.equal(existsSync(amber), false);
  assert.equal(readFileSync(violet, 'utf8'), linked);
  f.reopen().change({ op: 'restore', changeId: result.revision }, 'undo-unlinked-topic', result.revision, f.now());
  assert.equal(readFileSync(amber, 'utf8'), unlinked);
  assert.equal(readFileSync(violet, 'utf8'), linked);
});

// A returned non-empty answer without a changes array is not a failed model call.
for (const [kind, reply] of [['prose', 'No changes to offer.'], ['wrong shape', '{"changes":"none"}'], ['broken JSON', '{"changes":[}']]) {
  test(`tidy archives only expired unpinned notes after ${kind}`, async () => {
    let prompt = '';
    const f = fixture(async p => { prompt = p; return modelText(reply); });
    const before = seed(f, facts(8), [
      line('Expired plan', 'ended', '; until: 2026-10-25'),
      line('Pinned expired plan', 'pinned-ended', '; until: 2026-10-25; pinned: user'),
      line('Due today', 'due-today', `; until: ${f.today()}`),
    ]);
    const notes = visible(f);
    const result = await f.tidy('bad-response');
    assert.equal(numberedLines(prompt).length, 9);
    assert.doesNotMatch(prompt, /Expired plan|Pinned expired plan|Keep this owner note/);
    assert.match(prompt, /\[9\] \(MEMORY.md\) Due today/);
    assert.deepEqual(result.counts, { merged: 0, moved: 0, retired: 1 });
    assert.deepEqual(visible(f), notes.filter(note => note.id !== 'ended'));
    assert.equal(f.reopen().revision(), result.revision);
    assert.deepEqual(await f.tidy('bad-response'), result);
    f.reopen().change({ op: 'restore', changeId: result.revision }, 'undo-bad-response', result.revision, f.now());
    assert.equal(readFileSync(f.main, 'utf8'), before);
    assert.deepEqual(visible(f), notes);
  });
}

test('a truly blank model answer writes nothing; a later valid empty list still archives expired notes', async () => {
  const prompts: string[] = [];
  const f = fixture(async prompt => {
    prompts.push(prompt);
    return prompts.length === 1 ? modelText('') : modelChanges([]);
  });
  const before = seed(f, facts(8), [
    line('Already expired', 'already-ended', '; until: 2026-10-25'),
    line('Due today', 'due-today', `; until: ${f.today()}`),
  ]);
  const revision = f.memory.revision();
  const journal = readFileSync(f.journal, 'utf8');
  await assert.rejects(f.tidy('retry-blank'), /readable memory tidy|model.*(?:nothing|empty)/i);
  assert.match(prompts[0], /\[9\] \(MEMORY.md\) Due today/);
  assert.equal(readFileSync(f.main, 'utf8'), before);
  assert.equal(readFileSync(f.journal, 'utf8'), journal);
  assert.equal(f.reopen().revision(), revision);
  assert.equal(f.reopen().tidyResult('retry-blank'), undefined);
  f.clock.advance(dayMs);
  const stillOpen = visible(f).filter(note => !note.expired);
  const result = await f.tidy('retry-blank', revision);
  assert.equal(numberedLines(prompts[1]).length, 8);
  assert.doesNotMatch(prompts[1], /Already expired|Due today/);
  assert.deepEqual(result.counts, { merged: 0, moved: 0, retired: 2 });
  assert.deepEqual(visible(f), stillOpen);
  assert.equal(f.reopen().revision(), result.revision);
});

test('malformed individual tidy instructions cannot suppress valid instructions or expiry', async () => {
  const malformed = { toString: null, valueOf: null };
  const f = fixture(async () => modelChanges([
    { op: malformed }, { op: 'retire', entry: malformed }, { op: 'move', entry: 2, topic: malformed },
    { op: 'retire', entry: '1', why: 'no longer needed' },
  ]));
  seed(f, facts(8), [line('Expired plan', 'ended', '; until: 2026-10-25')]);
  const result = await f.tidy('partial-shape');
  assert.deepEqual(result.counts, { merged: 0, moved: 0, retired: 2 });
  assert.deepEqual(visible(f).map(row => row.id).filter(id => id.startsWith('fact-')),
    ['fact-2', 'fact-3', 'fact-4', 'fact-5', 'fact-6', 'fact-7', 'fact-8']);
});

test('tidy preserves new pin and edit when the requested revision becomes stale', async () => {
  const started = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<CliResponse>();
  const f = fixture(async () => { started.resolve(); return reply.promise; });
  seed(f, facts(8), [line('Expired plan', 'ended', '; until: 2026-10-25')]);
  const requestedRevision = f.memory.revision();
  await assert.rejects(f.tidy('stale-before-model', 'wrong-revision'), /notes changed/i);
  const tidying = f.tidy('stale-mid-model', requestedRevision);
  await Promise.race([started.promise, tidying.then(() => assert.fail('The model was not called'))]);
  const edited = f.memory.change({ op: 'edit', entryId: 'fact-1', text: 'Fact corrected' }, 'edit-fact', requestedRevision, f.now());
  const pinned = f.memory.change({ op: 'pin', entryId: 'fact-2', pinned: true }, 'pin-fact', edited.revision, f.now());
  const before = visible(f);
  const main = readFileSync(f.main, 'utf8');
  const journal = readFileSync(f.journal, 'utf8');
  reply.resolve(modelChanges([{ op: 'retire', entry: 1 }, { op: 'retire', entry: 2 }]));
  await assert.rejects(tidying, /notes changed/i);
  assert.equal(f.protections(), 0);
  assert.equal(f.reopen().revision(), pinned.revision);
  assert.equal(readFileSync(f.main, 'utf8'), main);
  assert.equal(readFileSync(f.journal, 'utf8'), journal);
  assert.deepEqual(visible(f), before);
  assert.equal(before.find(note => note.id === 'fact-1')?.text, 'Fact corrected');
  assert.equal(before.find(note => note.id === 'fact-2')?.pinned, true);
  assert.equal(before.find(note => note.id === 'ended')?.expired, true);
});

test('merge, move and expiry share one undo batch; a pin survives and the fifth is bounded', async () => {
  const f = fixture(async () => modelChanges([
    { op: 'merge', entries: [1, 2], text: 'Facts one and two' },
    { op: 'move', entry: 3, topic: 'details' },
    { op: 'about', topic: 'details', text: 'Small details' },
    { op: 'retire', entry: 4, why: 'over' },
    { op: 'retire', entry: 5, why: 'past the limit' },
  ]));
  const before = seed(f, facts(20), [line('Expired plan', 'ended', '; until: 2026-10-25')]);
  const notes = visible(f);
  const result = await f.tidy('one-batch');
  assert.deepEqual(result.counts, { merged: 2, moved: 1, retired: 2 });
  const panel = new MemoryPanel({ name: 'Editor', language: 'ja', open: () => ({ own: f.reopen() }), now: f.now, redact: String });
  const tidy = panel.entries().tidy;
  assert.deepEqual(tidy, { scope: 'own', batch: result.revision, revision: result.revision, at: f.now(),
    merged: 2, moved: 1, retired: 2, items: [{ op: 'retired', text: 'Expired plan' }, { op: 'merged', text: 'Facts one and two' },
      { op: 'moved', text: 'Fact 3', topic: 'details' }, { op: 'retired', text: 'Fact 4' }] });
  const after = visible(f);
  assert.deepEqual(after.find(note => note.id === 'fact-1'), { ...notes[0], text: 'Facts one and two' });
  assert.deepEqual(after.find(note => note.id === 'fact-3'), { ...notes[2], topic: 'details' });
  assert.deepEqual(after.filter(note => !['fact-1', 'fact-3'].includes(note.id)),
    notes.filter(note => !['fact-1', 'fact-2', 'fact-3', 'fact-4', 'ended'].includes(note.id)));
  const topic = join(f.dir, 'details.md');
  assert.match(readFileSync(topic, 'utf8'), /> Small details\n.*- Fact 3 /s);
  assert.match(readFileSync(f.main, 'utf8'), /merged: fact-1 fact-2/);
  const journal: { tidy: { retired: { line: string; why: string }[] } } = JSON.parse(readFileSync(f.journal, 'utf8').trimEnd().split('\n').at(-1)!);
  assert.deepEqual(journal.tidy.retired.map(row => [row.line, row.why]), [
    [line('Expired plan', 'ended', '; until: 2026-10-25'), 'ended'],
    [line('Fact 1', 'fact-1'), 'merged'], [line('Fact 2', 'fact-2'), 'merged'], [line('Fact 4', 'fact-4'), 'over'],
  ]);
  f.reopen().change({ op: 'restore', changeId: result.revision }, 'undo-one-batch', result.revision, f.now());
  assert.equal(panel.entries().tidy, null);
  assert.equal(readFileSync(f.main, 'utf8'), before);
  assert.equal(existsSync(topic), false);
  assert.deepEqual(visible(f), notes);
});

test('Undo refuses a prior tidy even if the newer tidy touched disjoint files', async () => {
  const f = fixture(async () => assert.fail('Expiry-only tidy must not call the model'));
  seed(f, [], [], ['early', 'later']);
  const early = join(f.dir, 'early.md');
  const later = join(f.dir, 'later.md');
  const firstFile = `# early\n\n${line('Expired plan', 'ended', '; until: 2026-10-25')}\n${line('Kept early', 'keep-early')}\n`;
  const secondFile = `# later\n\n${line('Due today', 'due-today', `; until: ${f.today()}`)}\n${line('Kept later', 'keep-later')}\n`;
  writeFileSync(early, firstFile);
  writeFileSync(later, secondFile);
  const first = await f.tidy('early-batch');
  assert.deepEqual(first.counts, { merged: 0, moved: 0, retired: 1 });
  const firstAfter = readFileSync(early, 'utf8');
  assert.doesNotMatch(firstAfter, /Expired plan/);
  assert.equal(readFileSync(later, 'utf8'), secondFile);

  f.clock.advance(dayMs);
  f.memory.change({ op: 'add', text: 'New owner note' }, 'intervening-add', first.revision, f.now());
  const last = await f.tidy('later-batch');
  assert.deepEqual(last.counts, { merged: 0, moved: 0, retired: 1 });
  assert.equal(readFileSync(early, 'utf8'), firstAfter);
  const lastAfter = readFileSync(later, 'utf8');
  assert.doesNotMatch(lastAfter, /Due today/);
  const journal = readFileSync(f.journal, 'utf8');
  assert.throws(() => f.reopen().change({ op: 'restore', changeId: first.revision }, 'undo-older', last.revision, f.now()), /latest/);
  assert.equal(readFileSync(early, 'utf8'), firstAfter);
  assert.equal(readFileSync(later, 'utf8'), lastAfter);
  assert.equal(readFileSync(f.journal, 'utf8'), journal);

  f.reopen().change({ op: 'restore', changeId: last.revision }, 'undo-latest', last.revision, f.now());
  assert.equal(readFileSync(early, 'utf8'), firstAfter);
  assert.equal(readFileSync(later, 'utf8'), secondFile);
});

// The source tags each real model call as memory use. In the Runner the
// existing small-job ledger can record the usage without keeping the reply.
test('a tidy model call records its attributed usage once across a saved operation replay', async () => {
  let calls = 0;
  const f = fixture(async () => {
    calls++;
    return {
      ok: true, inputTokens: 217, outputTokens: 34, notionalUsd: 0.012,
      text: '{"changes":[{"op":"retire","entry":1,"why":"fixture justification"}]}',
    };
  });
  seed(f, facts(8));
  const revision = f.memory.revision();
  const result = await f.tidy('metered-tidy', revision);
  assert.deepEqual(result.counts, { merged: 0, moved: 0, retired: 1 });
  assert.deepEqual(await f.tidy('metered-tidy', revision), result);
  assert.equal(calls, 1);
  assert.equal(f.reopen().revision(), result.revision);
  const usagePath = ledgerPath(f.home);
  assert.ok(existsSync(usagePath), 'the selected model call must appear in the Runner usage ledger');
  const raw = readFileSync(usagePath, 'utf8');
  const rows: UsageLine[] = raw.trimEnd().split('\n').map(row => JSON.parse(row));
  assert.equal(rows.length, 1);
  const { accountId, model, inputTokens, outputTokens, notionalUsd, ok } = rows[0];
  assert.deepEqual({ accountId, model, inputTokens, outputTokens, notionalUsd, ok }, {
    accountId: 'claude-3', model: 'claude-sonnet-4-6', inputTokens: 217, outputTokens: 34, notionalUsd: 0.012, ok: true,
  });
  assert.doesNotMatch(raw, /Fact 1|fixture justification/);
});

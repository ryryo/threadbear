// Derived from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a, ds-bot/test/memory.test.js.
// Copyright 2026 Fei2411 and the DS Bot contributors.
// SPDX-License-Identifier: Apache-2.0
// Modified for Threadbear: use authorized Markdown snapshots instead of the DS Bot host fixture.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryRecall, memoryRecallSource } from '../../../src/bots/ported/memory-recall.js';
import type { MemoryRecallSnapshot } from '../../../src/bots/ported/memory-recall.js';

const bullets = (...entries: string[]) => entries.map(entry => `- ${entry}\n`).join('');
const own = (main = '', topics: MemoryRecallSnapshot['topics'] = []): MemoryRecallSnapshot => ({
  ...memoryRecallSource('own'), mainLimit: 8_000, main, topics,
});
const team = { ...memoryRecallSource('team'), mainLimit: 4_000, main: '', topics: [] };
const memory = (...entries: string[]) => [own(bullets(...entries)), team];

// Upstream memory.test.js:241–257 (the three bot_recall assertions at L250–252).
test('reads a topic whole, searches it, and lists its entry count without arguments', () => {
  const snapshots = [own('# Memory\n\n## Index\n- [[travel]]\n', [{
    topic: 'travel',
    content: '# travel\n\n- Flies from Hangzhou\n- Prefers window seats [id: abcd; source: part 1 #10; added: 2026-10-09]\n',
  }]), team];
  assert.match(memoryRecall(snapshots, { topic: 'travel' }), /^Topic \[\[travel\]\] in your memory \(travel\.md: \d+ of 16000 characters\):\n# travel\n\n- Flies from Hangzhou/);
  assert.match(memoryRecall(snapshots, { query: 'window' }), /^Entries with "window" in your memory and the team memory:\n\[yours · \[\[travel\]\]\] Prefers window seats \[id: [0-9a-f]{4}; source: part 1 #10; added: /);
  assert.match(memoryRecall(snapshots), /^Your memory: MEMORY\.md has 0 entries \(MEMORY\.md: \d+ of 8000 characters\); topics \[\[travel\]\] \(2\)\.\n\nThe team memory: MEMORY\.md has 0 entries/);
  assert.equal(memoryRecall(snapshots, { query: '  ', topic: '  ' }), memoryRecall(snapshots));
});

test('a named topic takes precedence over query and uses the first supplied scope, even if its topic is empty', () => {
  const snapshots = [
    { ...team, topics: [{ topic: 'travel', content: '' }] },
    own(bullets('Tokyo'), [{ topic: 'travel', content: bullets('Tokyo') }]),
  ];
  assert.equal(memoryRecall(snapshots, { topic: ' [[TRAVEL.md]] ', query: 'Tokyo' }),
    'Topic [[travel]] in the team memory (travel.md: 0 of 16000 characters):\n(empty)');
  assert.equal(memoryRecall(snapshots, { topic: 'missing', query: 'Tokyo' }),
    'No topic [[missing]] there. Topics: [[travel]] (team), [[travel]] (yours).');
  assert.equal(memoryRecall([own()], { topic: 'missing' }), 'No topic [[missing]] there. Topics: none yet.');
});

test('lists resident entries with metadata and searches both unlinked topic names and their text', () => {
  const snapshots = [{ ...own('# Memory\n\n- Tea [id: abcd; source: part 2 #14; by: Chief]\n\n## Index\n- [[missing]]\n', [
    { topic: 'kyoto', content: '# kyoto\n\n> Transit note\n\n- Buy the pass\n' },
    { topic: 'travel', content: '# travel\n\n- Fly\n' },
  ]), mainLimit: 950 }];
  assert.equal(memoryRecall(snapshots), 'Your memory: MEMORY.md has 1 entries (MEMORY.md: 3 of 950 characters); topics [[kyoto]] (1), [[travel]] (1).\n[yours · MEMORY.md] Tea [id: abcd; source: part 2 #14; by: Chief]');
  assert.equal(memoryRecall(snapshots, { query: 'KYOTO' }), 'Entries with "KYOTO" in your memory:\n[yours · [[kyoto]]] Buy the pass');
  assert.equal(memoryRecall(snapshots, { topic: 'kyoto' }), 'Topic [[kyoto]] in your memory (kyoto.md: 40 of 16000 characters):\n# kyoto\n\n> Transit note\n\n- Buy the pass');
});

// Upstream memory.test.js:819–874 (continuous Chinese, whole phrase, repeated terms, mixed Latin).
test('bot_recall finds a continuous Chinese phrase, and keeps space-separated and Latin matching', () => {
  const entries = ['女友小李的生日是 10 月 22 日', 'The user likes green tea'];
  assert.match(memoryRecall(memory(...entries), { query: '小李生日' }), /女友小李的生日是 10 月 22 日/);
  entries.push('小李生日会定在周六');
  assert.match(memoryRecall(memory(...entries), { query: '小李生日' }), /^Entries with "小李生日" in your memory and the team memory:\n\[yours · MEMORY\.md\] 小李生日会定在周六/);
  assert.match(memoryRecall(memory(...entries), { query: '小李 生日' }), /女友小李的生日/);
  assert.match(memoryRecall(memory(...entries), { query: 'green tea' }), /likes green tea/);
  assert.match(memoryRecall(memory(...entries), { query: 'green 生日' }), /No entry has all of "green 生日"/);
});

test('bot_recall caps the user\'s words, not their pairs, and a whole phrase outranks pair matches', () => {
  const entries = ['周末上海出差安排住外滩的酒店'];
  const trip = memoryRecall(memory(...entries), { query: '周末上海出差安排 生日' });
  assert.match(trip, /No entry has all of "周末上海出差安排 生日"/);
  assert.match(trip, /周末上海出差安排住外滩的酒店/);
  for (let at = 1; at <= 30; at += 1) entries.push(`周末上海出差安全事项第${at}条`);
  entries.push('周末上海出差安排在周五确认');
  const hits = memoryRecall(memory(...entries), { query: '周末上海出差安排' });
  assert.match(hits, /^Entries with "周末上海出差安排"/);
  assert.match(hits, /周末上海出差安排在周五确认/);
  assert.doesNotMatch(hits, /安全事项/);
});

test('a repeated word in a bot_recall query is counted once, so a later word still reaches the cut', () => {
  const hits = memoryRecall(memory('周末上海出差安排住外滩的酒店', '女友小李的生日是 10 月 22 日'), { query: '上海 上海 上海 上海 上海 上海 生日' });
  assert.match(hits, /No entry has all of "上海 上海 上海 上海 上海 上海 生日"/);
  assert.match(hits, /周末上海出差安排住外滩的酒店/);
  assert.match(hits, /女友小李的生日是 10 月 22 日/);
});

test('a mixed word keeps its Latin part in bot_recall', () => {
  const hits = memoryRecall(memory('中文资料保存在文档中', 'AI中文教程在书架上 [id: abcd; source: part 1 #10]'), { query: 'AI中文' });
  assert.match(hits, /^Entries with "AI中文" in your memory and the team memory:\n\[yours · MEMORY\.md\] AI中文教程在书架上 \[id: [0-9a-f]{4}; source: /);
  assert.doesNotMatch(hits, /中文资料/);
});

test('caps query length at 120, counts six distinct words, and returns at most 30 ranked entries', () => {
  const snapshots = memory(...Array.from({ length: 31 }, (_, at) => `one two three four five six abc${at + 100}`));
  const query = 'one two three four five six absent';
  const [heading, ...hits] = memoryRecall(snapshots, { query }).split('\n');
  assert.equal(heading, `Entries with "${query}" in your memory and the team memory:`);
  assert.equal(hits.length, 30);
  assert.match(hits[0], /abc100$/);
  assert.match(hits.at(-1) ?? '', /abc129$/);
  const long = 'x'.repeat(120);
  assert.equal(memoryRecall(memory(long), { query: ` ${long}omitted ` }),
    `Entries with "${long}" in your memory and the team memory:\n[yours · MEMORY.md] ${long}`);
});

// Upstream memory.test.js:2232–2237: the same pair, checked at the rendered-response boundary.
test('bot_recall puts the entry that matches best first', () => {
  assert.deepEqual(memoryRecall(memory('Ships on Friday and also lots of other words here', 'Friday ships'), { query: 'ships friday' }).split('\n'), [
    'Entries with "ships friday" in your memory and the team memory:',
    '[yours · MEMORY.md] Friday ships',
    '[yours · MEMORY.md] Ships on Friday and also lots of other words here',
  ]);
});

// Upstream memory.test.js:888, 2463, 2469: scope labels without the host's membership lookup.
test('keeps same-ID evidence from different scopes distinct and labels only supplied snapshots', () => {
  const group = { ...memoryRecallSource('group'), mainLimit: 12_000, topics: [], main: bullets('The user wants everything under one page [id: abcd; source: group "Launch" #3]') };
  assert.match(memoryRecall([own(), group, team], { query: 'page' }), /^Entries with "page" in your memory, the group memory, and the team memory:\n\[group · MEMORY\.md\] The user wants everything under one page/);
  assert.match(memoryRecall([own(), team], { query: 'page' }), /^Nothing in your memory and the team memory mentions "page"/);
  const teamFact = { ...team, main: bullets('Ship on Friday [id: abcd; source: part 1 #11]') };
  assert.match(memoryRecall([own(), teamFact], { query: 'friday' }), /\[team · MEMORY\.md\] Ship on Friday/);
  const writer = { ...memoryRecallSource('bot', 'Writer'), mainLimit: 8_000, main: '', topics: [
    { topic: 'travel', content: bullets('Friday trains [id: abcd; source: part 2 #10; by: Writer]') },
  ] };
  assert.equal(memoryRecall([teamFact, writer], { query: 'friday' }),
    'Entries with "friday" in the team memory and Writer\'s memory:\n[team · MEMORY.md] Ship on Friday [id: abcd; source: part 1 #11]\n[Writer · [[travel]]] Friday trains [id: abcd; source: part 2 #10; by: Writer]');
});

// Upstream memory.test.js:2187–2230: observe the edits and removal from fresh Markdown, not from a file cache.
test('fresh snapshots reflect same-length topic and resident edits and removed topics', () => {
  const topic = 'release';
  const content = bullets('Release check needs the signed build');
  const main = bullets('Release check runs on a real phone');
  const search = (resident: string, topics: MemoryRecallSnapshot['topics']) =>
    memoryRecall([own(resident, topics), team], { query: 'release check' });
  const first = search(main, [{ topic, content }]);
  assert.match(first, /\[yours · MEMORY\.md\] Release check runs on a real phone/);
  assert.match(first, /\[yours · \[\[release\]\]\] Release check needs the signed build/);
  assert.equal(search(main, [{ topic, content }]), first);
  const changed = content.replace('signed', 'tagged');
  assert.equal(changed.length, content.length);
  const edited = search(main.replace('real phone', 'test phone'), [{ topic, content: changed }]);
  assert.match(edited, /Release check needs the tagged build/);
  assert.match(edited, /Release check runs on a test phone/);
  assert.doesNotMatch(edited, /signed|real phone/);
  assert.match(search(main, [{ topic, content: changed + bullets('Release check waits for the changelog') }]), /Release check waits for the changelog/);
  assert.doesNotMatch(search(main, []), /\[\[release\]\]/);
});

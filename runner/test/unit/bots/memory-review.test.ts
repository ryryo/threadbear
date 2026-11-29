import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeClock } from '../../../src/clock.ts';
import { ReviewQueue, fitReviewInput, reviewBatch, reviewFollowup, reviewGroupBatch } from '../../../src/bots/memory-review.ts';

test('only a settled answer with room for another read and a real change can be reread', () => {
  const changed = { decision: 'approved' } as const;
  const duplicate = { decision: 'approved', retainedEntryId: 'kept-note' } as const;
  const pending = { decision: 'pending' } as const;
  const erased = { decision: 'erased' } as const;
  const seven = Array.from({ length: 7 }, () => duplicate);
  assert.equal(reviewFollowup([...seven, pending], 0, 4), 'wait');
  assert.equal(reviewFollowup([...seven.slice(1), pending], 0, 4), 'advance');
  assert.equal(reviewFollowup([...seven, changed, pending], 0, 4), 'wait');
  assert.equal(reviewFollowup([...seven, changed, { decision: 'rejected' }], 0, 4), 'reread');
  assert.equal(reviewFollowup([...seven, duplicate], 0, 4), 'advance');
  assert.equal(reviewFollowup([...seven, changed, erased], 0, 4), 'advance');
  assert.equal(reviewFollowup([...seven, changed, pending], 4, 4), 'advance');
  assert.equal(reviewFollowup([...seven, changed], 4, 5), 'reread');
  assert.equal(reviewFollowup([...seven, changed], 5, 5), 'advance');
});

test('an idle conversation waits two seconds, gets queued once, and shares one reviewer', async () => {
  const clock = new FakeClock();
  const started: string[] = [];
  const release = Promise.withResolvers<void>();
  const queue = new ReviewQueue(clock, async key => {
    started.push(key);
    if (key === 'a') await release.promise;
  }, assert.fail);
  queue.status('a', true);
  clock.advance(1_900);
  queue.status('a', false);
  clock.advance(500);
  assert.deepEqual(started, []);
  queue.status('a', true);
  queue.status('b', true);
  clock.advance(2_000);
  await Promise.resolve();
  assert.deepEqual(started, ['a']);
  queue.status('b', true);
  clock.advance(2_000);
  release.resolve();
  await queue.settled();
  assert.deepEqual(started, ['a', 'b']);
});

test('a review only requests a model for new owner words and retains Japanese and its source range', async () => {
  const said = { who: 'user' as const, seq: 20, text: 'User: 日本語で見出しを短くする' };
  const reply = { who: 'you' as const, seq: 21, text: '承知しました' };
  const ask = async (system: string, prompt: string) => {
    assert.match(system, /You keep the long-term memory/);
    assert.match(prompt, /日本語で見出しを短くする/);
    assert.match(prompt, /Japanese \(日本語\)/);
    return '{"changes":[{"op":"add","text":"ユーザーは短い見出しを好む"}]}';
  };
  const dropped = await reviewBatch({ bot: { name: 'Writer' }, lines: [reply], through: 21, notes: [], redact: String, ask: async () => assert.fail('called for Bot-only messages') });
  assert.deepEqual(dropped, { through: 21, more: false, rejected: 0, changes: [] });
  const result = await reviewBatch({ bot: { name: 'Writer' }, lines: [said, reply], through: 22, notes: [], redact: String, ask });
  assert.deepEqual(result, { first: 20, through: 22, more: false, rejected: 0, changes: [{ op: 'add', text: 'ユーザーは短い見出しを好む' }] });
});

test('the review response never routes writes, modifies a pin, or keeps an identified secret', async () => {
  const result = await reviewBatch({
    bot: { name: 'Writer' }, lines: [{ who: 'user', seq: 20, text: 'User: Use short headings' }], through: 21,
    notes: [{ id: 'a', text: 'Permanent style', pinned: true }, { id: 'b', text: 'Use long headings', pinned: false }],
    redact: text => text.replaceAll('fixture-value', '[redacted]'),
    ask: async (_system, _prompt) => JSON.stringify({ changes: [
      { op: 'edit', entry: 2, text: 'Use short headings' },
      { op: 'remove', entry: 1 },
      { op: 'add', text: 'fixture-value' },
      { op: 'add', text: 'Everyone can read this', team: true },
      { op: 'add', text: 'A temporary fact', until: '2026-02-30' },
    ] }),
  });
  assert.deepEqual(result, {
    first: 20, through: 21, more: false, rejected: 4,
    changes: [{ op: 'edit', id: 'b', before: 'Use long headings', text: 'Use short headings' }],
  });
});

test('a malformed reply has a bounded diagnostic while a transport failure remains retryable', async () => {
  const options = { bot: { name: 'Writer' }, lines: [{ who: 'user' as const, seq: 20, text: 'User: Use short headings' }], through: 21, notes: [], redact: String };
  const invalid = await reviewBatch({ ...options, ask: async () => 'unparsed tool output with fixture-value' });
  assert.deepEqual(invalid, { first: 20, through: 21, more: false, rejected: 0, changes: [], diagnostic: 'invalid-reply' });
  const badIndex = await reviewBatch({ ...options, ask: async () => '{"changes":[{"op":"remove","entry":{"toString":null}}]}' });
  assert.deepEqual(badIndex, { first: 20, through: 21, more: false, rejected: 1, changes: [] });
  await assert.rejects(reviewBatch({ ...options, ask: async () => { throw new Error('temporary I/O failure'); } }), /temporary I\/O/);
});

test('an invalid eighth proposal cannot hide the later valid ones in a full answer', async () => {
  const additions = Array.from({ length: 9 }, (_, index) => ({ op: 'add', text: `Keep example ${index + 1}` }));
  const result = await reviewBatch({ bot: { name: 'Writer' },
    lines: [{ who: 'user', seq: 20, text: 'User: Keep these writing examples' }], through: 21,
    notes: [{ id: 'replaceable', text: 'Discard the old example', pinned: false }], redact: String,
    ask: async () => JSON.stringify({ changes: [...additions.slice(0, 7),
      { op: 'edit', entry: { toString: null }, text: 'Invalid entry reference' },
      ...additions.slice(7), { op: 'remove', entry: 1 }] }),
  });
  assert.equal(result.rejected, 1);
  assert.deepEqual(result.changes, [{ op: 'remove', id: 'replaceable', before: 'Discard the old example' }, ...additions]);
});
test('a review input fingerprint binds the model-visible sequence, authors and redacted text', () => {
  const bot = { name: 'Archivist' };
  const redact = (text: string) => text.replace(/hidden-[a-z]+/g, '[redacted]');
  const lines = [
    { seq: 5, who: 'user' as const, text: 'User: Please keep hidden-alpha out.' },
    { seq: 9, who: 'you' as const, text: 'Initial response' },
    { seq: 15, who: 'user' as const, text: 'User: End of the review range.' },
  ];
  const first = fitReviewInput(lines, bot, redact);
  assert.deepEqual(first.texts, ['User: Please keep [redacted] out.', 'Archivist: Initial response', 'User: End of the review range.']);
  assert.match(first.inputHash, /^[0-9a-f]{64}$/);
  assert.equal(fitReviewInput([{ ...lines[0], text: 'User: Please keep hidden-beta out.' }, ...lines.slice(1)], bot, redact).inputHash, first.inputHash);
  assert.notEqual(fitReviewInput([lines[0], lines[2]], bot, redact).inputHash, first.inputHash);
  assert.notEqual(fitReviewInput([lines[0], { ...lines[1], seq: 10 }, lines[2]], bot, redact).inputHash, first.inputHash);
  assert.notEqual(fitReviewInput([lines[0], { ...lines[1], who: 'user' }, lines[2]], bot, redact).inputHash, first.inputHash);
});

test('an automatic Group review keeps source context and explicit Japanese while rejecting Team edits', async () => {
  const user = { id: 'user', seq: 7, who: 'user' as const, text: 'User: 文書命名規則統一' };
  const reply = { id: 'reply', seq: 9, who: 'bot' as const, text: 'Writer: I can use that.' };
  const earlier = { id: 'earlier', seq: 4, who: 'bot' as const, text: 'Writer [preview]: before' };
  const input = { where: 'the group chat "Editorial"', earlier: [earlier], fresh: [user, reply],
    ownerTexts: ['文書命名規則統一'], through: 9, more: true };
  const options = { groupName: 'Editorial', members: ['Writer (admin)', 'Editor'], input, language: 'ja' as const,
    notes: [{ id: 'group-note', text: 'Keep separate formats.', pinned: false }],
    teamNotes: [{ id: 'team-note', text: 'Team procedure', pinned: false }],
    redact: String,
  };
  const result = await reviewGroupBatch({ ...options, ask: async (system, prompt) => {
    assert.match(system, /Team entries are read only here/);
    assert.match(prompt, /The group chat: "Editorial", with the user and Writer \(admin\), Editor/);
    assert.match(prompt, /\[2\] \(team\) Team procedure/);
    assert.match(prompt, /Earlier in the group chat "Editorial", already reviewed \(context only\):\s+Writer \[preview\]: before/);
    assert.match(prompt, /newer messages come in the next review/);
    assert.match(prompt, /Japanese \(日本語\)/);
    return JSON.stringify({ changes: [
      { op: 'edit', entry: 2, text: 'Rewrite the Team rule.' },
      { op: 'add', team: true, group: 'Unrelated Group', topic: 'Publishing', text: 'Keep this in the current Group.' },
      { op: 'edit', entry: 1, text: '文書名を統一する。' },
    ] });
  } });
  assert.deepEqual(result, { first: 7, through: 9, more: true, rejected: 1, changes: [
    { op: 'edit', id: 'group-note', before: 'Keep separate formats.', text: '文書名を統一する。' },
    { op: 'add', text: 'Keep this in the current Group.', topic: 'publishing' },
  ] });
  const onlyReply = await reviewGroupBatch({ ...options, input: { ...input, ownerTexts: [], fresh: [reply] },
    ask: async () => assert.fail('Bot output must not be new evidence') });
  assert.deepEqual(onlyReply, { through: 9, more: true, rejected: 0, changes: [] });
  const english = 'Use the original naming convention.';
  await reviewGroupBatch({ ...options, input: { ...input, ownerTexts: [english], fresh: [{ ...user, text: `User: ${english}` }, reply] },
    ask: async (_system, prompt) => {
      assert.match(prompt, /Write every new or changed entry in English\./);
      assert.doesNotMatch(prompt, /Japanese \(日本語\)/);
      return '{"changes":[]}';
    } });
});

test('Group review reuses the original topic budget and keeps Team indices read-only', async () => {
  const input = {
    where: 'the group chat "Editorial"', earlier: [], fresh: [{ id: 'human', who: 'user' as const, seq: 1, text: 'User: Keep the release name.' }],
    ownerTexts: ['Keep the release name.'], through: 1, more: false,
  };
  const notes = [
    { id: 'group-main', text: 'Main Group note.', pinned: false },
    ...Array.from({ length: 120 }, (_, index) => ({
      id: 'extra-' + index, topic: 'archive', text: ('Archive note ' + index + ' ').padEnd(140, 'x') + (index === 119 ? ' excluded-end' : ''), pinned: false,
    })),
    { id: 'wanted', topic: 'release', text: 'Use release name Autumn.', pinned: false },
  ];
  const result = await reviewGroupBatch({
    groupName: 'Editorial', members: ['Writer'], input, notes,
    teamNotes: [{ id: 'team-main', text: 'Read-only Team main.', pinned: false }],
    redact: String,
    ask: async (_system, prompt) => {
      assert.match(prompt, /\[1\] \(group\) Main Group note\./);
      assert.match(prompt, /\[2\] \(team\) Read-only Team main\./);
      assert.doesNotMatch(prompt, /excluded-end/);
      assert.match(prompt, /older topic entries are not shown/);
      const item = /\[(\d+)\] \(group · release\) Use release name Autumn\./.exec(prompt);
      assert.ok(item);
      return JSON.stringify({ changes: [{ op: 'edit', entry: 2, text: 'Do not change Team.' },
        { op: 'edit', entry: Number(item[1]), text: 'Use release name Winter.' }] });
    },
  });
  assert.deepEqual(result?.changes, [{ op: 'edit', id: 'wanted', before: 'Use release name Autumn.', text: 'Use release name Winter.' }]);
  assert.equal(result?.rejected, 1);
});

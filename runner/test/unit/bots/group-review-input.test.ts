import assert from 'node:assert/strict';
import test from 'node:test';
import { keepResult, resultText } from '../../../src/bots/handoff-result.ts';
import { selectGroupReviewInput, type GroupReviewLedgerRow } from '../../../src/bots/ported/group-review-input.ts';

// Adapts DS-Bot memory.test.js:1560–1573,1674–1691,2695–2706 to native Group ledger identities.
test('Group review fits an oldest-first ledger window, with only authenticated human posts as evidence', () => {
  const event = (seq: number, kind: string, fields: Partial<GroupReviewLedgerRow> = {}): GroupReviewLedgerRow =>
    ({ seq, id: `event-${seq}`, kind, ...fields });
  const ownerText = `文書命名規則統一 ${'x'.repeat(3500)} 文書番号維持`;
  const rows = [
    event(1, 'result', { outcome: 'step' }),
    event(2, 'notice', { text: 'Not a conversation line' }),
    event(3, 'summary', { outcome: 'done' }),
    event(4, 'post', { text: 'User: Unauthenticated' }),
    event(5, 'task-result', { outcome: 'completed' }),
    event(6, 'post', { text: '> Quoted only\n```\nfenced only\n```' }),
    event(7, 'result', { outcome: 'done' }),
    event(8, 'post', { text: 'User: Scheduled', schedule: { id: 'schedule-1' } }),
    event(9, 'post', { text: `${ownerText}\n> Not my words\n\`\`\`txt\nNot my code\n\`\`\`` }),
    ...Array.from({ length: 7 }, (_, i) => event(10 + i, 'result', { outcome: 'done', text: 'Not resolver output' })),
    event(17, 'post-admitted'),
    event(18, 'result', { outcome: 'failed', text: 'Not a reply' }),
  ];
  const longReply = 'Resolver prefix '.repeat(200);
  const kept = keepResult({ threadId: 'synthetic-thread', seq: 1 }, longReply);
  const replies = new Map([1, 3, 5, 7, 10, 11, 12, 13, 14, 15, 16, 18].map(seq => [
    `event-${seq}`, {
      name: seq === 10 ? 'User' : 'Writer',
      result: seq === 11 ? resultText(kept, () => longReply) : seq === 12 ? resultText(kept, () => undefined)
        : { text: `Reply ${seq}`, whole: true },
    },
  ]));
  const input = {
    groupName: 'Launch', rows, replies, ownerPostIds: new Set(['event-6', 'event-8', 'event-9']), redact: (text: string) => text,
  };
  const first = selectGroupReviewInput(input);
  assert.deepEqual(first.earlier.map(line => [line.seq, line.text]), [1, 3, 5, 7].map(seq => [seq, `Writer: Reply ${seq}`]));
  assert.deepEqual(first.fresh.map(line => line.seq), [9, 10, 11, 13, 14, 15, 16]);
  const formattedOwner = `User: ${ownerText}`;
  assert.equal(first.fresh[0].text, `${formattedOwner.slice(0, 2000)} …(middle cut)… ${formattedOwner.slice(-1000)}`);
  assert.deepEqual(first.ownerTexts, [ownerText]);
  assert.equal(first.fresh[1].text, 'Bot "User": Reply 10');
  assert.equal(first.fresh[2].text, `Writer: ${longReply}`.slice(0, 800) + ' …(cut)');
  assert.ok(!first.fresh.some(line => line.text.includes('[preview]')), 'display fallback cannot become review evidence');
  assert.equal(first.where, 'the group chat "Launch"');
  assert.deepEqual(first.source, { seq: 9, id: 'event-9', label: 'group "Launch" #9' });
  assert.deepEqual([first.initialSince, first.through, first.more], [8, 16, false]);

  const noOwner = selectGroupReviewInput({ ...input, ownerPostIds: new Set(['event-8']) });
  assert.deepEqual(noOwner.fresh.map(line => line.seq), [10, 11, 13, 14, 15, 16]);
  assert.deepEqual(noOwner.earlier.map(line => line.seq), [1, 3, 5, 7]);
  assert.deepEqual([noOwner.initialSince, noOwner.through, noOwner.more, noOwner.source, noOwner.ownerTexts], [9, 16, false, undefined, []]);
  const contextOnly = selectGroupReviewInput({ ...input, since: 9 });
  assert.deepEqual(contextOnly.earlier.map(line => line.seq), [3, 5, 7, 9]);
  assert.deepEqual([contextOnly.through, contextOnly.source, contextOnly.ownerTexts], [16, undefined, []]);
  const caughtUp = selectGroupReviewInput({ ...input, since: 16 });
  assert.deepEqual([caughtUp.fresh, caughtUp.earlier, caughtUp.through], [[], [], undefined]);

  const backlog = {
    ...input,
    rows: Array.from({ length: 9 }, (_, i) => event(20 + i, 'post', { text: `${i}${'x'.repeat(1993)}` })),
    ownerPostIds: new Set(Array.from({ length: 9 }, (_, i) => `event-${20 + i}`)),
    since: 19,
  };
  const batch = selectGroupReviewInput(backlog);
  // Exactly 16,000 UTF-16 code units before separators, as in upstream fitted.
  assert.equal(batch.fresh.reduce((sum, line) => sum + line.text.length, 0), 16_000);
  assert.deepEqual(batch.fresh.map(line => line.seq), [20, 21, 22, 23, 24, 25, 26, 27]);
  assert.deepEqual([batch.through, batch.more, batch.source?.seq], [27, true, 27]);
  const next = selectGroupReviewInput({ ...backlog, since: batch.through });
  assert.deepEqual(next.earlier.map(line => line.seq), [24, 25, 26, 27]);
  assert.deepEqual(next.fresh.map(line => line.seq), [28]);
  assert.deepEqual([next.through, next.more, next.source?.seq], [28, false, 28]);
});

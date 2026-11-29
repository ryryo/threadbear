// Timing vectors from deepseek-ai/deepseek-harness 22ddee3792402c3e70ec5f86a63c3e3e895a2f60,
// packages/schedule/schedule/tests/{daily,weekly,recurrence,update,domain-restart}.spec.ts,
// adapted to Threadbear's timing-only API. MIT license: ../../../src/bots/ported/schedule-timing.js.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  decodeBotTiming, firstBotRunAt, isBotRunAt, normalizeBotTiming, resolveBotOccurrence, sameBotTiming,
} from '../../../src/bots/ported/schedule-timing.js';
import type { BotTiming } from '../../../src/bots/ported/schedule-timing.js';

const daily = (time: string, timeZone = 'UTC') => ({ kind: 'daily', time, timeZone } as const);
const weekly = (weekdays: number[], time = '09:00:00', timeZone = 'UTC') => ({ kind: 'weekly', weekdays, time, timeZone } as const);
const every = (everySeconds: number) => ({ kind: 'every', everySeconds } as const);
const first = (timing: BotTiming, now: string) => firstBotRunAt(timing, Date.parse(now));
const decide = (timing: BotTiming, saved: string, now = saved) => resolveBotOccurrence(timing, saved, Date.parse(now));

// R16 independent review: keep the creation milliseconds and phase; do not replay the backlog.
test('selects the latest missed five-minute slot and the first future slot on the original phase', () => {
  const rule = every(300);
  const saved = '2026-09-16T12:05:17.250Z';
  assert.equal(first(rule, '2026-09-16T12:00:17.250Z'), saved);
  assert.deepEqual(decide(rule, saved, '2026-09-16T12:17:34.000Z'), {
    occurrenceAt: '2026-09-16T12:15:17.250Z', nextRunAt: '2026-09-16T12:20:17.250Z',
  });
  assert.deepEqual(decide(rule, saved, '2026-09-16T12:15:17.249Z'), {
    occurrenceAt: '2026-09-16T12:10:17.250Z', nextRunAt: '2026-09-16T12:15:17.250Z',
  });
  const atBoundary = decide(rule, saved, '2026-09-16T12:15:17.250Z');
  assert.deepEqual(atBoundary, { occurrenceAt: '2026-09-16T12:15:17.250Z', nextRunAt: '2026-09-16T12:20:17.250Z' });
  assert.throws(() => decide(rule, atBoundary.nextRunAt!, '2026-09-16T12:15:17.250Z'), /cannot precede/);
  assert.deepEqual(decide(rule, atBoundary.nextRunAt!), {
    occurrenceAt: '2026-09-16T12:20:17.250Z', nextRunAt: '2026-09-16T12:25:17.250Z',
  });
});

// recurrence.spec.ts checks the anchor at varying intervals, backlog lengths, and offsets.
test('does not re-anchor a fixed-rate recurrence after long downtime', () => {
  const base = Date.parse('2000-01-01T00:00:00.125Z');
  for (const seconds of [60, 301, 7_203, 86_400, 604_800]) {
    const interval = seconds * 1_000;
    const target = base + interval;
    const scheduledAt = new Date(target).toISOString();
    assert.equal(firstBotRunAt(every(seconds), base), scheduledAt);
    for (const skipped of [0, 1, 11, 10_000]) {
      for (const offset of [0, 1, interval - 1]) {
        assert.deepEqual(resolveBotOccurrence(every(seconds), scheduledAt, target + skipped * interval + offset), {
          occurrenceAt: new Date(target + skipped * interval).toISOString(),
          nextRunAt: new Date(target + (skipped + 1) * interval).toISOString(),
        });
      }
    }
  }
});

test('normalizes selector edits without changing the meaning of an aliased stored rule', () => {
  const stored = weekly([1, 3], '09:00:00.100', 'US/Eastern');
  const changed = weekly([3, 1], '09:00:00.1', 'America/New_York');
  assert.deepEqual(normalizeBotTiming(changed), weekly([1, 3], '09:00:00.100', 'America/New_York'));
  assert.deepEqual(decodeBotTiming(JSON.parse(JSON.stringify(stored))), stored);
  assert.equal(sameBotTiming(stored, changed), true);
  assert.equal(sameBotTiming(stored, { ...changed, weekdays: [1, 5] }), false);
  assert.equal(sameBotTiming(stored, { ...changed, time: '09:00:00.125' }), false);
  assert.equal(sameBotTiming(stored, { ...changed, timeZone: 'UTC' }), false);
  assert.equal(sameBotTiming(daily('07:05:30'), daily('07:05:30.000')), true);
  assert.equal(sameBotTiming(daily('09:00'), weekly([1, 2, 3, 4, 5, 6, 7])), false);
  assert.equal(sameBotTiming(every(300), every(300)), true);
  assert.equal(sameBotTiming(every(300), every(600)), false);
  assert.deepEqual(normalizeBotTiming(daily('18:25')), daily('18:25:00.000'));
  assert.equal(first(every(600), '2026-09-16T00:01:15.125Z'), '2026-09-16T00:11:15.125Z');
  assert.equal(first(weekly([2], '08:00:00.125', 'Asia/Shanghai'), '2026-09-14T00:01:15.125Z'),
    '2026-09-15T00:00:00.125Z');
});

test('refuses invalid selectors and refuses to normalize an invalid durable row on read', () => {
  for (const value of [
    null, [], {}, every(0), every(59), every(604_801), every(60.5), every(Number.MAX_SAFE_INTEGER),
    { kind: 'every', everySeconds: '60' }, { ...every(60), at: '2026-09-16T00:00:00.125Z' },
    daily('24:00:00'), daily('09:00:61'), daily('9am'), daily('09:00:00.1234'), daily('09:00\n'),
    daily('09:00:00Z'), daily('09:00:00', ' UTC'), daily('09:00:00', 'CST'), daily('09:00:00', '+08:00'),
    daily('09:00:00', 'Unknown/Zone'), { kind: 'daily', time: '09:00:00' },
    weekly([]), weekly([0]), weekly([8]), weekly([1.5]), weekly([1, 1]), { ...weekly([1]), weekdays: ['1'] },
    { ...daily('09:00'), weekdays: [1] }, { ...weekly([1]), extra: true },
  ]) assert.throws(() => normalizeBotTiming(value), RangeError, JSON.stringify(value));
  for (const value of [daily('09:00:00'), daily('09:00:00.1'), weekly([3, 1], '09:00:00.000')]) {
    assert.throws(() => decodeBotTiming(value), RangeError);
  }
  for (const value of [every(60), every(61), every(604_800)]) assert.deepEqual(decodeBotTiming(value), value);
  assert.throws(() => decide(every(300), '2026-02-30T00:00:00.000Z'), /scheduledAt/);
  assert.throws(() => decide(every(300), '2026-09-16T00:00:00Z'), /scheduledAt/);
});

test('preserves exact seconds, fractional seconds, Gregorian calendar, and local ISO weekdays', () => {
  const shanghai = daily('23:00:00', 'Asia/Shanghai');
  assert.equal(first(shanghai, '2026-09-16T14:59:59.999Z'), '2026-09-16T15:00:00.000Z');
  assert.equal(first(shanghai, '2026-09-16T15:00:00.000Z'), '2026-09-17T15:00:00.000Z');
  assert.equal(first(daily('07:05:30'), '2026-09-16T00:00:00Z'), '2026-09-16T07:05:30.000Z');
  for (const fraction of ['1', '12', '123']) {
    const time = `23:00:00.${fraction}`;
    const ms = fraction.padEnd(3, '0');
    assert.equal(first(daily(time, 'Asia/Shanghai'), '2026-09-16T15:00:00Z'), `2026-09-16T15:00:00.${ms}Z`);
    assert.equal(first(weekly([3], time, 'Asia/Shanghai'), '2026-09-16T15:00:00Z'), `2026-09-16T15:00:00.${ms}Z`);
  }
  assert.equal(first(daily('23:00'), '2000-02-28T23:00:00Z'), '2000-02-29T23:00:00.000Z');
  assert.equal(first(daily('23:00'), '2100-02-28T23:00:00Z'), '2100-03-01T23:00:00.000Z');
  assert.equal(first(weekly([5, 2], '09:00', 'Europe/Paris'), '2026-09-14T00:00:00Z'), '2026-09-15T07:00:00.000Z');
  assert.equal(first(weekly([1], '18:25:00'), '2026-09-14T18:25:00Z'), '2026-09-21T18:25:00.000Z');
  assert.equal(first(weekly([1], '00:30', 'Asia/Shanghai'), '2026-09-13T16:00:00Z'), '2026-09-13T16:30:00.000Z');
});

test('coalesces a weekly backlog to the latest selected weekday and advances beyond it', () => {
  const rule = weekly([1]);
  const saved = '2026-08-03T09:00:00.000Z';
  assert.deepEqual(decide(rule, saved, '2026-09-14T08:59:59.999Z'), {
    occurrenceAt: '2026-09-07T09:00:00.000Z', nextRunAt: '2026-09-14T09:00:00.000Z',
  });
  assert.deepEqual(decide(rule, saved, '2026-09-14T09:00:00Z'), {
    occurrenceAt: '2026-09-14T09:00:00.000Z', nextRunAt: '2026-09-21T09:00:00.000Z',
  });
  assert.deepEqual(decide(daily('23:00', 'Asia/Shanghai'), '1800-01-01T14:54:17.000Z', '2026-09-16T14:59:59Z'), {
    occurrenceAt: '2026-09-15T15:00:00.000Z', nextRunAt: '2026-09-16T15:00:00.000Z',
  });
});

test('skips the New York spring gap outright for both daily seconds and a whole-minute weekly rule', () => {
  const zone = 'America/New_York';
  const rule = daily('02:30:30', zone);
  const saved = '2026-03-07T07:30:30.000Z';
  assert.equal(first(rule, '2026-03-07T00:00:00Z'), saved);
  assert.equal(first(rule, '2026-03-08T05:00:00Z'), '2026-03-09T06:30:30.000Z');
  assert.deepEqual(decide(rule, saved, '2026-03-08T12:00:00Z'), {
    occurrenceAt: saved, nextRunAt: '2026-03-09T06:30:30.000Z',
  });
  const sunday = weekly([7], '02:30:00', zone);
  assert.equal(first(sunday, '2026-03-07T00:00:00Z'), '2026-03-15T06:30:00.000Z');
  assert.deepEqual(decide(sunday, '2026-03-01T07:30:00.000Z', '2026-03-08T12:00:00Z'), {
    occurrenceAt: '2026-03-01T07:30:00.000Z', nextRunAt: '2026-03-15T06:30:00.000Z',
  });
});

test('chooses only the early New York overlap, even if called between its two UTC instants', () => {
  const zone = 'America/New_York';
  const saved = '2026-11-01T05:30:30.000Z';
  const between = '2026-11-01T06:00:00Z';
  for (const [rule, next] of [
    [daily('01:30:30', zone), '2026-11-02T06:30:30.000Z'],
    [weekly([7], '01:30:30', zone), '2026-11-08T06:30:30.000Z'],
  ] as const) {
    assert.equal(first(rule, '2026-11-01T04:00:00Z'), saved);
    assert.equal(first(rule, between), next);
    assert.deepEqual(decide(rule, saved, '2026-11-01T06:30:30Z'), { occurrenceAt: saved, nextRunAt: next });
    assert.throws(() => decide(rule, next, '2026-11-01T06:30:30Z'), /cannot precede/);
  }
});

test('matches the original Lord Howe half-hour transitions and Apia skipped date', () => {
  const lordHowe = 'Australia/Lord_Howe';
  assert.equal(first(daily('12:00', lordHowe), '2026-04-04T01:00:00Z'), '2026-04-05T01:30:00.000Z');
  assert.equal(first(daily('12:00', lordHowe), '2026-10-03T01:30:00Z'), '2026-10-04T01:00:00.000Z');
  assert.equal(first(daily('02:15', lordHowe), '2026-10-03T15:00:00Z'), '2026-10-04T15:15:00.000Z');
  const overlap = '2026-04-04T14:45:00.000Z';
  assert.equal(first(daily('01:45', lordHowe), '2026-04-04T13:00:00Z'), overlap);
  assert.deepEqual(decide(daily('01:45', lordHowe), overlap, '2026-04-04T15:10:00Z'), {
    occurrenceAt: overlap, nextRunAt: '2026-04-05T15:15:00.000Z',
  });
  assert.deepEqual(decide(weekly([7], '01:45', lordHowe), overlap, '2026-04-04T15:10:00Z'), {
    occurrenceAt: overlap, nextRunAt: '2026-04-11T15:15:00.000Z',
  });
  const apia = daily('12:00', 'Pacific/Apia');
  const saved = '2011-12-29T22:00:00.000Z';
  const next = '2011-12-30T22:00:00.000Z'; // Local December 31.
  assert.equal(first(apia, '2011-12-29T21:59:59Z'), saved);
  assert.equal(first(apia, saved), next);
  assert.deepEqual(decide(apia, saved), { occurrenceAt: saved, nextRunAt: next });
});

test('matches the historical Anchorage date-line rollback and second-precision offsets in the original DB vectors', () => {
  const rule = daily('12:00:00', 'America/Anchorage');
  const saved = '1867-10-17T21:59:36.000Z';
  assert.equal(first(rule, '1867-10-17T00:00:00Z'), saved);
  assert.deepEqual(decide(rule, saved, '1867-10-19T06:00:00Z'), {
    occurrenceAt: '1867-10-18T21:59:36.000Z', nextRunAt: '1867-10-20T21:59:36.000Z',
  });
  assert.equal(first(daily('12:00:00.125', 'America/Anchorage'), '1867-10-17T00:00:00Z'), '1867-10-17T21:59:36.125Z');
});

test('keeps a committed UTC floor after JSON reload and excludes a second run on the same local date', () => {
  const stored = { timing: daily('23:00:00.000', 'Asia/Shanghai'), nextRunAt: '2026-09-16T14:00:00.000Z' };
  const row = JSON.parse(JSON.stringify(stored)) as typeof stored;
  const rule = decodeBotTiming(row.timing);
  const choice = decide(rule, row.nextRunAt, '2026-09-16T14:30:00Z');
  assert.deepEqual(choice, { occurrenceAt: '2026-09-16T14:00:00.000Z', nextRunAt: '2026-09-17T15:00:00.000Z' });
  assert.throws(() => decide(rule, choice.nextRunAt!, '2026-09-16T15:00:00Z'), /cannot precede/);
  assert.deepEqual(row, stored);
  const alias = decodeBotTiming(weekly([2], '09:00:00.000', 'US/Eastern'));
  const saved = '2026-09-15T14:00:00.000Z'; // Current zone data says 13:00Z, but cannot move a committed target back.
  assert.deepEqual(decide(alias, saved, '2026-09-15T15:00:00Z'), {
    occurrenceAt: saved, nextRunAt: '2026-09-22T13:00:00.000Z',
  });
  assert.deepEqual(decide(daily('01:30:00', 'US/Eastern'), '2026-11-01T06:30:00.000Z', '2026-11-01T06:45:00Z'), {
    occurrenceAt: '2026-11-01T06:30:00.000Z', nextRunAt: '2026-11-02T06:30:00.000Z',
  });
});

test('bounds durable UTC years without excluding local years zero and ten thousand', () => {
  const min = '0001-01-01T00:00:00.000Z';
  const max = '9999-12-31T23:59:59.999Z';
  for (const value of [min, max, '2026-09-16T00:00:00.125Z']) assert.equal(isBotRunAt(value), true);
  for (const value of [null, 0, '0000-12-31T23:59:59.999Z', '+010000-01-01T00:00:00.000Z',
    '2026-02-30T00:00:00.000Z', '2026-09-16T00:00:00Z', '2026-09-16T00:00:00.000+00:00']) {
    assert.equal(isBotRunAt(value), false);
  }
  assert.equal(first(daily('23:30', 'Etc/GMT+1'), min), '0001-01-01T00:30:00.000Z');
  assert.equal(first(weekly([1], '00:00', 'Etc/GMT-1'), min), '0001-01-07T23:00:00.000Z');
  assert.deepEqual(decide(daily('00:00', 'Etc/GMT+1'), min), { occurrenceAt: min, nextRunAt: '0001-01-01T01:00:00.000Z' });
  assert.equal(first(daily('00:30', 'Etc/GMT-1'), '9999-12-31T23:00:00Z'), '9999-12-31T23:30:00.000Z');
  for (const rule of [daily('23:59:59.999'), weekly([5], '23:59:59.999'), every(60)]) {
    assert.equal(first(rule, '9999-12-31T23:58:59.999Z'), max);
    assert.deepEqual(decide(rule, max), { occurrenceAt: max });
    assert.equal(first(rule, max), undefined);
    for (const outside of [NaN, Infinity, 0.5, Date.parse(min) - 1, Date.parse(max) + 1]) {
      assert.throws(() => firstBotRunAt(rule, outside), RangeError);
      assert.throws(() => resolveBotOccurrence(rule, max, outside), RangeError);
    }
  }
  assert.deepEqual(decide(daily('23:30', 'Etc/GMT+1'), '9999-12-30T00:30:00.000Z', max), {
    occurrenceAt: '9999-12-31T00:30:00.000Z',
  });
});

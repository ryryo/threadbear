/*
 * Adapted from deepseek-ai/deepseek-harness 22ddee3792402c3e70ec5f86a63c3e3e895a2f60:
 * packages/schedule/schedule/src/domain.ts (492730d1c1a3e456526f9809d3ca146fb7a43158)
 * and update.ts (5b15bbd756e32c428576052bff09489a0e3f9e70), and
 * packages/util/time/src/instant.ts (60aac90ffbd25055def4fffd5dca358c9c9bdfa7).
 * Extracted the recurring timing decisions; use Date and Intl instead of the
 * Temporal dependency, and return Threadbear's nextRunAt UTC field.
 * SPDX-License-Identifier: MIT
 *
 * MIT License
 *
 * Copyright (c) 2026 DeepSeek
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const MIN_FOUR_DIGIT_YEAR_MS = Date.parse('0001-01-01T00:00:00.000Z');
const MAX_FOUR_DIGIT_YEAR_MS = Date.parse('9999-12-31T23:59:59.999Z');
const UTC_INSTANT = /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;
const DAY_MS = 86_400_000;
// A local date is represented by midnight of that date in the UTC calendar.
// Its year can be 0 or 10000 even when the actual instant has a four-digit year.
const LAST_LOCAL_DATE = Math.floor(MAX_FOUR_DIGIT_YEAR_MS / DAY_MS) * DAY_MS + DAY_MS;
const LOCAL_CLOCK = /^((?:[01]\d|2[0-3]):[0-5]\d)(?::([0-5]\d)(?:\.(\d{1,3}))?)?$/;
const IANA_ZONE = /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$/;
const GMT_OFFSET = /^GMT([+-])(\d{2}):([0-5]\d)(?::([0-5]\d))?$/;

function isFourDigitYearInstant(epoch) {
  return Number.isSafeInteger(epoch) && epoch >= MIN_FOUR_DIGIT_YEAR_MS && epoch <= MAX_FOUR_DIGIT_YEAR_MS;
}

export function isBotRunAt(value) {
  if (typeof value !== 'string' || !UTC_INSTANT.test(value)) return false;
  const epoch = Date.parse(value);
  return isFourDigitYearInstant(epoch) && new Date(epoch).toISOString() === value;
}

function requireDecisionTime(acceptedAt) {
  if (!isFourDigitYearInstant(acceptedAt)) {
    throw new RangeError('acceptedAt must be a representable four-digit-year UTC instant.');
  }
}

function normalizeTime(time) {
  const fields = typeof time === 'string' && LOCAL_CLOCK.exec(time);
  if (!fields) throw new RangeError('time must be HH:mm or HH:mm:ss with optional 1-3 fractional digits.');
  const [, minutes, seconds = '00', fraction = ''] = fields;
  return `${minutes}:${seconds}.${fraction.padEnd(3, '0')}`;
}

function zoneFormatter(timeZone) {
  if (typeof Intl === 'undefined' || typeof Intl.DateTimeFormat !== 'function') {
    throw new Error('IANA time zone data is unavailable in this runtime.');
  }
  return new Intl.DateTimeFormat('en-US', { timeZone, numberingSystem: 'latn', timeZoneName: 'longOffset' });
}

function normalizeZone(timeZone) {
  if (timeZone === 'UTC') return timeZone;
  if (typeof timeZone !== 'string' || timeZone.trim() !== timeZone || !IANA_ZONE.test(timeZone)) {
    throw new RangeError('timeZone must be UTC or an IANA Area/Location name.');
  }
  const canonical = zoneFormatter(timeZone).resolvedOptions().timeZone;
  if (canonical !== 'UTC' && !IANA_ZONE.test(canonical)) {
    throw new RangeError('timeZone must resolve to UTC or an IANA Area/Location name.');
  }
  return canonical;
}

function normalizeWeekdays(weekdays) {
  if (!Array.isArray(weekdays) || weekdays.length === 0) {
    throw new RangeError('weekly.weekdays must be a non-empty array of ISO weekday numbers.');
  }
  const unique = new Set();
  for (const weekday of weekdays) {
    if (!Number.isInteger(weekday) || weekday < 1 || weekday > 7) {
      throw new RangeError('Each weekly.weekdays entry must be an integer from 1 (Monday) through 7 (Sunday).');
    }
    if (unique.has(weekday)) throw new RangeError(`weekly.weekdays must not repeat weekday ${weekday}.`);
    unique.add(weekday);
  }
  return Object.freeze([...unique].sort((left, right) => left - right));
}

function hasExactKeys(value, keys) {
  return Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

export function normalizeBotTiming(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new RangeError('botTiming must be an object.');
  }
  switch (value.kind) {
    case 'every': {
      if (!hasExactKeys(value, ['kind', 'everySeconds'])) break;
      const { everySeconds } = value;
      // Threadbear's Bot form offers 1 minute to 7 days; DSH stores integer seconds.
      if (!Number.isSafeInteger(everySeconds) || everySeconds < 60 || everySeconds > 604_800) {
        throw new RangeError('everySeconds must be an integer from 60 through 604800.');
      }
      return Object.freeze({ kind: 'every', everySeconds });
    }
    case 'daily':
      if (!hasExactKeys(value, ['kind', 'time', 'timeZone'])) break;
      return Object.freeze({ kind: 'daily', time: normalizeTime(value.time), timeZone: normalizeZone(value.timeZone) });
    case 'weekly':
      if (!hasExactKeys(value, ['kind', 'time', 'timeZone', 'weekdays'])) break;
      return Object.freeze({ kind: 'weekly', time: normalizeTime(value.time), timeZone: normalizeZone(value.timeZone),
        weekdays: normalizeWeekdays(value.weekdays) });
  }
  throw new RangeError('botTiming must contain exactly kind and the fields for that recurrence.');
}

export function decodeBotTiming(value) {
  const timing = normalizeBotTiming(value);
  if (timing.kind === 'every') return timing;
  if (timing.time !== value.time || (timing.kind === 'weekly' && timing.weekdays.some((day, i) => day !== value.weekdays[i]))) {
    throw new RangeError('Stored botTiming must use normalized time and weekdays.');
  }
  // Log decoding in DSH preserves the stored alias; only creation canonicalizes it.
  return Object.freeze({ ...timing, timeZone: value.timeZone });
}

export function sameBotTiming(left, right) {
  // Normalization gives both objects the same property order and ascending weekdays.
  return JSON.stringify(normalizeBotTiming(left)) === JSON.stringify(normalizeBotTiming(right));
}

function buildOffsetReader(timeZone) {
  if (timeZone === 'UTC') return () => 0;
  const formatter = zoneFormatter(timeZone);
  return (epoch) => {
    const name = formatter.formatToParts(epoch).find(part => part.type === 'timeZoneName')?.value;
    if (name === 'GMT') return 0;
    const parts = name && GMT_OFFSET.exec(name);
    if (!parts || Number(parts[2]) >= 24) throw new Error('IANA offset unavailable in this runtime.');
    const [, sign, hours, minutes, seconds = '00'] = parts;
    return (sign === '-' ? -1 : 1) * ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1_000;
  };
}

function localDate(epoch, offsetAt) {
  return Math.floor((epoch + offsetAt(epoch)) / DAY_MS) * DAY_MS;
}

function resolveLocalInstant(local, offsetAt) {
  // Temporal's named-zone lookup probes on both sides of the nominal wall time.
  // Use the exact ICU offsets, including historical seconds, then round-trip each
  // candidate. No candidate means a gap; two candidates mean use the earlier one.
  const offsets = new Set([offsetAt(local - DAY_MS), offsetAt(local + DAY_MS)]);
  let earlier;
  for (const offset of offsets) {
    const candidate = local - offset;
    if (candidate + offsetAt(candidate) === local && (earlier === undefined || candidate < earlier)) {
      earlier = candidate;
    }
  }
  return earlier;
}

function calendarRule(timing) {
  return {
    offsetAt: buildOffsetReader(timing.timeZone),
    time: Date.parse(`1970-01-01T${timing.time}Z`),
    matches: timing.kind === 'daily' ? () => true : date => timing.weekdays.includes(new Date(date).getUTCDay() || 7),
  };
}

// DSH nextMatchingTarget: begin at the decision's local day, or after the delivered day.
function nextMatchingTarget({ offsetAt, time, matches }, now, afterDate) {
  let date = localDate(now, offsetAt);
  if (afterDate !== undefined && date <= afterDate) date = afterDate + DAY_MS;
  for (; date <= LAST_LOCAL_DATE; date += DAY_MS) {
    if (!matches(date)) continue;
    const target = resolveLocalInstant(date + time, offsetAt);
    if (target === undefined) continue;
    if (target > MAX_FOUR_DIGIT_YEAR_MS) return undefined;
    if (target >= MIN_FOUR_DIGIT_YEAR_MS && target > now) return new Date(target).toISOString();
  }
  return undefined;
}

function latestDueOccurrence({ offsetAt, time, matches }, acceptedAt, savedTarget) {
  // A date-line rollback can make the current local date earlier than a due date.
  let date = Math.floor(acceptedAt / DAY_MS) * DAY_MS + DAY_MS;
  for (;; date -= DAY_MS) {
    if (!matches(date)) continue;
    const candidate = resolveLocalInstant(date + time, offsetAt);
    if (candidate === undefined || candidate > acceptedAt) continue;
    // A committed target remains due even if current tzdata places the rule before it.
    return Math.max(candidate, savedTarget);
  }
}

function decision(occurrence, nextRunAt) {
  const occurrenceAt = new Date(occurrence).toISOString();
  return Object.freeze(nextRunAt === undefined ? { occurrenceAt } : { occurrenceAt, nextRunAt });
}

export function firstBotRunAt(value, acceptedAt) {
  const timing = normalizeBotTiming(value);
  requireDecisionTime(acceptedAt);
  if (timing.kind !== 'every') return nextMatchingTarget(calendarRule(timing), acceptedAt);
  const target = acceptedAt + timing.everySeconds * 1_000;
  return isFourDigitYearInstant(target) ? new Date(target).toISOString() : undefined;
}

export function resolveBotOccurrence(value, scheduledAt, acceptedAt) {
  const timing = normalizeBotTiming(value);
  requireDecisionTime(acceptedAt);
  if (!isBotRunAt(scheduledAt)) throw new RangeError('scheduledAt must be a canonical four-digit-year UTC instant.');
  const savedTarget = Date.parse(scheduledAt);
  if (acceptedAt < savedTarget) throw new RangeError('acceptedAt cannot precede the active scheduledAt.');
  if (timing.kind === 'every') {
    const interval = timing.everySeconds * 1_000;
    const steps = Math.floor((acceptedAt - savedTarget) / interval);
    const occurrence = savedTarget + steps * interval;
    const next = occurrence + interval;
    return decision(occurrence, isFourDigitYearInstant(next) ? new Date(next).toISOString() : undefined);
  }
  const rule = calendarRule(timing);
  const occurrence = latestDueOccurrence(rule, acceptedAt, savedTarget);
  return decision(occurrence, nextMatchingTarget(rule, acceptedAt, localDate(occurrence, rule.offsetAt)));
}

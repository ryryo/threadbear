// Adapted for Threadbear from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/src/host/schedules.js (selectorOf and schedule-pause).
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0;
// see third_party/dsbot/LICENSE and NOTICE.

import { decodeBotTiming, normalizeBotTiming } from '../../ported/schedule-timing.js';

const MAX_TITLE = 120;
// A time input reports HH:mm, or HH:mm:ss when the browser's picker shows seconds.
const TIME = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(?:\.\d{1,3})?)?$/;
const pad = number => String(number).padStart(2, '0');
const CONFLICT = 'This Bot schedule changed. Reload it before saving.';
const changed = error => error?.message === CONFLICT || error?.message === `Couldn't save the schedule to the backend: ${CONFLICT}`;

// Keep new elapsed and wall-clock rules in the Scheduler's exact representation.
export function runnerTiming(when, now = Date.now()) {
  switch (when?.kind) {
    case 'at': {
      const at = new Date(String(when.at ?? ''));
      if (!Number.isFinite(at.getTime())) throw new Error('Pick a date and time');
      if (at.getTime() <= now) throw new Error('Pick a time in the future');
      return { at: at.toISOString() };
    }
    case 'daily':
    case 'weekly': {
      const time = String(when.time ?? '');
      if (!TIME.test(time)) throw new Error('Pick a time of day');
      const weekdays = when.kind === 'weekly'
        ? [...new Set((Array.isArray(when.weekdays) ? when.weekdays : []).map(Number))].filter(day => Number.isInteger(day) && day >= 1 && day <= 7).sort()
        : null;
      if (weekdays?.length === 0) throw new Error('Pick at least one day');
      const { timezone } = runnerZone(when.timeZone);
      if (!timezone) throw new Error('Pick a time zone');
      return { botTiming: normalizeBotTiming({ kind: when.kind, time, timeZone: timezone, ...(weekdays && { weekdays }) }) };
    }
    case 'every': {
      const minutes = Number(when.minutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 7 * 24 * 60) throw new Error('Repeat every 1 minute to 7 days');
      return { botTiming: normalizeBotTiming({ kind: 'every', everySeconds: minutes * 60 }) };
    }
    case 'cron': {
      const cron = String(when.expression ?? '').trim();
      if (!cron) throw new Error('Enter a schedule');
      return { cron, ...runnerZone(when.timeZone) };
    }
    default: throw new Error('Pick when it runs');
  }
}

function runnerZone(value) {
  if (value === undefined) return {}; // legacy row: keep the Runner's inherited zone
  const timezone = value.trim();
  if (!timezone) throw new Error('Pick a time zone');
  try { new Intl.DateTimeFormat('en-US', { timeZone: timezone }); }
  catch { throw new Error('Pick a valid time zone'); }
  return { timezone };
}

// Invert the form's simple wall-clock patterns and the native editor's 1-5.
// Preserve everything else as cron. Never infer an elapsed interval from cron.
function projectedTiming(row) {
  if (row.botTiming !== undefined) {
    try { return { ...decodeBotTiming(row.botTiming), exactTiming: true }; }
    catch { return { kind: 'rrule' }; }
  }
  if (row.at !== undefined) return { kind: 'at' };
  if (typeof row.cron !== 'string') return { kind: 'rrule' };
  const m = /^(\d{1,2})\s+(\d{1,2})\s+\*\s+\*\s+(\*|1-5|[0-7](?:,[0-7])*)$/.exec(row.cron.trim());
  if (m && Number(m[1]) < 60 && Number(m[2]) < 24) {
    const time = `${pad(m[2])}:${pad(m[1])}`;
    if (m[3] === '*') return { kind: 'daily', time };
    const weekdays = m[3] === '1-5' ? [1, 2, 3, 4, 5]
      : [...new Set(m[3].split(',').map(day => Number(day) || 7))].sort();
    return { kind: 'weekly', time, weekdays };
  }
  return { kind: 'cron', expression: row.cron };
}

export function sameScheduleTarget(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === 'group') return a.groupId === b.groupId;
  if (a.kind === 'newConversation') return a.botId === b.botId;
  return a.kind === 'conversation' && a.botId === b.botId && a.conversationId === b.conversationId && a.threadId === b.threadId;
}

export function toScheduleTask(row) {
  const target = row?.botTarget;
  if (!target || !['conversation', 'newConversation', 'group'].includes(target.kind)) return undefined;
  const { id, title, text, timezone, updatedAt, lastRun, runs, runRequestedAt } = row;
  const botTarget = target.kind === 'group' ? { kind: target.kind, groupId: target.groupId }
    : target.kind === 'newConversation' ? { kind: target.kind, botId: target.botId }
      : { kind: target.kind, botId: target.botId, conversationId: target.conversationId, threadId: target.threadId };
  return {
    id, title, prompt: text, updatedAt, runs, runRequestedAt, botTarget, targetLabel: row.botTargetLabel,
    ...(target.kind === 'group' ? { roomId: target.groupId } : { botId: target.botId }),
    scheduledAt: row.nextRunAt ?? row.at, onceAt: row.at, timeZone: timezone,
    ...projectedTiming(row),
    status: row.finishedAt ? 'ended' : row.paused ? 'paused' : 'active',
    lastRun: lastRun && { at: lastRun.at, outcome: lastRun.outcome, note: lastRun.note },
  };
}

const lateOnce = (task, now) => (task.kind === 'at' || task.kind === 'after') && Date.parse(task.onceAt ?? task.scheduledAt) <= now;

// Existing Runner methods supplied by the parent, already bound to the allowed
// scope. This adapter does not transport requests, grant permission, or store
// schedules. The Runner independently validates each timing rule before saving.
export function createRunnerScheduleActions({ list, create, update, remove, run, openSettings }, {
  timing = runnerTiming, project = toScheduleTask, isConflict = changed, now = Date.now,
  makeRunOperationId, isRunRejected = () => false,
} = {}) {
  const pendingRuns = new Map();
  const tasks = async () => (await list()).schedules.map(project).filter(Boolean);
  function result({ schedule }, previous) {
    const task = project(schedule);
    if (!task || (previous && (task.id !== previous.id || !sameScheduleTarget(task.botTarget, previous.botTarget)))) throw new Error('No such task');
    // Mutations do not return botTargetLabel on the current Runner.
    return task.targetLabel === undefined && previous?.targetLabel !== undefined ? { ...task, targetLabel: previous.targetLabel } : task;
  }
  const titleText = value => {
    const title = String(value ?? '').trim();
    if (!title) throw new Error('Give the task a name');
    if (title.length > MAX_TITLE) throw new Error('Keep the name under 120 characters');
    return title;
  };
  const promptText = value => {
    const text = String(value ?? '').trim();
    if (!text) throw new Error('Say what the Bot should do');
    return text;
  };
  async function pause(task, active) {
    let current = task;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (!current || current.status === 'ended') throw new Error('No such task');
      if (current.status === (active ? 'active' : 'paused')) return current;
      if (lateOnce(current, now())) throw new Error(active ? 'Pick a time in the future' : 'This task is due now and can’t be paused.');
      try {
        return result(await update({ scheduleId: current.id, expectedUpdatedAt: current.updatedAt, paused: !active }), current);
      } catch (error) {
        // A known CAS rejection was not applied, so re-read and retry only this
        // explicit on/off request. Do not retry a lost ACK or an editor save.
        if (!isConflict(error)) throw error;
        if (attempt !== 0) throw new Error('The task just changed. Try again.');
        current = (await tasks()).find(row => row.id === task.id && sameScheduleTarget(row.botTarget, task.botTarget));
      }
    }
  }
  async function runTask(task) {
    const { id: scheduleId } = task;
    if (!makeRunOperationId) return result(await run({ scheduleId }), task);
    const input = pendingRuns.get(scheduleId) ?? {
      scheduleId, expectedUpdatedAt: task.updatedAt, operationId: makeRunOperationId(),
    };
    pendingRuns.set(scheduleId, input);
    try {
      const next = result(await run(input), task);
      pendingRuns.delete(scheduleId);
      return next;
    } catch (error) {
      if (isRunRejected(error)) pendingRuns.delete(scheduleId);
      throw error;
    }
  }
  return {
    schedules: async () => ({ available: true, canPause: Boolean(update), tasks: await tasks() }),
    ...(create && { scheduleCreate: async ({ target, title, prompt, when }) => result(await create({
      title: titleText(title), text: promptText(prompt), botTarget: target, ...timing(when, now()),
    })) }),
    ...(update && { schedulePause: pause, scheduleUpdate: async (task, { title, prompt, when }) => result(await update({
      scheduleId: task.id, expectedUpdatedAt: task.updatedAt,
      ...(title !== undefined && { title: titleText(title) }),
      ...(prompt !== undefined && { text: promptText(prompt) }),
      ...(when !== undefined && timing(when, now())),
    }), task) }),
    ...(remove && { scheduleDelete: task => remove({ scheduleId: task.id, expectedUpdatedAt: task.updatedAt }) }),
    ...(run && { scheduleRun: runTask }),
    openSettings,
  };
}

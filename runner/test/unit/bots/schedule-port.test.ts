// Some assertions are adapted from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a
// test/schedule-timing-text.test.js and test/schedules.test.js. Copyright 2026
// Fei2411 and the DS Bot contributors, Apache-2.0; see third_party/dsbot/LICENSE and NOTICE.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { firstBotRunAt } from '../../../src/bots/ported/schedule-timing.js';
import { botScheduleMethods } from '../../../src/bots/schedule-rpc.ts';
import { BotScheduleTargets } from '../../../src/bots/schedule-target.ts';
import { nextRun, parseCron } from '../../../src/cron.ts';
import { nullLogger } from '../../../src/log.ts';
import type { Schedule } from '../../../src/protocol.ts';
import { Scheduler } from '../../../src/schedules.ts';
import { makeHarness, tick } from '../../helpers/fakes.ts';
import { join } from 'node:path';
import { createScheduleViews, SCHEDULE_CSS } from '../../../src/bots/profile-panel/schedule-port/schedules.mjs';
import { createRunnerScheduleActions, runnerTiming, toScheduleTask, type Catalog, type RunnerSchedulePorts, type RunnerScheduleRow, type ScheduleActions, type Task, type TaskPatch } from '../../../src/bots/profile-panel/schedule-port/runner-adapter.mjs';

type TestProps = Record<string, unknown> & {
  onClick: () => void;
  onChange: (event: { target: { value: string } }) => void;
  onSubmit: (event: { preventDefault: () => void }) => void;
  onRefresh: () => Promise<void>;
  mutate: (id: string, work: () => Promise<Task>) => Promise<Task>;
  task: Task;
};
type View = (props: TestProps) => Node;
type Node = { type: unknown; props: TestProps; children: (Node | string | number | boolean | null | undefined)[] };
type Slot = { value?: unknown; ref?: { current: unknown }; deps?: readonly unknown[]; cleanup?: (() => void) | void };
let render: { take: () => Slot; effects: (() => void)[] };
// Stand in for React, not for the form, list, or action handlers. No browser is opened.
const React = {
  Fragment: Symbol('fragment'),
  createElement: (type: Node['type'], props: Record<string, unknown> | null, ...children: unknown[]): Node =>
    ({ type, props: (props ?? {}) as TestProps, children: children.flat(Infinity) as Node['children'] }),
  useState<T>(initial: T | (() => T)): [T, (next: T | ((current: T) => T)) => void] {
    const entry = render.take();
    if (!('value' in entry)) entry.value = typeof initial === 'function' ? (initial as () => T)() : initial;
    return [entry.value as T, next => { entry.value = typeof next === 'function' ? (next as (current: T) => T)(entry.value as T) : next; }];
  },
  useRef: <T>(current: T) => (render.take().ref ??= { current }) as { current: T },
  useEffect(run: () => Slot['cleanup'], deps: readonly unknown[]) {
    const entry = render.take();
    if (entry.deps?.length === deps.length && deps.every((dep, i) => Object.is(dep, entry.deps?.[i]))) return;
    entry.deps = deps;
    render.effects.push(() => { entry.cleanup?.(); entry.cleanup = run(); });
  },
};
function mount<Props>(component: (props: Props) => Node, initial: Props, t: TestContext) {
  const slots: Slot[] = [];
  let props = initial;
  let unmounted = false;
  const unmount = () => {
    if (unmounted) return;
    unmounted = true;
    for (const entry of slots) entry?.cleanup?.();
  };
  t.after(unmount);
  return {
    tree() {
      assert.equal(unmounted, false);
      let index = 0;
      render = { take: () => slots[index++] ??= {}, effects: [] };
      const tree = component(props);
      for (const run of render.effects) run();
      return tree;
    },
    update(next: Props) { props = next; },
    unmount,
  };
}
const text = (node: Node): string => node.children.map(child => typeof child === 'string' ? child : child && typeof child === 'object' ? text(child) : '').join('');
const nodes = (tree: Node['children'][number] | Node['children'], match: (node: Node) => boolean): Node[] => Array.isArray(tree)
  ? tree.flatMap(node => nodes(node, match))
  : tree && typeof tree === 'object' ? [...(match(tree) ? [tree] : []), ...nodes(tree.children, match)] : [];
const element = (tree: Node, type: unknown, label?: string) => {
  const node = nodes(tree, node => node.type === type && (label === undefined || (node.props['aria-label'] ?? text(node)) === label))[0];
  assert.ok(node, `missing element: ${String(type)} ${label ?? ''}`);
  return node;
};
const button = (tree: Node, label: string) => element(tree, 'button', label);
const componentOf = (node: Node): View => {
  if (typeof node.type !== 'function') throw new Error('expected a test component');
  return node.type as View;
};
const field = (tree: Node, label: string) => {
  const node = nodes(tree, node => typeof node.type === 'string' && ['input', 'select', 'textarea'].includes(node.type) && node.props['aria-label'] === label)[0];
  assert.ok(node, `missing field: ${label}`);
  return node;
};
const alerts = (tree: Node) => nodes(tree, node => node.props.role === 'alert').map(text);
const set = (tree: Node, label: string, value: string) => field(tree, label).props.onChange({ target: { value } });
const submit = (tree: Node) => tree.props.onSubmit({ preventDefault() {} });
const settle = () => new Promise(resolve => setImmediate(resolve));
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const now = Date.parse('2030-02-01T12:00:00Z');
const next = '2030-02-04T03:45:00.000Z';
const copy = (key: string, args?: Record<string, string | number>) => key.replace(/\{(\w+)\}/g, (part, name) => String(args?.[name] ?? part));
const views = createScheduleViews({
  React, t: copy, dateLocale: () => 'en-US', localZone: () => 'UTC', now: () => now,
  Segmented: 'segmented', BotAvatar: 'bot-mark', RoomAvatar: 'room-mark', ClockIcon: 'clock',
  PauseIcon: 'pause', ResumeIcon: 'resume', PlusIcon: 'plus', TrashIcon: 'trash',
});
const a = { kind: 'conversation', botId: 'b1', conversationId: 'c1', threadId: 't1' } as const;
const b = { kind: 'conversation', botId: 'b1', conversationId: 'c2', threadId: 't2' } as const;
const c = { kind: 'newConversation', botId: 'b2' } as const;
const g = { kind: 'group', groupId: 'g1' } as const;
const targets = [a, b, c, g].map((botTarget, i) => ({ id: `choice-${i}`, name: ['Bot one, main', 'Bot one, older', 'Bot two, new', 'Editorial'][i], botTarget }));
const bot = { id: 'b1', name: 'Bot one' };
const bot2 = { id: 'b2', name: 'Bot two' };
const room = { id: 'g1', name: 'Editorial' };
const roster = { bots: [bot, bot2], rooms: [room], byId: { b1: bot, b2: bot2 }, roomsById: { g1: room } };
const row = (overrides: Partial<RunnerScheduleRow> = {}): RunnerScheduleRow => ({
  id: 's1', title: '朝の報告', text: '今週の変更を整理する', botTarget: a, botTargetLabel: 'Main chat',
  cron: '45 12 * * 1,3,7', timezone: 'Asia/Tokyo', nextRunAt: next, paused: false, runs: 0,
  updatedAt: '2030-02-01T00:00:00.000Z', ...overrides,
});
const task = (overrides: Partial<RunnerScheduleRow> = {}) => toScheduleTask(row(overrides))!;
const catalog = (tasks: Task[]): Catalog => ({ available: true, canPause: true, tasks });

test('original daily/weekly timing text keeps nonzero seconds and suppresses :00', () => {
  const { timingText } = views;
  const daily = (time?: string) => timingText({ kind: 'daily', time });
  assert.equal(daily('07:05:30.000'), 'Every day at 07:05:30');
  assert.equal(daily('18:25:00.000'), 'Every day at 18:25');
  assert.equal(daily('00:00:01.000'), 'Every day at 00:00:01');
  assert.equal(daily('09:30:59.000'), 'Every day at 09:30:59');
  assert.equal(daily('07:05:30'), 'Every day at 07:05:30');
  assert.equal(daily('18:25:00'), 'Every day at 18:25');
  assert.equal(daily('07:05'), 'Every day at 07:05');
  assert.equal(daily(), 'Every day at ');
  assert.equal(timingText({ kind: 'daily', time: '07:05:30.000', timeZone: 'Pacific/Kiritimati' }), 'Every day at 07:05:30 (Pacific/Kiritimati)');
  const at = (weekdays: number[], time: string) => timingText({ kind: 'weekly', time, weekdays });
  assert.equal(at([1, 2, 3, 4, 5], '08:00:15.000'), 'Every weekday at 08:00:15');
  assert.equal(at([1, 2, 3, 4, 5], '08:00:00.000'), 'Every weekday at 08:00');
  assert.equal(at([6, 7], '10:20:30.000'), 'Every weekend at 10:20:30');
  assert.equal(at([6, 7], '10:20:00.000'), 'Every weekend at 10:20');
  assert.equal(at([1, 2, 3, 4, 5, 6, 7], '18:25:45.000'), 'Every day at 18:25:45');
  assert.equal(at([1, 2, 3, 4, 5, 6, 7], '18:25:00.000'), 'Every day at 18:25');
  assert.equal(at([1, 3], '18:25:30.000'), 'Every Mon, Wed at 18:25:30');
  assert.equal(at([1, 3], '18:25:00.000'), 'Every Mon, Wed at 18:25');
  assert.equal(at([1, 2, 3, 4, 5], '08:00:15'), 'Every weekday at 08:00:15');
  assert.equal(timingText({ kind: 'every', everySeconds: 5400 }), 'Every 90 minutes');
  assert.equal(timingText({ kind: 'every', everySeconds: 172800 }), 'Every 2 days');
  assert.equal(timingText({ kind: 'rrule' }), 'Custom schedule');
  const ja = createScheduleViews({ React, dateLocale: () => 'ja-JP', localZone: () => 'UTC', t: copy });
  assert.match(ja.timingText({ kind: 'weekly', time: '12:45', weekdays: [1, 7] }), /月、日/);
});

test('the form submits exact local timing and still displays the saved legacy cron', () => {
  const once = '2030-04-01T02:03:04.567Z';
  assert.deepEqual(runnerTiming({ kind: 'at', at: once }, now), { at: once });
  assert.throws(() => runnerTiming({ kind: 'at', at: '2000-01-01T00:00:00Z' }, now), /time in the future/);
  const daily = runnerTiming({ kind: 'daily', time: '07:05:00', timeZone: 'America/New_York' }, now);
  assert.deepEqual(daily, { botTiming: { kind: 'daily', time: '07:05:00.000', timeZone: 'America/New_York' } });
  const legacy = runnerTiming({ kind: 'cron', expression: '5 7 * * *', timeZone: 'America/New_York' }, now);
  const spec = parseCron(legacy.cron);
  assert.ok(legacy.timezone);
  assert.equal(new Date(nextRun(spec, Date.parse('2030-03-09T00:00:00Z'), legacy.timezone)!).toISOString(), '2030-03-09T12:05:00.000Z');
  assert.equal(new Date(nextRun(spec, Date.parse('2030-03-10T00:00:00Z'), legacy.timezone)!).toISOString(), '2030-03-10T11:05:00.000Z');
  const weekly = runnerTiming({ kind: 'weekly', time: '12:45', timeZone: 'Asia/Tokyo', weekdays: [7, 3, 3, 1, 9] }, now);
  assert.deepEqual(weekly, { botTiming: { kind: 'weekly', time: '12:45:00.000', weekdays: [1, 3, 7], timeZone: 'Asia/Tokyo' } });
  assert.equal(firstBotRunAt(weekly.botTiming, now), '2030-02-03T03:45:00.000Z');
  assert.deepEqual(toScheduleTask(row(weekly))?.weekdays, [1, 3, 7]);
  assert.equal(toScheduleTask(row(weekly))?.timeZone, 'Asia/Tokyo');
  assert.deepEqual(toScheduleTask(row({ cron: '0 9 * * 1-5' }))?.weekdays, [1, 2, 3, 4, 5]);
  assert.deepEqual(toScheduleTask(row({ cron: '0 9 * * 0' }))?.weekdays, [7]);
  for (const time of ['24:00:00', '09:00:61', '9am']) {
    assert.throws(() => runnerTiming({ kind: 'daily', time }, now), /time of day/);
  }
  const missing = runnerTiming({ kind: 'daily', time: '02:30:30', timeZone: 'America/New_York' }, now);
  assert.equal(firstBotRunAt(missing.botTiming, Date.parse('2030-03-10T00:00:00Z')), '2030-03-11T06:30:30.000Z');
  assert.throws(() => runnerTiming({ kind: 'weekly', time: '09:00', weekdays: [] }, now), /at least one day/);
  assert.throws(() => runnerTiming({ kind: 'every', minutes: 0 }, now), /1 minute to 7 days/);
  const interval = runnerTiming({ kind: 'every', minutes: 30 }, now);
  assert.deepEqual(interval, { botTiming: { kind: 'every', everySeconds: 1800 } });
  assert.equal(toScheduleTask(row(interval))?.everySeconds, 1800);
  assert.throws(() => runnerTiming({ kind: 'every', minutes: 10081 }, now), /1 minute to 7 days/);
  assert.throws(() => runnerTiming({ kind: 'daily', time: '07:05', timeZone: 'Asia/NotAZone' }, now), /time zone/);
  for (const cron of ['*/30 * * * *', '0 * * * *', '0 9 15 * 1']) {
    const projected = toScheduleTask(row({ cron }))!;
    assert.equal(projected.kind, 'cron');
    assert.equal(projected.expression, cron);
  }
  assert.equal(toScheduleTask(row({ botTarget: undefined })), undefined);
  assert.equal(views.nextText(task({ nextRunAt: '2030-01-01T01:00:00Z' })).startsWith('Overdue:'), true);
  assert.equal(views.nextText(task({ paused: true, nextRunAt: undefined })), 'Paused');
  assert.equal(views.nextText(task({ at: once, finishedAt: next, paused: true, nextRunAt: undefined })), 'Finished');
  assert.equal(SCHEDULE_CSS, readFileSync(new URL('../../../../third_party/dsbot/baseline/ds-bot/src/client/schedules.js', import.meta.url), 'utf8').split('export const SCHEDULE_CSS = `')[1].split('`')[0]);
});

test('task form keeps all inputs through an in-flight save and rejection, then sends the same weekly draft', async t => {
  const attempts: unknown[] = [];
  const first = deferred<Task>();
  const completed: ReturnType<typeof task>[] = [];
  let cancelled = false;
  const actions = { schedules: async () => catalog([]), scheduleCreate: (input: unknown) => { attempts.push(input); return attempts.length === 1 ? first.promise : Promise.resolve(task({ botTarget: g })); } };
  const mounted = mount(views.TaskForm, { targets, actions, start: 'choice-1', onDone: (value: ReturnType<typeof task>) => { completed.push(value); }, onCancel: () => { cancelled = true; } }, t);
  const tree = mounted.tree;
  assert.equal(field(tree(), 'Send to').props.value, 'choice-1');
  assert.equal(button(tree(), 'Create task').props.disabled, true);
  set(tree(), 'Send to', 'choice-3');
  set(tree(), 'Name', ' 朝の報告 ');
  set(tree(), 'What to do', '今週の変更を整理する\n課題を並べる');
  button(tree(), 'Every week').props.onClick();
  for (const day of ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']) button(tree(), day).props.onClick();
  assert.equal(button(tree(), 'Create task').props.disabled, true);
  submit(tree());
  assert.deepEqual(attempts, []);
  button(tree(), 'Wednesday').props.onClick();
  button(tree(), 'Sunday').props.onClick();
  set(tree(), 'Time', '18:25:30');
  set(tree(), 'Time zone', 'Pacific/Kiritimati');
  const before = tree();
  submit(before); submit(before);
  button(before, 'Cancel').props.onClick();
  assert.equal(cancelled, false);
  assert.equal(button(tree(), 'Creating…').props.disabled, true);
  assert.equal(field(tree(), 'Name').props.disabled, true);
  assert.deepEqual(attempts, [{ target: g, title: ' 朝の報告 ', prompt: '今週の変更を整理する\n課題を並べる', when: { kind: 'weekly', time: '18:25:30', timeZone: 'Pacific/Kiritimati', weekdays: [3, 7] } }]);
  first.reject(new Error('Cannot save yet'));
  await settle();
  assert.deepEqual(alerts(tree()), ['Cannot save yet']);
  assert.equal(field(tree(), 'Send to').props.value, 'choice-3');
  assert.equal(field(tree(), 'Name').props.value, ' 朝の報告 ');
  assert.equal(field(tree(), 'What to do').props.value, '今週の変更を整理する\n課題を並べる');
  assert.equal(button(tree(), 'Wednesday').props['aria-pressed'], true);
  assert.equal(button(tree(), 'Sunday').props['aria-pressed'], true);
  assert.equal(field(tree(), 'Time').props.value, '18:25:30');
  assert.equal(field(tree(), 'Time zone').props.value, 'Pacific/Kiritimati');
  assert.equal(completed.length, 0);
  submit(tree());
  await settle();
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
  assert.equal(completed.length, 1);
  assert.equal(completed[0]?.roomId, 'g1');
});

test('form creates exact once, daily and repeat requests and keeps each timing draft when switching kinds', async t => {
  const inputs: Parameters<NonNullable<ScheduleActions['scheduleCreate']>>[0][] = [];
  const actions: ScheduleActions = { schedules: async () => catalog([]), scheduleCreate: async input => { inputs.push(input); return task(); } };
  const { tree } = mount(views.TaskForm, { targets, actions, onDone() {}, onCancel() {} }, t);
  set(tree(), 'Name', 'Task'); set(tree(), 'What to do', 'Prompt');
  set(tree(), 'Time', '06:32'); set(tree(), 'Time zone', 'Europe/Paris');
  button(tree(), 'Once').props.onClick();
  set(tree(), 'Date and time', '2032-02-02T18:25');
  submit(tree()); await settle();
  button(tree(), 'Repeat').props.onClick();
  set(tree(), 'How many', '3'); set(tree(), 'Unit', 'days');
  submit(tree()); await settle();
  button(tree(), 'Every day').props.onClick();
  assert.equal(field(tree(), 'Time').props.value, '06:32');
  assert.equal(field(tree(), 'Time zone').props.value, 'Europe/Paris');
  submit(tree()); await settle();
  assert.deepEqual(inputs.map(input => input.when), [
    { kind: 'at', at: new Date('2032-02-02T18:25').toISOString() },
    { kind: 'every', minutes: 4320 },
    { kind: 'daily', time: '06:32', timeZone: 'Europe/Paris' },
  ]);
});

test('edit keeps original revision on conflict, preserves custom timing and retains the draft for comparison', async t => {
  const old = task({ cron: '5,20 12 * * 1-5' })!;
  const changed = task({ title: '別の端末で変更', cron: '0 * * * *', updatedAt: next });
  const sent: [Task, TaskPatch][] = [];
  let reads = 0;
  let saved: unknown;
  const actions = {
    schedules: async () => catalog([]),
    scheduleUpdate: async (...args: [Task, TaskPatch]) => {
      sent.push(args);
      if (sent.length === 1) throw new Error('This Bot schedule changed. Reload it before saving.');
      return { ...changed, prompt: args[1].prompt ?? changed.prompt };
    },
  };
  const props: Parameters<typeof views.TaskForm>[0] = { targets, actions, task: old,
    onFailure: () => { reads++; }, onDone: value => { saved = value; }, onCancel() {} };
  const { tree, update } = mount(views.TaskForm, props, t);
  set(tree(), 'What to do', '更新の下書き');
  submit(tree()); await settle();
  assert.deepEqual(sent, [[old, { prompt: '更新の下書き' }]]);
  assert.equal(reads, 1);
  update({ ...props, latestTask: changed });
  assert.equal(field(tree(), 'What to do').props.value, '更新の下書き');
  assert.equal(field(tree(), 'Schedule').props.value, '5,20 12 * * 1-5');
  assert.match(alerts(tree()).join(' '), /schedule changed/);
  assert.equal(button(tree(), 'Save task').props.disabled, true);
  button(tree(), 'Review latest and keep my changes').props.onClick();
  assert.equal(field(tree(), 'Name').props.value, '別の端末で変更');
  assert.equal(field(tree(), 'Schedule').props.value, '0 * * * *');
  assert.equal(field(tree(), 'What to do').props.value, '更新の下書き');
  submit(tree()); await settle();
  assert.deepEqual(sent[1], [changed, { prompt: '更新の下書き' }]);
  assert.deepEqual(saved, { ...changed, prompt: '更新の下書き' });
});

test('a task row expands the prompt, refreshes after Stop fails, then resumes or runs only through the injected action', async t => {
  const initial = task()!;
  const paused = task({ paused: true, updatedAt: next })!;
  const run = deferred<Task>();
  const calls: unknown[] = [];
  let displayed: unknown;
  let reloads = 0;
  const actions = {
    schedules: async () => catalog([]),
    schedulePause: (entry: unknown, active: boolean) => { calls.push([entry, active]); return active ? Promise.resolve(initial) : Promise.reject(new Error('The task just changed. Try again.')); },
    scheduleRun: (entry: unknown) => { calls.push(entry); return run.promise; },
    scheduleDelete: async (entry: unknown) => { calls.push(entry); },
  };
  const props = { task: initial, actions, roster, canPause: true, onView: (entry: unknown) => { displayed = entry; }, onRefresh: () => { reloads++; } };
  const { tree, update } = mount(views.TaskRow, props, t);
  const details = () => nodes(tree(), node => node.type === 'button' && node.props.className === 'bt-set-copy bt-task-copy')[0];
  details().props.onClick();
  assert.equal(details().props['aria-expanded'], true);
  assert.match(text(details()), /今週の変更を整理する/);
  button(tree(), 'Pause task').props.onClick(); await settle();
  assert.deepEqual(alerts(tree()), ['The task just changed. Try again.']);
  assert.equal(reloads, 1);
  update({ ...props, task: paused });
  button(tree(), 'Resume task').props.onClick(); await settle();
  assert.deepEqual(calls.slice(0, 2), [[initial, false], [paused, true]]);
  assert.equal(displayed, initial);
  update(props);
  const runButton = button(tree(), 'Run now');
  runButton.props.onClick(); runButton.props.onClick();
  assert.equal(button(tree(), 'Running…').props.disabled, true);
  assert.equal(calls.length, 3);
  const fired = task({ runs: 1, lastRun: { at: next, outcome: 'sent' } });
  run.resolve(fired);
  await settle();
  assert.equal(displayed, fired);
  button(tree(), 'Delete task').props.onClick();
  assert.equal(calls.length, 3);
  update({ ...props, task: paused });
  button(tree(), 'Delete task').props.onClick();
  assert.equal(calls.length, 3, 'a newly shown revision needs two clicks of its own');
  button(tree(), 'Click again to delete').props.onClick(); await settle();
  assert.equal(calls[3], paused);
  assert.equal(displayed, null);
  update({ ...props, task: task({ at: '2030-01-01T01:00:00.000Z', cron: undefined }) });
  assert.equal(nodes(tree(), node => node.props['aria-label'] === 'Pause task').length, 0);
});

test('page filters by Bot, conversation or Group; old reads do not replace a successful mutation or cross a scope', async t => {
  const mine = task()!;
  const older = task({ id: 's2', botTarget: b })!;
  const other = task({ id: 's3', botTarget: c })!;
  const group = task({ id: 's4', botTarget: g })!;
  const previous = deferred<Catalog>();
  const actions = { schedules: () => previous.promise, async scheduleCreate() { return mine; } };
  const { tree, update } = mount(views.SchedulesPage, { roster, targets, actions, scope: a }, t);
  const loading = tree();
  assert.match(text(componentOf(loading)(loading.props)), /Loading/);
  const fresh = { schedules: async () => catalog([mine, older, other, group]), async scheduleCreate() { return mine; } };
  update({ roster, targets, actions: fresh, scope: a });
  tree(); await settle();
  const visible = () => nodes(tree(), node => node.type === views.TaskRow).map(node => node.props.task.id);
  assert.deepEqual(visible(), ['s1']);
  const taskRow = element(tree(), views.TaskRow);
  const stale = deferred<Catalog>();
  fresh.schedules = () => stale.promise;
  const reload = taskRow.props.onRefresh();
  await taskRow.props.mutate('s1', async () => task({ title: 'Updated' }));
  stale.resolve(catalog([mine])); await reload;
  previous.resolve(catalog([older, group])); await settle();
  assert.deepEqual(visible(), ['s1']);
  assert.equal(element(tree(), views.TaskRow).props.task.title, 'Updated');
  fresh.schedules = async () => catalog([mine, older, other, group]);
  await element(tree(), views.TaskRow).props.onRefresh();
  const groupPage = mount(views.SchedulesPage, { roster, targets, actions: fresh, start: 'room:g1' }, t);
  assert.deepEqual(nodes(groupPage.tree(), node => node.type === views.TaskRow).map(node => node.props.task.id), ['s4']);
  button(groupPage.tree(), 'Show all').props.onClick();
  assert.deepEqual(nodes(groupPage.tree(), node => node.type === views.TaskRow).map(node => node.props.task.id), ['s1', 's2', 's3', 's4']);
});

test('Bot settings shows active and paused rows for that Bot, opens the selected chat, and summarizes only active rows', async t => {
  const opened: unknown[] = [];
  const mine = task({ title: 'Main' });
  const older = task({ id: 's2', title: 'Older', botTarget: b, paused: true });
  const other = task({ id: 's3', title: 'Other Bot', botTarget: c });
  const group = task({ id: 's4', title: 'Group', botTarget: g });
  let reads = 0;
  const actions = {
    schedules: async () => { reads++; return catalog([mine, older, other, group]); },
    openSettings: (...args: unknown[]) => { opened.push(args); },
  };
  const props = { bot, roster, targets, actions, start: 'choice-1' };
  const card = mount(views.BotSchedules, props, t);
  const summary = mount(views.ScheduleSummary, props, t);
  assert.equal(card.tree(), null);
  summary.tree();
  await settle();
  assert.equal(reads, 1);
  assert.deepEqual(nodes(card.tree(), node => node.type === views.TaskRow).map(node => node.props.task.id), ['s1', 's2']);
  button(card.tree(), 'New task').props.onClick();
  assert.match(text(summary.tree()), /Scheduled tasks · 1/);
  const visible = nodes(summary.tree(), node => node.type === 'button');
  assert.equal(visible.length, 1);
  assert.match(text(visible[0]), /Main/);
  visible[0].props.onClick();
  assert.deepEqual(opened, [['schedules', 'choice-1'], ['schedules', 'bot:b1']]);
});

test('native adapter keeps explicit targets, revision and saved timing; retries a pause once on a fresh same-target row', async () => {
  const before = row();
  const fresh = row({ updatedAt: next });
  const requests: unknown[] = [];
  let visible = [before];
  let rejectPause = true;
  let conflict = `Couldn't save the schedule to the backend: This Bot schedule changed. Reload it before saving.`;
  const actions = createRunnerScheduleActions({
    list: async () => ({ schedules: visible }),
    create: async (input: unknown) => { requests.push(input); return { schedule: row({ botTarget: g }) }; },
    update: async (input: Parameters<NonNullable<RunnerSchedulePorts['update']>>[0]) => {
      requests.push(input);
      if (input.paused !== undefined && rejectPause) { rejectPause = false; throw new Error(conflict); }
      return { schedule: { ...fresh, paused: input.paused ?? false } };
    },
    run: async (input: unknown) => { requests.push(input); return { schedule: fresh, turnId: 'turn' }; },
    remove: async (input: unknown) => { requests.push(input); return {}; },
  }, { now: () => now });
  assert.ok(actions.scheduleCreate && actions.scheduleUpdate && actions.schedulePause && actions.scheduleRun && actions.scheduleDelete);
  assert.deepEqual((await actions.schedules()).tasks.map(entry => entry.id), ['s1']);
  assert.equal((await actions.scheduleCreate({ target: g, title: ' Report ', prompt: ' Prompt\n ', when: { kind: 'daily', time: '09:35', timeZone: 'Asia/Tokyo' } })).roomId, 'g1');
  assert.deepEqual(requests[0], { botTarget: g, title: 'Report', text: 'Prompt', botTiming: { kind: 'daily', time: '09:35:00.000', timeZone: 'Asia/Tokyo' } });
  const initial = toScheduleTask(before)!;
  await actions.scheduleUpdate(initial, { title: 'New name' });
  assert.deepEqual(requests[1], { scheduleId: 's1', expectedUpdatedAt: before.updatedAt, title: 'New name' });
  visible = [fresh];
  assert.equal((await actions.schedulePause(initial, false)).status, 'paused');
  assert.deepEqual(requests.slice(2), [
    { scheduleId: 's1', expectedUpdatedAt: before.updatedAt, paused: true },
    { scheduleId: 's1', expectedUpdatedAt: fresh.updatedAt, paused: true },
  ]);
  await actions.scheduleRun(initial);
  await actions.scheduleDelete(initial);
  assert.deepEqual(requests.slice(-2), [{ scheduleId: 's1' }, { scheduleId: 's1', expectedUpdatedAt: before.updatedAt }]);
  conflict = 'This Bot schedule changed. Reload it before saving.';
  rejectPause = true;
  visible = [row({ botTarget: b, updatedAt: next })];
  await assert.rejects(actions.schedulePause(initial, false), /No such task/);
  assert.equal(requests.length, 7);
  rejectPause = true;
  visible = [row({ at: '2030-01-01T01:00:00Z', cron: undefined, finishedAt: next, updatedAt: next })];
  await assert.rejects(actions.schedulePause(initial, false), /No such task/);
  assert.equal(requests.length, 8);
});

test('manual run retries keep the displayed revision and an uncertain operation until acknowledged', async () => {
  const before = row({});
  const updated = row({ updatedAt: '2026-10-01T00:00:01.000Z' });
  const requests: unknown[] = [];
  let next = 0;
  const actions = createRunnerScheduleActions({
    list: async () => ({ schedules: [updated] }),
    run: async input => {
      requests.push(input);
      if (requests.length === 1) throw new Error('Lost response');
      return { schedule: updated };
    },
  }, { makeRunOperationId: () => String(++next) });
  const first = toScheduleTask(before)!;
  const refreshed = toScheduleTask(updated)!;
  await assert.rejects(actions.scheduleRun!(first), /Lost response/);
  await actions.scheduleRun!(refreshed);
  await actions.scheduleRun!(refreshed);
  assert.deepEqual(requests, [
    { scheduleId: before.id, expectedUpdatedAt: before.updatedAt, operationId: '1' },
    { scheduleId: before.id, expectedUpdatedAt: before.updatedAt, operationId: '1' },
    { scheduleId: before.id, expectedUpdatedAt: updated.updatedAt, operationId: '2' },
  ]);
});

test('from the page, save a one-off, run it once, then reload its finished row from the Scheduler file', async t => {
  let conversations: BotConversations;
  const h = makeHarness(undefined, {}, { botContext: rec => conversations.context(rec) });
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const bot = repo.create({ name: '編集者' });
  const chat = conversations.create(bot.id, 'chat-one');
  const otherChat = conversations.create(bot.id, 'chat-two');
  const botTarget = { kind: 'conversation' as const, botId: bot.id, conversationId: chat.id, threadId: chat.threadId };
  const nativeTargets = new BotScheduleTargets({ repo, conversations, runner: h.runner, groups: () => assert.fail('not a Group') });
  const schedulerOptions = { runner: h.runner, home: h.home, clock: h.clock, log: nullLogger, zone: () => 'UTC', botSchedules: { targets: () => nativeTargets, protect: () => {} } };
  let scheduler = new Scheduler(schedulerOptions);
  scheduler.start();
  t.after(() => scheduler.stop());
  const rpc = async <T,>(op: string, params = {}): Promise<T> =>
    (await botScheduleMethods(scheduler, () => true, () => nativeTargets)[`bots.schedules.${op}`](params)) as T;
  const list = () => rpc<{ schedules: Schedule[] }>('list');
  const actions = createRunnerScheduleActions({
    list, create: params => rpc('create', params), update: params => rpc('update', params), remove: params => rpc('delete', params), run: params => rpc('run', params),
  }, { now: () => h.clock.now() });
  const nativeViews = createScheduleViews({ React, t: copy, now: () => h.clock.now() });
  const pageProps = { actions, targets: [{ id: 'chat-one', name: '執筆用', botTarget }], roster: { bots: [bot], rooms: [] }, start: 'chat-one', scope: botTarget };
  const { tree } = mount(nativeViews.SchedulesPage, pageProps, t);
  tree(); await settle();
  const form = element(tree(), nativeViews.TaskForm);
  const { tree: edit } = mount(componentOf(form), form.props, t);
  const local = '2090-02-02T03:45';
  const at = new Date(local).toISOString();
  set(edit(), 'Name', '新刊の進捗'); set(edit(), 'What to do', '締切を確かめる');
  button(edit(), 'Once').props.onClick();
  set(edit(), 'Date and time', local);
  submit(edit()); await settle();
  const first = (await list()).schedules[0];
  assert.deepEqual({ ...first.botTarget }, botTarget);
  assert.deepEqual([first.title, first.text, first.at, first.nextRunAt, first.runs], ['新刊の進捗', '締切を確かめる', at, at, 0]);
  assert.equal(nodes(tree(), node => node.type === nativeViews.TaskForm).length, 0);
  const rendered = element(tree(), nativeViews.TaskRow);
  assert.equal(rendered.props.task.id, first.id);
  const actionRow = mount(componentOf(rendered), rendered.props, t);
  const run = button(actionRow.tree(), 'Run now');
  run.props.onClick(); run.props.onClick();
  await settle();
  assert.equal(element(tree(), nativeViews.TaskRow).props.task.status, 'ended');
  assert.equal(element(tree(), nativeViews.TaskRow).props.task.runs, 1);
  scheduler.stop();
  scheduler = new Scheduler(schedulerOptions);
  scheduler.start();
  await tick();
  const [loaded] = (await list()).schedules;
  assert.equal(loaded.id, first.id);
  assert.deepEqual([loaded.title, loaded.text, loaded.at, loaded.botTarget, loaded.nextRunAt, loaded.runs, loaded.lastRun?.outcome], [first.title, first.text, first.at, botTarget, undefined, 1, 'sent']);
  const messages = h.events(chat.threadId).filter(entry => entry.type === 'user.message' && entry.scheduleId === first.id);
  assert.equal(messages.length, 1);
  assert.equal(h.events(otherChat.threadId).some(entry => entry.type === 'user.message' && entry.scheduleId === first.id), false);
});

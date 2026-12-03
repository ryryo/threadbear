// Adapted for Threadbear from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/src/client/schedules.js. Copyright 2026 Fei2411 and the DS Bot
// contributors. Apache-2.0; see third_party/dsbot/LICENSE and NOTICE.
import { sameScheduleTarget } from './runner-adapter.mjs';
export { SCHEDULE_CSS } from './styles.mjs';

const POLL_MS = 30_000;
const KINDS = [['at', 'Once'], ['daily', 'Every day'], ['weekly', 'Every week'], ['every', 'Repeat']];
const UNITS = [['minutes', 1, 'minutes'], ['hours', 60, 'hours'], ['days', 1440, 'days']];
const DAYS = [1, 2, 3, 4, 5, 6, 7];
const pad = number => String(number).padStart(2, '0');
const scoped = (task, scope) => scope == null || sameScheduleTarget(task.botTarget, scope);
const matchingTargets = (targets, scope) => targets.filter(option => scoped(option, scope));
const optionsFor = (targets, scope, owner) => matchingTargets(targets, scope).filter(({ botTarget }) =>
  !owner || botTarget.botId === owner || botTarget.groupId === owner);

// The time of day as the service keeps it, HH:mm:ss.SSS: whole minutes show as HH:mm, and a
// task set to a second past the minute keeps its seconds, so the row says when it fires.
const clock = (time) => {
  const text = String(time ?? '');
  const [, minutes, seconds] = /^(\d\d:\d\d)(?::(\d\d))?/.exec(text) ?? [];
  if (minutes === undefined) return text.slice(0, 5);
  return seconds === undefined || seconds === '00' ? minutes : `${minutes}:${seconds}`;
};
const lateOnce = (task, now) => (task.kind === 'at' || task.kind === 'after') && Date.parse(task.onceAt ?? task.scheduledAt) <= now;
const localZoneOf = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const formatDateInput = date => {
  const seconds = date.getSeconds();
  const fraction = date.getMilliseconds();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
    + (seconds || fraction ? `:${pad(seconds)}${fraction ? `.${String(fraction).padStart(3, '0')}` : ''}` : '');
};
function inAnHour(now) {
  const date = new Date(now + 3600_000);
  date.setMinutes(0, 0, 0);
  return formatDateInput(date);
}

// Scope the source's shared view to one injected action identity, not the module
// or Browser. Ignore reads begun before a mutation, and results from a closed
// view, even when the parent opens the same target again.
function createCatalog(actions) {
  const listeners = new Set();
  let view = null;
  let failure;
  let epoch = 0;
  let request = 0;
  let timer;
  let pending = new Set();
  let refreshAfterWrite = false;
  const publish = () => { for (const notify of listeners) notify(); };
  async function load() {
    if (!listeners.size) return;
    if (pending.size) { refreshAfterWrite = true; return; }
    const mine = ++request;
    try {
      const next = await actions.schedules();
      if (mine !== request) return;
      view = next;
      failure = undefined;
    } catch (error) {
      if (mine !== request) return;
      failure = error;
    }
    publish();
  }
  async function poll() {
    const started = epoch;
    await load();
    if (started === epoch && listeners.size) timer = setTimeout(() => { void poll(); }, POLL_MS);
  }
  return {
    get view() { return view; },
    get failure() { return failure; },
    subscribe(notify) {
      listeners.add(notify);
      if (listeners.size === 1) void poll();
      return () => {
        listeners.delete(notify);
        if (listeners.size) return;
        ++epoch;
        ++request;
        clearTimeout(timer);
        view = null;
        failure = undefined;
        pending = new Set();
        refreshAfterWrite = false;
      };
    },
    refresh: load,
    async mutate(id, perform) {
      if (!listeners.size || pending.has(id)) throw new Error('This task is busy. Try again in a moment.');
      ++request;
      const started = epoch;
      pending.add(id);
      try {
        const task = await perform();
        if (started !== epoch || !view?.available) return task;
        const tasks = view.tasks.filter(row => row.id !== (task?.id ?? id));
        if (task) {
          const at = view.tasks.findIndex(row => row.id === task.id);
          tasks.splice(at === -1 ? tasks.length : at, 0, task);
        }
        view = { ...view, tasks };
        publish();
        return task;
      } finally {
        if (started === epoch) {
          pending.delete(id);
          if (!pending.size && refreshAfterWrite) {
            refreshAfterWrite = false;
            void load();
          }
        }
      }
    },
  };
}

// The parent supplies the already used panel React instance, DS-Bot's
// Segmented, avatar/icon components, and its translation/tooltip helpers.
// No browser-side Runner authority, transport, or independent task storage.
export function createScheduleViews({
  React, BotAvatar, RoomAvatar, ClockIcon, PauseIcon, PlusIcon, ResumeIcon, TrashIcon,
  Segmented = 'div', t = key => key, dateLocale = () => 'en-US', hostText = text => text,
  tip = title => ({ title }), localZone = localZoneOf, now = Date.now, supportsIntervals = true, wallTimeStep = 1,
}) {
  const { createElement: h, Fragment, useEffect, useRef, useState } = React;
  const sources = new WeakMap();
  let sourceId = 0;
  const scopeKey = (source, target, start) => JSON.stringify([source.id, target?.kind, target?.botId, target?.conversationId, target?.threadId, target?.groupId, start]);
  const help = (key, args) => tip(t(key, args));
  const errorText = failure => hostText(failure?.message ?? String(failure));
  const when = (ms, options) => new Intl.DateTimeFormat(dateLocale(), options).format(ms);
  const weekday = (day, width) => when(Date.UTC(2024, 0, day), { weekday: width, timeZone: 'UTC' });

  function useSchedules(actions) {
    let source = sources.get(actions);
    if (!source) { source = { id: ++sourceId, catalog: createCatalog(actions) }; sources.set(actions, source); }
    const { catalog } = source;
    const [, redraw] = useState(0);
    useEffect(() => {
      const notify = () => redraw(n => n + 1);
      const stop = catalog.subscribe(notify);
      notify();
      return stop;
    }, [catalog]);
    return { id: source.id, view: catalog.view, failure: catalog.failure, refresh: catalog.refresh, mutate: catalog.mutate };
  }
  function useScopedState(key, initial) {
    const [state, setState] = useState({ key, value: initial });
    return [state.key === key ? state.value : initial, value => setState({ key, value })];
  }
  function useAlive() {
    const alive = useRef(true);
    useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
    return alive;
  }
  function dayAndTime(ms, exact = false) {
    const sameYear = new Date(ms).getFullYear() === new Date(now()).getFullYear();
    return when(ms, { ...(sameYear ? {} : { year: 'numeric' }), month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
      ...(exact && ms % 60_000 !== 0 && { second: '2-digit' }),
      ...(exact && ms % 1000 !== 0 && { fractionalSecondDigits: 3 }) });
  }
  function weekdayNames(days) {
    const names = days.map(day => weekday(day, 'short'));
    return names.join(dateLocale().startsWith('zh') || dateLocale().startsWith('ja') ? '、' : ', ');
  }
  function everyText(seconds) {
    if (seconds % 86400 === 0) return seconds === 86400 ? t('Every day') : t('Every {count} days', { count: seconds / 86400 });
    if (seconds % 3600 === 0) return seconds === 3600 ? t('Every hour') : t('Every {count} hours', { count: seconds / 3600 });
    return t('Every {count} minutes', { count: Math.round(seconds / 60) });
  }

  // How often a task runs, in the user's words.
  function timingText(task) {
    const zone = task.timeZone && task.timeZone !== localZone() ? ` (${task.timeZone})` : '';
    switch (task.kind) {
      case 'after':
      case 'at': {
        const at = Date.parse(task.onceAt ?? task.scheduledAt);
        return Number.isFinite(at) ? t('Once, {time}', { time: dayAndTime(at) }) : t('Once');
      }
      case 'every': return everyText(task.everySeconds);
      case 'daily': return `${t('Every day at {time}', { time: clock(task.time) })}${zone}`;
      case 'weekly': {
        const days = (task.weekdays ?? []).join();
        const text = days === '1,2,3,4,5' ? t('Every weekday at {time}', { time: clock(task.time) })
          : days === '6,7' ? t('Every weekend at {time}', { time: clock(task.time) })
            : days === '1,2,3,4,5,6,7' ? t('Every day at {time}', { time: clock(task.time) })
              : t('Every {days} at {time}', { days: weekdayNames(task.weekdays ?? []), time: clock(task.time) });
        return `${text}${zone}`;
      }
      case 'cron': return `${t('On the schedule {expression}', { expression: task.expression })}${zone}`;
      case 'rrule': return t('Custom schedule');
      default: return '';
    }
  }
  const overdue = task => task.state === 'overdue' || (task.state === undefined && task.status === 'active' && Date.parse(task.scheduledAt) <= now());
  function nextText(task) {
    const at = Date.parse(task.scheduledAt);
    if (overdue(task) && Number.isFinite(at)) return t('Overdue: {time}', { time: dayAndTime(at, task.exactTiming) });
    if (task.status === 'paused') return t('Paused');
    if (task.status !== 'active') return t('Finished');
    return Number.isFinite(at) ? t('Next: {time}', { time: dayAndTime(at, task.exactTiming) }) : t('Scheduled');
  }

  function TaskRow({ task, actions, onView, onRefresh, showBot, roster, canPause, mutate, onEdit, targetLabel }) {
    const [confirmedRevision, setConfirmedRevision] = useState();
    const confirming = confirmedRevision !== undefined && confirmedRevision === task.updatedAt;
    const [expanded, setExpanded] = useState(false);
    const [busy, setBusy] = useState('');
    const [failed, setFailed] = useState('');
    const pending = useRef(false);
    const alive = useAlive();
    useEffect(() => {
      if (!confirming) return undefined;
      const timer = setTimeout(() => setConfirmedRevision(undefined), 3000);
      return () => clearTimeout(timer);
    }, [confirming, confirmedRevision]);
    async function act(label, perform) {
      if (pending.current) return;
      pending.current = true;
      setBusy(label);
      setFailed('');
      setConfirmedRevision(undefined);
      try {
        const next = await (mutate ? mutate(task.id, perform) : perform());
        if (alive.current) onView?.(next);
      } catch (failure) {
        if (alive.current) {
          setFailed(errorText(failure));
          // The task may have ended or changed meanwhile: show it as it is now.
          void onRefresh?.();
        }
      } finally {
        pending.current = false;
        if (alive.current) setBusy('');
      }
    }
    const remove = () => {
      if (pending.current) return;
      if (!confirming) { setConfirmedRevision(task.updatedAt); return; }
      void act('Deleting…', async () => { await actions.scheduleDelete(task); return null; });
    };
    const pausable = canPause && actions.schedulePause && (task.status === 'active' || task.status === 'paused') && !lateOnce(task, now());
    const pauseLabel = task.status === 'active' ? 'Pause task' : 'Resume task';
    const pauseBusy = task.status === 'active' ? 'Pausing…' : 'Resuming…';
    const room = task.roomId ? roster.roomsById?.[task.roomId] : undefined;
    const iconButton = (label, icon, onClick, props = {}) => h('button', {
      type: 'button', className: 'bt-mini bt-task-remove', disabled: Boolean(busy),
      'aria-label': t(label), ...help(label), onClick, ...props,
    }, icon);
    const destination = room ? t('in {name}', { name: room.name }) : task.targetLabel ?? targetLabel;
    const note = task.runRequestedAt ? t('Run requested') : task.lastRun?.note;
    // Failures belong on their own line, outside the expand button and not
    // dimmed with the task when it is paused.
    return h(Fragment, null, h('div', { className: 'bt-set-row bt-task', 'data-done': task.status === 'active' ? undefined : '', 'data-busy': busy ? true : undefined, 'aria-busy': Boolean(busy) },
      showBot && BotAvatar ? h(BotAvatar, { bot: roster.byId?.[task.botId], size: 28, badge: false, live: false }) : null,
      h('button', { type: 'button', className: 'bt-set-copy bt-task-copy', 'aria-expanded': expanded, ...help('Task details'), onClick: () => setExpanded(open => !open) },
        h('span', { className: 'bt-task-title' }, task.title),
        h('span', { className: 'bt-set-hint' }, [timingText(task), destination].filter(Boolean).join(' · ')),
        task.prompt && task.prompt !== task.title ? h('span', { className: 'bt-task-prompt', 'data-open': expanded || undefined }, task.prompt) : null),
      h('span', { className: 'bt-task-next', 'data-state': overdue(task) ? 'overdue' : undefined }, nextText(task)),
      onEdit && actions.scheduleUpdate ? iconButton('Edit task', t('Edit'), () => { if (!pending.current) onEdit(task); }) : null,
      actions.scheduleRun && (!task.exactTiming || task.status === 'active') ? iconButton(busy === 'Running…' ? busy : 'Run now', t(busy === 'Running…' ? busy : 'Run now'), () => {
        void act('Running…', () => actions.scheduleRun(task));
      }) : null,
      pausable ? iconButton(busy === pauseBusy ? busy : pauseLabel, (task.status === 'active' ? PauseIcon : ResumeIcon)
        ? h(task.status === 'active' ? PauseIcon : ResumeIcon) : t(pauseLabel), () => {
        void act(pauseBusy, () => actions.schedulePause(task, task.status !== 'active'));
      }, { className: 'bt-mini bt-task-remove bt-task-pause' }) : null,
      actions.scheduleDelete ? iconButton(busy === 'Deleting…' ? busy : confirming ? 'Click again to delete' : 'Delete task',
        confirming ? t('Delete') : TrashIcon ? h(TrashIcon) : t('Delete'), remove, { 'data-confirm': confirming || undefined }) : null),
    busy || note ? h('div', { className: 'bt-set-row bt-task-failed', role: 'status' }, h('span', { className: 'bt-set-hint' }, busy ? t(busy) : hostText(note))) : null,
    failed ? h('div', { className: 'bt-set-row bt-task-failed', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, failed)) : null);
  }

  function initialDraft(task, start, targets) {
    const unit = task?.everySeconds % 86400 === 0 ? 'days' : task?.everySeconds % 3600 === 0 ? 'hours' : 'minutes';
    const at = new Date(task?.onceAt ?? task?.scheduledAt ?? NaN);
    return {
      target: task ? targets.find(option => sameScheduleTarget(option.botTarget, task.botTarget))?.id ?? '' : start ?? targets[0]?.id ?? '',
      title: task?.title ?? '', prompt: task?.prompt ?? '', kind: task?.kind === 'after' ? 'at' : task?.kind ?? 'daily',
      at: task && (task.kind === 'at' || task.kind === 'after') && Number.isFinite(at.getTime()) ? formatDateInput(at) : inAnHour(now()),
      time: task?.time?.replace(/\.000$/, '') ?? '09:00', weekdays: task?.weekdays ?? [1, 2, 3, 4, 5],
      count: task?.everySeconds === undefined ? 1 : task.everySeconds / 60 / UNITS.find(([id]) => id === unit)[1],
      unit: task?.everySeconds === undefined ? 'hours' : unit,
      timeZone: task ? task.timeZone ?? '' : localZone(), expression: task?.expression ?? '',
    };
  }
  function timingOf(draft, base) {
    const { kind, at, time, weekdays, count, unit, timeZone, expression } = draft;
    if (kind === 'at') {
      const parsed = new Date(at);
      if (!Number.isFinite(parsed.getTime())) throw new Error('Pick a date and time');
      return { kind, at: parsed.toISOString() };
    }
    if (kind === 'every') {
      const minutes = Math.round(Number(count) * UNITS.find(([id]) => id === unit)[1]);
      if (!Number.isFinite(minutes) || minutes < 1) throw new Error('Repeat every 1 minute to 7 days');
      return { kind, minutes };
    }
    if (kind === 'weekly' && weekdays.length === 0) throw new Error('Pick at least one day');
    const zone = base && !base.timeZone && timeZone === '' ? undefined : timeZone;
    if (kind === 'cron') return { kind, expression, ...(zone !== undefined && { timeZone: zone }) };
    return { kind, time, timeZone: zone ?? localZone(), ...(kind === 'weekly' && { weekdays }) };
  }
  const timingKeys = { at: ['at'], daily: ['time', 'timeZone'], weekly: ['time', 'timeZone', 'weekdays'], every: ['count', 'unit'], cron: ['expression', 'timeZone'], rrule: [] };
  const sameTiming = (a, b) => a.kind === b.kind && timingKeys[a.kind]?.every(key => key === 'weekdays' ? a[key].join() === b[key].join() : String(a[key]) === String(b[key]));

  function TaskForm({ targets, actions, start, task, latestTask, onDone, onCancel, onFailure, mutate }) {
    const [base, setBase] = useState(task);
    const [original, setOriginal] = useState(() => initialDraft(task, start, targets));
    const [draft, setDraft] = useState(original);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const pending = useRef(false);
    const alive = useAlive();
    const { target, title, prompt, kind, at, time, timeZone, weekdays, count, unit, expression } = draft;
    const option = targets.find(row => row.id === target);
    const update = (key, value) => { if (!pending.current) setDraft(draft => ({ ...draft, [key]: value })); };
    const onChange = key => event => update(key, event.target.value);
    const toggleDay = day => {
      if (!pending.current) setDraft(draft => ({ ...draft, weekdays: draft.weekdays.includes(day) ? draft.weekdays.filter(item => item !== day) : [...draft.weekdays, day].sort() }));
    };
    const stale = Boolean(base && latestTask !== undefined && (!latestTask || base.updatedAt !== latestTask.updatedAt));
    const validAt = kind !== 'at' || (at !== '' && Number.isFinite(Date.parse(at)));
    const validDays = kind !== 'weekly' || weekdays.length > 0;
    const validEvery = kind !== 'every' || (Number.isFinite(Number(count)) && Number(count) >= 1);
    const valid = Boolean((base || option) && title.trim() && prompt.trim() && validAt && validDays && validEvery && (kind !== 'cron' || expression.trim()));
    const reload = () => {
      if (pending.current || !latestTask) return;
      const next = initialDraft(latestTask, start, targets);
      const timingChanged = !sameTiming(draft, original);
      // Keep deliberate edits, not older copies of fields changed by someone
      // else. The user can review before pressing Save again.
      const timingPatch = timingChanged ? Object.fromEntries(['kind', ...timingKeys[kind]].map(key => [key, draft[key]])) : {};
      setDraft({ ...next, ...timingPatch, title: title === original.title ? next.title : title, prompt: prompt === original.prompt ? next.prompt : prompt });
      setOriginal(next);
      setBase(latestTask);
      setError('');
    };
    async function submit(event) {
      event.preventDefault();
      if (pending.current || !valid || stale) return;
      pending.current = true;
      setBusy(true);
      setError('');
      try {
        const perform = () => base ? actions.scheduleUpdate(base, {
          ...(title !== original.title && { title }), ...(prompt !== original.prompt && { prompt }),
          ...(!sameTiming(draft, original) && { when: timingOf(draft, base) }),
        }) : actions.scheduleCreate({ target: option.botTarget, title, prompt, when: timingOf(draft) });
        const result = await (mutate ? mutate(base?.id ?? null, perform) : perform());
        if (alive.current) onDone(result);
      } catch (failure) {
        if (alive.current) { setError(errorText(failure)); void onFailure?.(); }
      } finally {
        pending.current = false;
        if (alive.current) setBusy(false);
      }
    }
    const field = label => ({ 'aria-label': t(label), ...help(label), disabled: busy });
    const nameField = (name, body, stacked = false) => h('label', { className: `bt-set-row bt-bs-row${stacked ? ' bt-bs-stack' : ''}` },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t(name))), body);
    const targetGroup = (label, group) => group.length ? h('optgroup', { label: t(label) }, group.map(option => h('option', { key: option.id, value: option.id }, option.name))) : null;
    const editing = base?.kind === 'cron' || base?.kind === 'rrule';
    const supportedKinds = supportsIntervals || base?.kind === 'every' ? KINDS : KINDS.filter(([id]) => id !== 'every');
    const kinds = editing || kind === 'cron' || kind === 'rrule' ? [...supportedKinds, [kind === 'rrule' || base?.kind === 'rrule' ? 'rrule' : 'cron', 'Custom schedule']] : supportedKinds;
    const warning = stale ? latestTask ? t('This task changed while you were editing.') : t('This task no longer exists.') : '';
    const submitLabel = base ? busy ? 'Saving…' : 'Save task' : busy ? 'Creating…' : 'Create task';
    return h('form', { className: 'bt-set-card bt-task-form', onSubmit: submit, 'aria-busy': busy },
      nameField('Send to', h('select', { className: 'bt-select bt-task-bot', ...field('Send to'), value: target, disabled: busy || Boolean(base), onChange: onChange('target') },
        !option ? h('option', { value: '' }, base?.targetLabel ?? t('Pick a chat')) : null,
        targetGroup('Bots', targets.filter(option => option.botTarget.kind !== 'group')),
        targetGroup('Group chats', targets.filter(option => option.botTarget.kind === 'group')))),
      nameField('Name', h('input', { className: 'bt-bs-input', ...field('Name'), value: title, maxLength: 120, placeholder: t('Morning briefing'), autoFocus: true, onChange: onChange('title') })),
      nameField('What to do', h('textarea', { className: 'bt-bs-input bt-bs-area', ...field('What to do'), value: prompt, rows: 3, placeholder: t('Sum up what changed since yesterday and what needs me today.'), onChange: onChange('prompt') }), true),
      h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('When'))),
        h(Segmented, { label: t('When'), value: kind }, kinds.map(([id, label]) => h('button', {
          key: id, type: 'button', ...field(label), 'aria-pressed': kind === id, onClick: () => update('kind', id),
        }, t(label)))),
        h('div', { key: kind, className: 'bt-task-when bt-veil' },
          kind === 'at' ? h('input', { className: 'bt-input', type: 'datetime-local', step: 'any', ...field('Date and time'), value: at, onChange: onChange('at') }) : null,
          kind === 'weekly' ? h('div', { className: 'bt-task-days', role: 'group', 'aria-label': t('Days') }, DAYS.map(day => h('button', {
            key: day, type: 'button', className: 'bt-task-day', disabled: busy, 'aria-pressed': weekdays.includes(day), 'aria-label': weekday(day, 'long'), ...tip(weekday(day, 'long')), onClick: () => toggleDay(day),
          }, weekday(day, 'narrow')))) : null,
          kind === 'daily' || kind === 'weekly' ? h('input', { className: 'bt-input bt-task-time', type: 'time', step: wallTimeStep, ...field('Time'), value: time, onChange: onChange('time') }) : null,
          kind === 'cron' ? h('input', { className: 'bt-input bt-task-time', ...field('Schedule'), value: expression, onChange: onChange('expression') }) : null,
          ['daily', 'weekly', 'cron'].includes(kind) ? h('input', { className: 'bt-input', ...field('Time zone'), placeholder: t('Runner time zone'), value: timeZone, onChange: onChange('timeZone') }) : null,
          kind === 'every' ? h(Fragment, null,
            h('span', { className: 'bt-task-every' }, t('Every')),
            h('input', { className: 'bt-input bt-task-count', type: 'number', min: 1, ...field('How many'), value: count, onChange: onChange('count') }),
            h('select', { className: 'bt-select bt-task-unit', ...field('Unit'), value: unit, onChange: onChange('unit') },
              UNITS.map(([id, , label]) => h('option', { key: id, value: id }, t(label))))) : null)),
      error || warning ? h('div', { className: 'bt-set-row', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, error || warning)) : null,
      h('div', { className: 'bt-set-row bt-task-foot' },
        stale && latestTask ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, ...help('Review latest and keep my changes'), onClick: reload }, t('Review latest and keep my changes')) : null,
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, ...help('Cancel'), onClick: () => { if (!pending.current) onCancel(); } }, t('Cancel')),
        h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: busy || !valid || stale, ...help(submitLabel) }, t(submitLabel))));
  }

  function Unavailable({ actions }) {
    return h('div', { className: 'bt-set-card bt-task-off' },
      ClockIcon ? h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)) : null,
      h('span', { className: 'bt-task-off-title' }, t('Scheduling is unavailable on this Runner.')),
      actions.openAvailability ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', ...help('Open settings'), onClick: actions.openAvailability }, t('Open settings')) : null);
  }
  function Loading({ source }) {
    return source.failure ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, errorText(source.failure)),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', ...help('Try again'), onClick: source.refresh }, t('Try again')))
      : h('div', { className: 'bt-set-hint', role: 'status' }, t('Loading…'));
  }
  const rowProps = (task, actions, roster, source, key, targets, onEdit) => ({
    key: `${key}:${task.id}`, task, actions, roster, canPause: source.view.canPause === true, onRefresh: source.refresh, mutate: source.mutate, onEdit,
    targetLabel: targets.find(option => sameScheduleTarget(option.botTarget, task.botTarget))?.name,
  });
  const newTask = onClick => h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'new-task', ...help('New task'), onClick }, PlusIcon ? h(PlusIcon) : null, t('New task'));

  function SchedulesPage({ roster, actions, targets = [], start, scope, initialEdit = null }) {
    const source = useSchedules(actions);
    const ownerOfStart = start?.startsWith('bot:') ? start.slice(4) : start?.startsWith('room:') ? start.slice(5) : null;
    const key = scopeKey(source, scope, start);
    const [owner, setOwner] = useScopedState(key, ownerOfStart);
    const [adding, setAdding] = useScopedState(key, Boolean(start) && ownerOfStart === null);
    const [editing, setEditing] = useScopedState(key, initialEdit);
    const allowed = matchingTargets(targets, scope);
    const isRoom = start?.startsWith('room:');
    const ownerChoice = owner === null ? undefined : allowed.find(({ botTarget }) => isRoom ? botTarget.groupId === owner : botTarget.botId === owner)?.id;
    if (source.view === null) return h(Loading, { source });
    if (!source.view.available) return h(Unavailable, { actions });
    const shown = source.view.tasks.filter(task => scoped(task, scope));
    const byChat = [
      ...roster.bots.map(bot => [bot.id, BotAvatar ? h(BotAvatar, { bot, size: 18, badge: false, live: false }) : null, bot.name, shown.filter(task => task.botId === bot.id), false]),
      ...roster.rooms.map(room => [room.id, RoomAvatar ? h(RoomAvatar, { room, roster, size: 18 }) : null, room.name, shown.filter(task => task.botId === undefined && task.roomId === room.id), true]),
    ].filter(([id, , , tasks, room]) => tasks.length > 0 && (owner === null || (id === owner && room === isRoom)));
    const close = () => { setAdding(false); setEditing(null); };
    const formOpen = (adding && actions.scheduleCreate) || (editing && actions.scheduleUpdate);
    const addBar = formOpen ? null : h('div', { className: 'bt-actions' },
      actions.scheduleCreate && allowed.length && (owner === null || ownerChoice) ? newTask(() => setAdding(true)) : null,
      owner !== null && !scope ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', ...help('Show all'), onClick: () => setOwner(null) }, t('Show all')) : null);
    return [
      formOpen ? h(TaskForm, {
        key: `${key}:${editing?.id ?? 'form'}`, targets: allowed, actions, task: editing ?? undefined,
        latestTask: editing ? shown.find(task => task.id === editing.id && sameScheduleTarget(task.botTarget, editing.botTarget)) ?? null : undefined,
        start: owner !== null ? ownerChoice : ownerOfStart ? undefined : start,
        mutate: source.mutate, onFailure: source.refresh, onDone: close, onCancel: close,
      }) : null,
      byChat.length === 0
        ? (!formOpen ? h('section', { key: 'none', className: 'bt-set-section' },
          h('div', { className: 'bt-la-sec-head' }, h('h3', null, t('Scheduled tasks')), addBar),
          h('div', { className: 'bt-set-card' }, h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No scheduled tasks yet.'))))) : null)
        : byChat.map(([id, avatar, name, tasks], index) => h('section', { key: id, className: 'bt-set-section' },
          index === 0
            ? h('div', { className: 'bt-la-sec-head' }, h('h3', { className: 'bt-task-head' }, avatar, name), addBar)
            : h('h3', { className: 'bt-task-head' }, avatar, name),
          h('div', { className: 'bt-set-card' }, tasks.map(task => h(TaskRow, rowProps(task, actions, roster, source, key, allowed, formOpen ? undefined : setEditing)))))),
    ];
  }

  // Bot settings card. A supplied scope can narrow the Bot's card to a conversation.
  function BotSchedules({ bot, roster, actions, targets = [], start, scope }) {
    const source = useSchedules(actions);
    const key = scopeKey(source, scope, start ?? bot.id);
    const [editing, setEditing] = useScopedState(key, null);
    if (source.view === null) return source.failure ? h(Loading, { source }) : null;
    const tasks = source.view.available ? source.view.tasks.filter(task => task.botId === bot.id && scoped(task, scope)) : [];
    const allowed = optionsFor(targets, scope, bot.id);
    const to = allowed.find(option => option.id === start)?.id ?? allowed[0]?.id;
    const open = () => actions.openSettings('schedules', to ?? `bot:${bot.id}`);
    return h('section', { className: 'bt-set-section' },
      h('h3', null, t('Scheduled tasks')),
      !source.view.available ? h(Unavailable, { actions }) : h(Fragment, null,
        editing && actions.scheduleUpdate ? h(TaskForm, {
          key: `${key}:${editing.id}`, actions, targets: allowed, task: editing,
          latestTask: tasks.find(task => task.id === editing.id && sameScheduleTarget(task.botTarget, editing.botTarget)) ?? null,
          onDone: () => setEditing(null), onCancel: () => setEditing(null), onFailure: source.refresh, mutate: source.mutate,
        }) : null,
        h('div', { className: 'bt-set-card' },
          tasks.map(task => h(TaskRow, rowProps(task, actions, roster, source, key, allowed, editing ? undefined : setEditing))),
          actions.openSettings && to ? h('button', { key: 'new', type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', ...help('New task'), onClick: open }, PlusIcon ? h(PlusIcon) : null, t('New task')) : null)));
  }

  function ScheduleSummary({ bot, actions, targets = [], start, scope }) {
    const source = useSchedules(actions);
    const tasks = source.view?.available ? source.view.tasks.filter(task => task.botId === bot.id && scoped(task, scope) && task.status === 'active') : [];
    const open = id => () => actions.openSettings('schedules', id);
    const allowed = optionsFor(targets, scope, bot.id);
    const to = allowed.find(option => option.id === start)?.id ?? allowed[0]?.id ?? `bot:${bot.id}`;
    const empty = source.view?.available === false ? 'Scheduling is unavailable on this Runner.' : 'No scheduled tasks yet. Add one';
    return h('div', null,
      h('div', { className: 'bt-section-title' }, tasks.length === 0 ? t('Scheduled tasks') : t('Scheduled tasks · {count}', { count: tasks.length })),
      !actions.openSettings ? null : tasks.length === 0
        ? h('button', { type: 'button', className: 'bt-more', ...help(empty), onClick: open(to) }, t(empty))
        : h('div', { className: 'bt-task-list' }, tasks.slice(0, 3).map(task => h('button', { key: task.id, type: 'button', className: 'bt-task-line', ...tip(task.title), onClick: open(`bot:${bot.id}`) },
          ClockIcon ? h(ClockIcon) : null, h('span', { className: 'bt-task-line-title' }, task.title), h('span', { className: 'bt-task-line-when' }, timingText(task))))));
  }
  return { BotSchedules, SchedulesPage, ScheduleSummary, TaskRow, TaskForm, timingText, nextText };
}

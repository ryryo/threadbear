import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { ClockIcon, PauseIcon, PlusIcon, ResumeIcon, TrashIcon } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/icons.js';
import { dateLocale, DICTIONARY, hostText, installLocale, t } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js';
import { Segmented } from '../motion.mjs';
import { createRunnerScheduleActions, sameScheduleTarget } from './runner-adapter.mjs';
import { createScheduleViews } from './schedules.mjs';

const { createElement: h, useEffect, useState } = React;
const language = new URLSearchParams(location.search).get('lang') === 'ja' ? 'ja' : 'en';
const dark = new URLSearchParams(location.search).get('theme') === 'dark';
document.documentElement.lang = language;
document.body.toggleAttribute('data-ds-dark-theme', dark);
const localJapanese = {
  'Reopen Scheduled Tasks in Threadbear.': 'Threadbear から「予約タスク」を開き直してください。',
  'Could not reach Scheduled Tasks. Check the list before trying again.': '予約タスクに接続できませんでした。もう一度操作する前に一覧を確認してください。',
  'Loading scheduled tasks…': '予約タスクを読み込み中…',
  'This Bot schedule changed. Reload it before saving.': '予約が変更されました。最新の内容を確認してから保存してください。',
  'This task changed while you were editing.': '編集中にこのタスクが変更されました。',
  'This task no longer exists.': 'このタスクは削除されました。',
  'Review latest and keep my changes': '入力を残して最新の内容を確認',
  'Create task': 'タスクを作成', 'Save task': 'タスクを保存', 'Run now': '今すぐ実行', 'Time zone': 'タイムゾーン',
};
installLocale({ getLocale: () => ({ active: language }), register: () => {},
  bind: () => (key, params = {}) => ((language === 'ja' && localJapanese[key]) || DICTIONARY[language]?.[key] || key)
    .replace(/\{(\w+)\}/g, (part, name) => Object.hasOwn(params, name) ? String(params[name]) : part) });
const tip = title => ({ title });
const { SchedulesPage } = createScheduleViews({ React, Segmented, ClockIcon, PlusIcon, PauseIcon, ResumeIcon, TrashIcon, t, dateLocale, hostText, tip });
const lease = location.hash.slice(1);
// Do not leave the capability in the address bar or navigation history.
history.replaceState(null, '', `${location.pathname}${location.search}`);
const paths = Object.freeze({ list: '/api/schedule-panel/list', create: '/api/schedule-panel/create', update: '/api/schedule-panel/update', remove: '/api/schedule-panel/delete', run: '/api/schedule-panel/run' });
const denied = 'Reopen Scheduled Tasks in Threadbear.';
const unreachable = 'Could not reach Scheduled Tasks. Check the list before trying again.';
class Closed extends Error {}
class RejectedRun extends Error {}
async function request(path, data = {}) {
  if (!/^[a-f0-9]{64}$/.test(lease)) throw new Closed(denied);
  let response, result;
  try {
    // An explicit same-origin policy keeps Chromium's POST Origin header.
    response = await fetch(path, { method: 'POST', mode: 'same-origin', credentials: 'omit', redirect: 'error', referrerPolicy: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Threadbear-Schedule': lease }, body: JSON.stringify(data) });
    result = await response.json();
  } catch {
    throw new Error(unreachable);
  }
  if (response.status === 403) throw new Closed(denied);
  if (path === paths.run && (response.status === 400 || response.status === 404)) {
    throw new RejectedRun(result.error || unreachable);
  }
  if (!response.ok) throw new Error(result.error || unreachable);
  return result;
}

function Panel() {
  const [selection, setSelection] = useState();
  const [error, setError] = useState('');
  const [attempt, retry] = useState(0);
  const [closed, setClosed] = useState(false);
  useEffect(() => {
    let visible = true;
    request(paths.list).then(value => { if (visible) setSelection(value); }, failure => {
      if (!visible) return;
      if (failure instanceof Closed) setClosed(true);
      else setError(failure.message);
    });
    return () => { visible = false; };
  }, [attempt]);
  if (closed) return h('p', { role: 'alert' }, t(denied));
  if (error) return h('section', { className: 'bt-set-card bt-task-off' },
    h('p', { role: 'alert' }, hostText(error)),
    h('button', { type: 'button', className: 'bt-soft', ...tip(t('Try again')), onClick: () => { setError(''); retry(attempt + 1); } }, t('Try again')));
  return selection ? h(Selected, { selection, close: () => setClosed(true) })
    : h('p', { role: 'status' }, t('Loading scheduled tasks…'));
}

function Selected({ selection, close }) {
  const { target: scope, name } = selection;
  const [actions] = useState(() => {
    const perform = async (path, input) => {
      try { return await request(path, input); }
      catch (error) { if (error instanceof Closed) close(); throw error; }
    };
    return createRunnerScheduleActions({
      list: () => perform(paths.list),
      create: ({ botTarget, ...input }) => {
        if (!sameScheduleTarget(botTarget, scope)) throw new Error(denied);
        return perform(paths.create, input);
      },
      update: input => perform(paths.update, input),
      remove: input => perform(paths.remove, input),
      run: input => perform(paths.run, input),
    }, {
      makeRunOperationId: () => crypto.randomUUID(),
      isRunRejected: error => error instanceof RejectedRun,
    });
  });
  const selected = { id: scope.kind === 'group' ? scope.groupId : scope.botId, name };
  const roster = scope.kind === 'group' ? { bots: [], rooms: [selected] } : { bots: [selected], rooms: [] };
  return h(React.Fragment, null, h('h2', { className: 'schedule-target' }, name), h(SchedulesPage, {
    actions, roster, scope, targets: [{ id: 'selected', name, botTarget: scope }],
  }));
}

// The desktop uses this marker to distinguish a loaded bundle from an HTML
// or renderer failure. Set it before allowing the first HTTP request.
document.title = 'Threadbear Scheduled Tasks';
createRoot(document.getElementById('root')).render(h(Panel));

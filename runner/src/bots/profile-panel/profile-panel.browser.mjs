import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { ProfilePanel } from './profile-panel.mjs';
import { MemoryDialog } from './memory-dialog.mjs';
import { language, t } from './avatar-i18n.mjs';
import { DICTIONARY, installLocale } from '../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js';
import japanese from './profile-ja.json' with { type: 'json' };
import { TaskIslandLocale, TaskIslandPanel, TaskIslandPod, TaskReaderView, tasksForChat } from './task-island-port/bot-tasks.mjs';
import { GroupSettingsHost } from './group-settings-port/group-settings-host.mjs';

const code = window.location.hash.slice(1);
const { pathname, search } = window.location;
window.history.replaceState(null, '', pathname + search);
const preferences = new URLSearchParams(search);
document.documentElement.lang = language;
document.body.toggleAttribute('data-ds-dark-theme', preferences.get('theme') === 'dark');
const root = createRoot(document.getElementById('root'));
const activeLanguage = () => document.documentElement.lang === 'ja' ? 'ja' : 'en';
function subscribeLanguage(notify) {
  const observer = new MutationObserver(notify);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
  return () => observer.disconnect();
}
installLocale({
  getLocale: () => ({ active: activeLanguage() }),
  register: () => {},
  bind: () => (text, slots) => translate(activeLanguage(), text, slots),
});
const executionJa = {
  'Could not read Bot settings.': 'Botの設定を読み込めませんでした。',
  'Could not save Bot settings.': 'Botの設定を保存できませんでした。',
  'Bot settings changed before this draft could be saved.': '下書きの保存前に、Botの設定が変更されました。',
  'Could not confirm the Bot settings save.': 'Botの設定が保存されたか確認できませんでした。',
  'Your draft: {selection}': '下書き: {selection}',
  'Current settings: {selection}': '現在の設定: {selection}',
  'Save draft': '下書きを保存',
  'Discard draft': '下書きを破棄',
  'Model unavailable': '利用できないモデル',
  'Last used model.': '前回使ったモデルです。',
  'View other routes': 'ほかの実行先を見る',
  'Close': '閉じる',
  'Choose a model in a Bot conversation first.': '先に Bot の会話でモデルを選んでください。',
  'This Bot cannot switch to another CLI or login. Choose the route when creating a Bot.': 'この Bot は別の CLI やログインに切り替えられません。Bot を作成するときに実行先を選んでください。',
  'Saved for new chats. Only eligible existing chats pick up this change.': '新しい会話に使う設定です。既存の会話では、この設定を引き継ぐ会話だけに適用されます。',
  'Check the previous Bot settings save before editing the profile.': 'プロフィールを編集する前に、Botの設定が保存されたか確認してください。',
  'Could not reload the Bot profile.': 'Botのプロフィールを再読み込みできませんでした。',
  'No model selected': 'モデル未選択',
  'Not set': '未設定',
  'Some replies could not be verified. You can retry from the same point with the available history.': '確認できない返信があります。現在読める履歴で、同じ位置からレビューをやり直せます。',
  'Retry the Group review': 'Groupレビューをやり直す',
  'Reviewing the Group…': 'Groupをレビュー中…',
  'The Group review finished.': 'Groupのレビューが完了しました。',
  'Reload this Group memory and try again.': 'Groupの覚書を読み込み直して、もう一度お試しください。',
  'Could not finish the Group review. Try again.': 'Groupのレビューを完了できませんでした。もう一度お試しください。',
};
function translate(lang, text, slots = {}) {
  const localized = lang === 'ja' ? (executionJa[text] ?? japanese[text] ?? DICTIONARY.ja?.[text] ?? text) : text;
  return localized.replace(/\{(\w+)\}/g, (token, key) => Object.hasOwn(slots, key) ? String(slots[key]) : token);
}
function LocalizedProfile(props) {
  const lang = useSyncExternalStore(subscribeLanguage, activeLanguage);
  return h(ProfilePanel, { ...props, t: (text, slots) => translate(lang, text, slots) });
}

async function request(path, method, data) {
  const response = await fetch(path, {
    method,
    headers: { 'X-Threadbear-Profile': code, ...(data ? { 'Content-Type': 'application/json' } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  if (!response.ok) {
    const result = await response.json().catch(() => null);
    throw Object.assign(new Error(result?.error ?? t('Request failed.')), { status: response.status });
  }
  return response.json();
}

function memoryActions(id) {
  const moveIds = new Map();
  const post = (selected, route, data) => {
    if (selected !== id) throw new Error('Reopen this memory in Threadbear.');
    return request('/api/memory-' + route, 'POST', { language: activeLanguage(), ...data });
  };
  const change = (selected, route, data) => {
    const input = { operationId: crypto.randomUUID(), ...data };
    return post(selected, route, input).catch(error => {
      if (!(error instanceof TypeError)) throw error;
      return post(selected, route, input);
    });
  };
  return {
    memoryView: (selected, flags) => post(selected, 'view', flags),
    memoryHistory: (selected, before) => post(selected, 'history', { before }),
    memoryChange: (selected, row, mutation, operationId) => change(selected, 'change', {
      scope: row.scope, expectedRevision: row.revision, mutation, ...(operationId && { operationId }),
    }),
    async memoryMove(selected, row, destinationKey) {
      const key = JSON.stringify([row.scope, row.revision, row.target, destinationKey]);
      const operationId = moveIds.get(key) ?? crypto.randomUUID();
      moveIds.set(key, operationId);
      const result = await change(selected, 'move', {
        scope: row.scope, expectedRevision: row.revision, target: row.target, destinationKey, operationId,
      });
      moveIds.delete(key);
      return result;
    },
    memoryAsk: (selected, text) => change(selected, 'question', { text }),
  };
}

function GroupMemory({ owner: initial }) {
  const [owner, setOwner] = useState(initial);
  const [error, setError] = useState('');
  const [actions] = useState(() => memoryActions(owner.id));
  async function closeMemory() {
    try { await request('/api/group-memory/close', 'POST', {}); }
    catch (failure) { setError(failure.message); }
  }
  async function retryReview() {
    try { await request('/api/group-memory/retry-review', 'POST', { token: owner.reviewRetry }); }
    catch (failure) {
      if (failure.status === 409) {
        setOwner(await request('/api/group-memory', 'GET'));
        throw failure;
      }
      throw new Error(t('Could not finish the Group review. Try again.'));
    }
    setOwner(await request('/api/group-memory', 'GET'));
  }
  return h('main', null,
    h(MemoryDialog, { owner, actions: { ...actions, closeMemory, retryReview: owner.reviewRetry ? retryReview : undefined } }),
    error ? h('p', { role: 'alert' }, error) : null);
}

function profile(initial) {
  const selected = botId => {
    if (botId !== initial.id) throw new Error('Reopen this Bot profile in Threadbear.');
  };
  const { memoryView: dialogView, ...actions } = memoryActions(initial.id);
  return h(LocalizedProfile, {
    initial, appearance: true,
    executionRequest: (path, method, data) => request(path, method, data),
    readProfile: () => request('/api/profile', 'GET'),
    library: {
      avatarLibrary: ({ offset, limit }) => request('/api/avatar-library?' + new URLSearchParams({ offset, limit }), 'GET'),
      importAvatars: items => request('/api/avatar-library', 'POST', { items }),
      deleteAvatar: id => request('/api/avatar-library', 'DELETE', { id }),
    },
    async callOwner(method, params) {
      if (!['bots.update', 'bots.updateAppearance'].includes(method)) throw new Error('This Bot profile cannot be saved here.');
      selected(params.botId);
      const { botId: _id, ...patch } = params;
      return request(method === 'bots.updateAppearance' ? '/api/appearance' : '/api/profile', 'PATCH', patch);
    },
    memory: {
      async memoryView(botId) {
        selected(botId);
        const { count } = await request('/api/memory-count', 'GET');
        if (!Number.isSafeInteger(count) || count < 0) throw new Error('Could not read the Bot’s memory count.');
        // DS-Bot's unchanged hook only reads entries.length.
        return { entries: { length: count } };
      },
      async openMemory(botId) {
        selected(botId);
        await request('/api/open-memory', 'POST');
      },
      dialogView,
      ...actions,
    },
  });
}

function TaskViewPage({ initial }) {
  const [view, setView] = useState(initial);
  const [open, setOpen] = useState(false);
  const [reading, read] = useState(null);
  const [error, setError] = useState('');
  const current = useRef(initial);
  const mounted = useRef(false);
  const requestNumber = useRef(0);
  const followups = useRef(new Map());
  async function refreshView() {
    const number = ++requestNumber.current;
    try {
      const next = await request('/api/task-view', 'POST', {});
      if (mounted.current && number === requestNumber.current) {
        current.current = next;
        setView(next);
        setError('');
      }
    } catch (error) {
      if (!mounted.current || number !== requestNumber.current) return;
      setError(error.message);
      if (error.status === 403) {
        current.current = null;
        setView(null);
      }
    }
  }
  const [actions] = useState(() => ({
    toggleTaskDeck: () => setOpen(value => !value),
    closeTaskDeck: () => setOpen(false),
    openTask: (_subject, _bot, taskId) => read(taskId),
    closeTask: () => read(null),
    readTask: (_bot, taskId, cursor, showSteps, known) => request('/api/task-view/read', 'POST', { taskId, cursor, showSteps, known }),
    async sendTask(_bot, taskId, text) {
      const known = followups.current.get(taskId);
      if (known && known.text !== text) throw new Error(t('Retry the same text to confirm the previous follow-up.'));
      const input = known ?? { taskId, text, operationId: crypto.randomUUID() };
      followups.current.set(taskId, input);
      await request('/api/task-view/send', 'POST', input);
      followups.current.delete(taskId);
      await refreshView();
    },
    async stopTask(_bot, taskId) {
      const task = current.current && tasksForChat(current.current).find(row => row.id === taskId);
      if (!task) throw new Error(t('The task reader is unavailable.'));
      await request('/api/task-view/stop', 'POST', { taskId, expectedRevision: task.revision });
      await refreshView();
    },
  }));
  useEffect(() => {
    mounted.current = true;
    let timer;
    async function refresh() {
      await refreshView();
      if (mounted.current && current.current) timer = setTimeout(refresh, 2500);
    }
    timer = setTimeout(refresh, 2500);
    return () => { mounted.current = false; clearTimeout(timer); };
  }, []);
  const scoped = view && tasksForChat(view);
  const task = scoped?.find(row => row.id === reading);
  const lang = useSyncExternalStore(subscribeLanguage, activeLanguage);
  const errorRow = error ? h('p', { role: 'alert' }, error) : null;
  if (!view) return errorRow;
  const props = { ...view, actions };
  return h(TaskIslandLocale, { locale: lang, translate: (text, slots) => translate(lang, text, slots) },
    h('main', { className: 'bt-task-island-surface' },
      errorRow,
      task ? h(TaskReaderView, { bot: task.bot, task, actions }) : h('section', null,
        h(TaskIslandPod, { ...props, open }),
        open ? h(TaskIslandPanel, props) : null,
        h('ul', { className: 'bt-btasks' }, scoped.map(row => h('li', { key: row.id },
          h('button', { type: 'button', className: 'bt-tread-pill', title: row.title, onClick: () => read(row.id) }, row.title)))))));
}

try {
  if (pathname === '/group-memory') {
    root.render(h(GroupMemory, { owner: await request('/api/group-memory', 'GET') }));
  } else if (pathname === '/group-settings') {
    const initial = await request('/api/group-settings', 'POST', {});
    root.render(h(GroupSettingsHost, { key: initial.room.id, initial, request, memoryActions: memoryActions(initial.room.id),
      language: activeLanguage() }));
  } else if (pathname === '/task-view') {
    root.render(h(TaskViewPage, { initial: await request('/api/task-view', 'POST', {}) }));
  } else {
    root.render(profile(await request('/api/profile', 'GET')));
  }
} catch (error) {
  root.render(h('p', { role: 'alert' }, error.message));
}

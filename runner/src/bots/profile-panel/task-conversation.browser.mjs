import { createElement as h, useCallback, useEffect, useState } from 'react';
import {
  DetailsTaskList, TaskIslandLocale, TaskIslandPod, TaskReaderView,
} from './task-island-port/bot-tasks.mjs';
import { hostText } from './avatar-i18n.mjs';

export function taskErrorText(failure, language) {
  return hostText(failure?.message ?? String(failure), language);
}

export function ConversationTaskIsland({ request, initial, language }) {
  const [snapshot, setSnapshot] = useState(initial);
  const [older, setOlder] = useState([]);
  const [open, setOpen] = useState(true);
  const [focusTaskId, setFocusTaskId] = useState(null);
  const [readerId, setReaderId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const translateError = useCallback(failure => taskErrorText(failure, language), [language]);
  const refresh = async () => setSnapshot(await request({ action: 'list' }));
  useEffect(() => {
    let cancelled = false;
    let timer;
    const poll = async () => {
      try {
        const next = await request({ action: 'list' });
        if (!cancelled) setSnapshot(next);
      } catch (failure) {
        if (!cancelled) setError(translateError(failure));
        if (failure.status === 403) return;
      }
      if (!cancelled) timer = setTimeout(poll, 2500);
    };
    timer = setTimeout(poll, 2500);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [request, translateError]);

  const pages = [snapshot, ...older];
  const tasks = [...new Map(pages.slice().reverse().flatMap(page => page.tasks.map(task => [task.id, task]))).values()].reverse();
  const group = snapshot.subject.members !== undefined;
  const byId = Object.fromEntries(pages.flatMap(page => page.bots.map(bot => [bot.id, {
    ...bot, tasks: tasks.filter(task => task.botId === bot.id),
  }])));
  const bot = !group ? { ...snapshot.subject, tasks } : undefined;
  const room = group ? snapshot.subject : undefined;
  const roster = { byId };
  const approvals = snapshot.approvals.map(card => ({ kind: 'tool', id: card.id,
    at: card.at, bot: group ? byId[card.botId] : bot, approval: card }));
  const current = tasks.find(task => task.id === readerId);
  const readerBot = current && (group ? byId[current.botId] : bot);
  const send = async input => {
    const task = (await request(input))?.task;
    if (task) {
      setOlder(previous => previous.map(page => ({ ...page,
        tasks: page.tasks.map(row => row.id === task.id ? task : row),
      })));
    }
    await refresh();
  };
  const actions = {
    toggleTaskDeck: () => setOpen(value => !value),
    closeTaskDeck: () => setOpen(false),
    openTask: (_source, _botId, taskId) => { setFocusTaskId(taskId); setReaderId(taskId); },
    closeTask: () => setReaderId(null),
    readTask: (_botId, taskId, cursor, showSteps) =>
      request({ action: 'read', taskId, beforeSeq: cursor ? Number(cursor) : undefined, showSteps }),
    sendTask: (_botId, taskId, text) => send({ action: 'send', taskId, text, operationId: crypto.randomUUID() }),
    stopTask: (_botId, taskId) => send({ action: 'stop', taskId, expectedRevision: tasks.find(task => task.id === taskId)?.revision }),
    answerApproval: (approvalId, choice) => send({ action: 'answer', approvalId,
      taskId: snapshot.approvals.find(card => card.id === approvalId)?.taskId, decision: choice === 'allow' ? 'allow' : 'deny' }),
  };
  const deck = { bot, room, roster, open, targetId: snapshot.subject.id, focusTaskId, actions, approvals };
  const stopFromList = async task => {
    setError('');
    try { await actions.stopTask(task.botId, task.id); }
    catch (failure) { setError(translateError(failure)); }
  };
  const before = pages.at(-1)?.more;
  const loadMore = async () => {
    if (busy || !before) return;
    setBusy(true);
    setError('');
    try {
      const page = await request({ action: 'list', before });
      setOlder(previous => [...previous, page]);
    } catch (failure) { setError(translateError(failure)); }
    finally { setBusy(false); }
  };
  const local = (english, japanese) => language === 'ja' ? japanese : english;
  const label = local('Background tasks', 'バックグラウンドタスク');
  return h(TaskIslandLocale, { locale: language, hostText: translateError },
    h('main', { className: 'bt-task-island-surface tb-conversation-tasks', 'aria-label': label },
      error ? h('p', { className: 'bt-tread-err', role: 'alert' }, error) : null,
      current ? h(TaskReaderView, { bot: readerBot, task: current, actions }) :
        h('div', { className: 'tb-task-deck' },
          h(TaskIslandPod, deck),
          tasks.length === 0 ? h('p', { className: 'bt-tread-empty' }, local('No tasks in this conversation yet.', 'この会話のタスクはまだありません。')) : null,
          tasks.length ? h(DetailsTaskList, { tasks: tasks.map(task => ({ ...task, bot: byId[task.botId] })), showBot: group,
            onOpen: task => actions.openTask(undefined, task.botId, task.id), onStop: stopFromList }) : null,
          before ? h('button', { type: 'button', className: 'bt-tread-more', title: local('Load earlier tasks', '以前のタスクを表示'),
            disabled: busy, onClick: loadMore }, local('Load earlier tasks', '以前のタスクを表示')) : null)));
}

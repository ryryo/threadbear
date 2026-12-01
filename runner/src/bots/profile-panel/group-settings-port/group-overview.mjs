// DS-Bot d104d9ca details-drawer.js and group-settings.js, Apache-2.0.
// Adapted to the Group and member activity the owning Runner publishes here.
import { createElement as h } from 'react';
import { BotMark, RoomAvatar } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/mark.js';
import { Card } from '../profile-cards.mjs';
import { ROOM_MODES, GroupMemoryRow, shownMode } from './group-settings.mjs';

const work = {
  waiting: 'Queued', speaking: 'Working', done: 'Finished', failed: 'Failed', stopped: 'Stopped',
};
const taskWork = {
  reserved: 'Queued', queued: 'Queued', running: 'Working', waiting_work: 'Working',
  completed: 'Finished', failed: 'Failed', stopped: 'Stopped',
};

export function GroupOverview({ snapshot, actions, busy, settings, t }) {
  const { room, roster, detail } = snapshot;
  const todos = [...detail.todos].sort((a, b) => Number(a.done) - Number(b.done));
  const openTodos = todos.filter(item => !item.done).length;
  return h('div', { className: 'bt-bs' },
    h('div', { className: 'bt-bs-hero' },
      h(RoomAvatar, { room, roster, size: 64 }),
      h('div', { className: 'bt-bs-who' },
        h('span', { className: 'bt-bs-name' }, room.name),
        h('span', { className: 'bt-bs-sub' }, t('{count} members', { count: room.members.length })))),
    room.notice
      ? h(Card, { title: t('Notice') }, h('p', { className: 'bt-set-row bt-gs-notice' }, room.notice))
      : h('button', { type: 'button', className: 'bt-more', title: t('Add a notice in group settings'), onClick: settings }, t('Add a notice in group settings')),
    h(Card, { title: t('Shared to-do') },
      h('div', { className: 'bt-set-row bt-bs-stack bt-gt' },
        openTodos > 0 && h('span', { className: 'bt-note' }, t('{count} open', { count: openTodos })),
        todos.length ? h('ul', { className: 'bt-gs-todos' }, todos.map(todo => h('li', {
          key: todo.id, className: `bt-gt-row${todo.done ? ' is-done' : ''}`,
        }, h('span', { 'aria-label': t(todo.done ? 'Finished' : 'Open') }, todo.done ? '✓' : '○'),
        h('span', { className: 'bt-gt-text' }, todo.text))))
          : h('div', { className: 'bt-gt-empty' }, t('No shared to-dos yet. Ask a Bot in this group to add one.')))),
    h(Card, { title: t('Members · {count}', { count: room.members.length }) },
      room.members.map(id => {
        const member = roster.byId[id];
        if (!member) return null;
        const state = detail.activity.find(item => item.memberId === id)?.state;
        const title = t("Open {name}'s chat", { name: member.name });
        return h('button', { key: id, type: 'button', className: 'bt-set-row bt-bs-row bt-gs-pick', title,
          'aria-label': title, disabled: busy, onClick: () => actions.openMember(id) },
          h(BotMark, { bot: member, size: 32 }),
          h('span', { className: 'bt-set-copy' },
            h('span', { className: 'bt-bs-label' }, member.name, room.admin === id && h('span', { className: 'bt-tag' }, t('Admin'))),
            state && h('span', { className: 'bt-set-hint' }, t(work[state]))));
      })),
    detail.tasks.length ? h(Card, { title: t('Background tasks') }, detail.tasks.map(task =>
      h('div', { key: task.id, className: 'bt-set-row bt-bs-row' },
        h('span', { className: 'bt-bs-label' }, task.title),
        h('span', { className: 'bt-set-hint' }, t(taskWork[task.status] ?? 'Stopped'))))) : null,
    h(Card, { title: t('Who answers') },
      h('div', { className: 'bt-set-row bt-bs-row' },
        h('span', { className: 'bt-bs-label' }, t(ROOM_MODES.find(([mode]) => mode === shownMode(room, roster))[1])))),
    h(GroupMemoryRow, { room, busy, open: actions.openMemory, t }));
}

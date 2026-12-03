import * as React from 'react';
import { ClockIcon, PauseIcon, PlusIcon, ResumeIcon, TrashIcon } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/icons.js';
import { dateLocale, hostText as upstreamHostText, language, t } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js';
import { hostText } from '../avatar-i18n.mjs';
import { Segmented } from '../motion.mjs';
import { createRunnerScheduleActions, sameScheduleTarget, toScheduleTask } from './runner-adapter.mjs';
import { createScheduleViews } from './schedules.mjs';

const { createElement: h, useMemo } = React;
export function scheduleHostText(message) {
  const localized = hostText(message, language());
  return localized === message ? upstreamHostText(message) : localized;
}

const options = { React, Segmented, ClockIcon, PauseIcon, PlusIcon, ResumeIcon, TrashIcon, t, dateLocale, hostText: scheduleHostText, wallTimeStep: 60 };
const clockSchedules = createScheduleViews({ ...options, supportsIntervals: false });
const intervalSchedules = createScheduleViews(options);

export function ConversationSchedules({ initial, request }) {
  const { name, target, catalog, supportsIntervals, editSchedule } = initial;
  const initialEdit = editSchedule ? toScheduleTask(editSchedule) ?? null : null;
  const { SchedulesPage } = supportsIntervals ? intervalSchedules : clockSchedules;
  const workspace = target.kind === 'workspace';
  const actions = useMemo(() => createRunnerScheduleActions({
    list: () => request({ action: 'list' }),
    create: ({ botTarget, ...fields }) => {
      if (workspace) return request({ action: 'create', botTarget, ...fields });
      if (!sameScheduleTarget(botTarget, target)) throw new Error('Choose this conversation.');
      return request({ action: 'create', ...fields });
    },
    update: fields => request({ action: 'update', ...fields }),
    remove: fields => request({ action: 'delete', ...fields }),
    run: fields => request({ action: 'run', ...fields }),
  }), [target, request, workspace]);
  if (workspace) {
    const { bots, rooms, targets } = catalog;
    return h('main', { className: 'tb-conversation-schedules' }, h(SchedulesPage, { actions, roster: { bots, rooms }, targets, initialEdit }));
  }
  const group = target.kind === 'group';
  const selected = { id: group ? target.groupId : target.botId, name };
  const roster = group ? { bots: [], rooms: [selected] } : { bots: [selected], rooms: [] };
  return h('main', { className: 'tb-conversation-schedules' }, h(SchedulesPage, {
    actions, roster, scope: target, targets: [{ id: 'selected', name, botTarget: target }],
  }));
}

import * as React from 'react';
import { ClockIcon, PauseIcon, PlusIcon, ResumeIcon, TrashIcon } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/icons.js';
import { dateLocale, hostText, t } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js';
import { Segmented } from '../motion.mjs';
import { createRunnerScheduleActions, sameScheduleTarget } from './runner-adapter.mjs';
import { createScheduleViews } from './schedules.mjs';

const { createElement: h, useMemo } = React;
const { SchedulesPage } = createScheduleViews({
  React, Segmented, ClockIcon, PauseIcon, PlusIcon, ResumeIcon, TrashIcon, t, dateLocale, hostText, supportsIntervals: false,
});

export function ConversationSchedules({ initial, request }) {
  const { name, target } = initial;
  const actions = useMemo(() => createRunnerScheduleActions({
    list: () => request({ action: 'list' }),
    create: ({ botTarget, ...fields }) => {
      if (!sameScheduleTarget(botTarget, target)) throw new Error('Choose this conversation.');
      return request({ action: 'create', ...fields });
    },
    update: fields => request({ action: 'update', ...fields }),
    remove: fields => request({ action: 'delete', ...fields }),
    run: fields => request({ action: 'run', ...fields }),
  }), [target, request]);
  const group = target.kind === 'group';
  const selected = { id: group ? target.groupId : target.botId, name };
  const roster = group ? { bots: [], rooms: [selected] } : { bots: [selected], rooms: [] };
  return h('main', { className: 'tb-conversation-schedules' }, h(SchedulesPage, {
    actions, roster, scope: target, targets: [{ id: 'selected', name, botTarget: target }],
  }));
}

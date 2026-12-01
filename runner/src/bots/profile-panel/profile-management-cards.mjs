import { createElement as h, Fragment, useEffect, useState } from 'react';
import { Card, Row, ChevronRightIcon } from './profile-cards.mjs';

// The cards follow DS-Bot's BotSettingsForm. The owner host supplies the
// capabilities and performs the mutations for this one profile.
export function BotManagementCards({ section, settings, pending, actions, t, run }) {
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setConfirming(false), 4000);
    return () => clearTimeout(timer);
  }, [confirming]);
  if (!settings) return null;
  if (section === 'before-instructions') {
    return h(Fragment, null,
      settings.canChooseFolder
        ? h(Card, { title: t('Working folder') },
          h('div', { className: 'bt-set-row bt-bs-row' },
            h('span', { className: 'bt-set-copy' },
              h('span', { className: 'bt-bs-label' }, t('Folder')),
              h('span', { className: 'bt-set-hint' }, settings.workFolder ?? t('Use Runner defaults'))),
            h('button', { type: 'button', className: 'bt-soft', disabled: pending, onClick: () => run(actions.pickWorkFolder()) },
              t('Choose a folder…')),
            settings.workFolder && h('button', { type: 'button', className: 'bt-soft', disabled: pending, onClick: () => run(actions.setWorkFolder(null)) },
              t('Use Runner defaults')))) : null,
      h(Card, { title: t('Privacy') },
        h('div', { className: 'bt-set-row bt-bs-row' },
          h('span', { className: 'bt-set-copy' },
            h('span', { className: 'bt-bs-label' }, settings.isPrivate ? t('Private work folder') : t('Private')),
            h('span', { className: 'bt-set-hint' }, settings.isPrivate ? settings.privateFolder : t('A private Bot has a dedicated folder.'))),
          settings.canMakePrivate && h('button', { type: 'button', className: 'bt-soft', disabled: pending, onClick: () => run(actions.makePrivate()) },
            t('Set private work folder')))));
  }

  const modes = { plan: 'Plan', ask: 'Ask before edits', auto: 'Auto', full: 'Full access' };
  const setFlag = (flag, value) => run(actions.setFlags({ [flag]: value }));
  return h(Fragment, null,
    settings.canSetPermission && h(Card, { title: t('Permission limit') },
      h(Row, { label: t('Permission limit') },
        h('select', {
          className: 'bt-bs-input', 'aria-label': t('Permission limit'), value: settings.permissionCeiling, disabled: pending,
          onChange: event => run(actions.setPermission(event.target.value)),
        }, Object.entries(modes).map(([value, label]) => h('option', { key: value, value }, t(label)))))),
    settings.canSetFlags && h(Card, { title: t('Sidebar') },
      h(SwitchRow, { label: t('Pin'), hint: t('Kept above the other chats.'), on: settings.pinned === true,
        disabled: pending, onChange: on => setFlag('pinned', on) }),
      settings.canHide && h(SwitchRow, { label: t('Hide from sidebar'), hint: t('Search still finds it.'), on: settings.hidden === true,
        disabled: pending, onChange: on => setFlag('hidden', on) })),
    settings.canArchive && h(Card, { title: t('Manage') },
      h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-bs-danger', disabled: pending,
        'data-confirm': confirming || undefined, onClick: () => {
          if (!confirming) { setConfirming(true); return; }
          setConfirming(false);
          void run(actions.archive());
        } },
        h('span', { className: 'bt-set-copy' },
          h('span', { className: 'bt-bs-label' }, confirming ? t('Archive {name}?', { name: settings.name }) : t('Archive Bot')),
          h('span', { className: 'bt-set-hint' }, t('Its chats are archived.'))),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))));
}

function SwitchRow({ label, hint, on, disabled, onChange }) {
  return h('div', { className: 'bt-set-row bt-bs-row' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, label),
      hint ? h('span', { className: 'bt-set-hint' }, hint) : null),
    h('button', { type: 'button', role: 'switch', className: 'bt-switch', 'aria-checked': on, 'aria-label': label,
      disabled, onClick: () => onChange(!on) }, h('span', { className: 'bt-switch-knob', 'aria-hidden': true })));
}

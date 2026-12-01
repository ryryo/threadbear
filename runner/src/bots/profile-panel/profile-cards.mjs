// DS-Bot settings, d104d9ca18d69a35460f14e15dff4d553181433a. Extracted from bot-settings.js.
// InlineText carries the edit-version check for late saves. Row and Card are copied unchanged.
import { createElement as h, Fragment as ReactFragment, useEffect, useRef, useState } from 'react';
import { useMemoryCount } from './memory-count.mjs';
import { AvatarHeader } from './avatar-editor.mjs';
import { ModelMenu } from '../../../../third_party/dsbot/baseline/ds-bot/src/client/model-menu.js';

export function InlineText({ label, value, placeholder, required = false, maxLength, multiline = false, className, autoFocus = false, onSave, onDone }) {
  const [draft, setDraft] = useState(null)
  const reverting = useRef(false)
  const editVersion = useRef(0)
  const field = useRef(null)
  useEffect(() => {
    const node = field.current
    if (!autoFocus || !node) return
    node.focus()
    node.setSelectionRange(node.value.length, node.value.length)
  }, [])
  const commit = () => {
    const submittedVersion = ++editVersion.current
    const next = draft?.trim()
    if (reverting.current) { reverting.current = false; setDraft(null); onDone?.(); return }
    if (next === undefined || next === (value ?? '') || (required && next === '')) {
      setDraft(null)
      onDone?.()
      return
    }
    const finish = (ok) => {
      if (ok === false || submittedVersion !== editVersion.current) return
      setDraft(null)
      onDone?.()
    }
    const outcome = onSave(next)
    if (outcome && typeof outcome.then === 'function') {
      void outcome.then(finish, () => {})
    } else {
      finish(outcome)
    }
  }
  return h(multiline ? 'textarea' : 'input', {
    ref: field, className: className ?? (multiline ? 'bt-bs-input bt-bs-area' : 'bt-bs-input'), value: draft ?? value ?? '', placeholder, maxLength, required, 'aria-label': label, spellCheck: false,
    onChange: event => {
      editVersion.current += 1
      setDraft(event.target.value)
    },
    onBlur: commit,
    onKeyDown: (event) => {
      if (event.key === 'Escape' && !event.nativeEvent?.isComposing && event.keyCode !== 229) {
        event.preventDefault?.()
        event.stopPropagation?.()
        event.nativeEvent?.stopPropagation?.()
        reverting.current = true
        event.currentTarget.blur()
      }
      if (event.key === 'Enter' && !multiline && !event.nativeEvent?.isComposing && event.keyCode !== 229) event.currentTarget.blur()
    },
  })
}

export function Row({ label, hint, stack = false, children }) {
  return h('label', { className: stack ? 'bt-set-row bt-bs-row bt-bs-stack' : 'bt-set-row bt-bs-row' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, label), hint ? h('span', { className: 'bt-set-hint' }, hint) : null),
    children)
}

export function Card({ title, children }) {
  return h('section', { className: 'bt-set-section' }, title ? h('h3', null, title) : null, h('div', { className: 'bt-set-card' }, children))
}

export const ChevronRightIcon = () => h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M7.5 4.5L13 10l-5.5 5.5' }))

function MemoryCard({ bot, actions, t }) {
  const count = useMemoryCount(bot.id, actions)
  const label = count === null ? t('Loading…') : count === 0 ? t('Nothing saved yet') : count === 1 ? t('1 entry') : t('{count} entries', { count })
  return h(Card, { title: t('Memory') },
    h('button', { type: 'button', className: 'bt-set-row bt-bs-row', 'aria-label': t("Manage {name}'s memory", { name: bot.name }), onClick: () => actions.openMemory(bot.id) },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, label)),
      h('span', { className: 'bt-mem-row-go' }, t('Manage'), h(ChevronRightIcon))))
}

function ExecutionModelCard({ bot, execution, pending, actions, t }) {
  return h(Card, { title: t('Model') },
    h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, t('Model for new conversations')),
      h('fieldset', { className: 'bt-bs-model-field', disabled: pending },
        h(ModelMenu, { bot: { id: bot.id, name: bot.name, model: execution.model ?? undefined, effort: execution.effort },
          roster: execution, actions: {}, onPick: model => actions.chooseExecution({ model }),
          onPickEffort: effort => actions.chooseExecution({ effort: effort ?? null }) }),
        execution.model || execution.unavailable ? h('button', {
          type: 'button', className: 'bt-soft', onClick: () => actions.chooseExecution({ model: null }),
        }, t('Use Runner defaults')) : null)));
}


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
    return h(ReactFragment, null,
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
  return h(ReactFragment, null,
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
export function BotProfileCards({ bot, execution, settings, pending, actions, appearance, t, run }) {
  const save = patch => actions.updateBot(bot.id, patch);
  return h('div', { className: 'bt-bs' },
    appearance ? h(AvatarHeader, { bot, actions, run }) : null,
    h(Card, { title: t('Profile') },
      h(Row, { label: t('Name') }, h(InlineText, { label: t('Name'), value: bot.name, placeholder: 'Bob', required: true, maxLength: 40, onSave: name => save({ name }) })),
      h(Row, { label: t('Label'), hint: t('Optional. Shown under the name.') }, h(InlineText, { label: t('Label'), value: bot.role, placeholder: t('Research, admin…'), maxLength: 24, onSave: role => save({ role }) }))),
    execution ? h(ExecutionModelCard, { bot, execution, pending, actions, t }) : null,
    h(BotManagementCards, { section: 'before-instructions', settings, pending, actions, t, run }),
    h(Card, { title: t('Instructions') },
      h(Row, { label: t('What this Bot does'), hint: t('Its job on the team. Part of the Bot\'s system prompt.'), stack: true },
        h(InlineText, { label: t('Instructions'), value: bot.instructions, multiline: true, placeholder: t('What this Bot is responsible for…'), onSave: instructions => save({ instructions }) }))),
    actions.memoryView ? h(MemoryCard, { bot, actions, t }) : null,
    h(BotManagementCards, { section: 'after-instructions', settings, pending, actions, t, run })
  );
}

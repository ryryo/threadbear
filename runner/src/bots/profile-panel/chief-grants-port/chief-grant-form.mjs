// Settings structure follows DS Bot capability-settings.js at d104d9ca.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
// Team grant values are Threadbear's owner-side contract.
import { hostText } from '../avatar-i18n.mjs';
import {
  MANAGED_FIELDS, grantFor, toggleOperationId, updateOperation, removeTemplate, withOperation,
} from './team-chief-model.mjs';

const fields = {
  name: 'Name',
  role: 'Role',
  instructions: 'Instructions',
  model: 'Model',
  effort: 'Effort',
  workFolder: 'Working folder',
  color: 'Color',
  avatar: 'Avatar',
};

const newTemplate = { id: '', role: '', instructions: '', accountId: '', model: '', folder: '', permissionCeiling: 'ask' };
const permissionModes = ['plan', 'ask', 'auto', 'full'];

export function chiefGrantForm({ React, Card, t }) {
  const { createElement: h, useRef, useState } = React;
  const label = (title, input) => h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t(title))), input);
  const input = (title, value, change, props = {}) => label(title, h('input', {
    className: 'bt-input', title: t(title), value, onChange: event => change(event.target.value), ...props,
  }));
  const check = (title, checked, change) => h('label', { className: 'bt-set-row bt-bs-row' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, title)),
    h('input', { type: 'checkbox', title, checked, onChange: event => change(event.target.checked) }));

  function Choices({ title, choices, picked, toggle }) {
    return h('fieldset', null,
      h('legend', { className: 'bt-bs-label' }, t(title)),
      choices.map(([id, name]) => h(React.Fragment, { key: id },
        check(name, picked.includes(id), () => toggle(id)))));
  }

  function Template({ value, change, deleteTemplate }) {
    const set = field => next => change({ ...value, [field]: next });
    return h('fieldset', { className: 'bt-set-card' },
      h('legend', { className: 'bt-bs-label' }, t('Bot template')),
      input('Template name', value.id, set('id'), { required: true }),
      input('Role', value.role, set('role')),
      label('Instructions', h('textarea', {
        className: 'bt-input bt-input-area', value: value.instructions,
        onChange: event => set('instructions')(event.target.value),
      })),
      input('Account', value.accountId, set('accountId'), { required: true }),
      input('Model', value.model, set('model'), { required: true }),
      input('Working folder', value.folder, set('folder'), { required: true }),
      label('Permission limit', h('select', {
        className: 'bt-select', value: value.permissionCeiling,
        onChange: event => set('permissionCeiling')(event.target.value),
      }, permissionModes.map(mode => h('option', { key: mode, value: mode }, t(mode))))),
      h('button', { className: 'bt-soft bt-soft-sm', type: 'button', onClick: deleteTemplate }, t('Remove template')));
  }

  return function ChiefGrantForm({ team, chiefId, bots, groups, saveGrant, onCancel }) {
    const [scope] = useState(() => ({ teamId: team.id, chiefId, revision: team.revision }));
    const [grant, setGrant] = useState(() => grantFor(team, chiefId));
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const saving = useRef(false);
    if (scope.teamId !== team.id || scope.chiefId !== chiefId || !team.chiefIds.includes(chiefId)) return null;

    const templates = grant.createBot?.templates ?? [];
    const members = new Set(team.memberIds);
    const botChoices = bots.filter(bot => members.has(bot.id) && !bot.privacy && !bot.archivedAt).map(bot => [bot.id, bot.name]);
    const groupChoices = groups.map(group => [group.id, group.title]);
    const checkboxList = (title, options, operation, key) => h(Choices, {
      title, choices: options, picked: grant[operation][key] ?? [],
      toggle: id => setGrant(previous => toggleOperationId(previous, operation, key, id)),
    });
    const limit = operation => input('Maximum number', grant[operation].maxCreated, value =>
      setGrant(previous => updateOperation(previous, operation, { maxCreated: Number(value) })),
      { type: 'number', min: 1, step: 1, required: true });
    const operation = (key, title, contents, toggle) => h(Card, { title: t(title) },
      check(t('Allow {operation}', { operation: t(title) }), Boolean(grant[key]), toggle ?? (on =>
        setGrant(previous => withOperation(previous, key, on)))),
      grant[key] ? contents() : null);
    const setTemplates = next => setGrant(previous => ({
      ...previous, createBot: { maxCreated: previous.createBot?.maxCreated ?? 1, templates: next },
    }));
    const changeTemplate = (index, next) => setGrant(previous => {
      const entries = previous.createBot.templates;
      const oldId = entries[index].id;
      const updated = {
        ...previous,
        createBot: { ...previous.createBot, templates: entries.map((item, key) => key === index ? next : item) },
      };
      const links = previous.createGroup?.sameRequestTemplateIds;
      if (oldId !== next.id && links?.includes(oldId)) {
        updated.createGroup = {
          ...previous.createGroup,
          sameRequestTemplateIds: links.flatMap(id => id !== oldId ? [id] : next.id ? [next.id] : []),
        };
      }
      return updated;
    });
    const submit = async event => {
      event.preventDefault();
      if (saving.current) return;
      saving.current = true;
      setBusy(true);
      setError('');
      try {
        await saveGrant(scope.revision, grant);
      } catch (failure) {
        setError(hostText(failure?.message ?? String(failure)));
      } finally {
        saving.current = false;
        setBusy(false);
      }
    };

    return h('form', { onSubmit: submit },
      h('fieldset', { disabled: busy },
        operation('createBot', 'Create Bots', () => h(React.Fragment, null,
          limit('createBot'),
          templates.map((template, index) => h(Template, {
            key: index, value: template, change: next => changeTemplate(index, next),
            deleteTemplate: () => setGrant(previous => {
              if (template.id && templates.filter(item => item.id === template.id).length === 1) {
                return removeTemplate(previous, template.id);
              }
              const remaining = templates.filter((_, position) => position !== index);
              return remaining.length === 0
                ? withOperation(previous, 'createBot', false)
                : updateOperation(previous, 'createBot', { templates: remaining });
            }),
          })),
          h('button', { className: 'bt-soft bt-soft-sm', type: 'button',
            onClick: () => setTemplates([...templates, { ...newTemplate }]) }, t('Add template'))),
        on => on ? setTemplates([{ ...newTemplate }]) : setGrant(previous => withOperation(previous, 'createBot', false))),
        operation('updateOtherBot', 'Edit Bots', () => h(React.Fragment, null,
          checkboxList('Bots this Chief can edit', botChoices, 'updateOtherBot', 'botIds'),
          checkboxList('Fields this Chief can change', MANAGED_FIELDS.map(key => [key, t(fields[key])]), 'updateOtherBot', 'fields'))),
        operation('stopOtherBot', 'Stop Bots', () =>
          checkboxList('Bots this Chief can stop', botChoices, 'stopOtherBot', 'botIds')),
        operation('createGroup', 'Create Groups', () => h(React.Fragment, null,
          limit('createGroup'),
          checkboxList('Bots this Chief can add', botChoices, 'createGroup', 'memberBotIds'),
          checkboxList('Templates from the same request', templates.filter(template => template.id)
            .map(template => [template.id, template.role || template.id]), 'createGroup', 'sameRequestTemplateIds'))),
        operation('updateGroup', 'Manage Groups', () =>
          checkboxList('Groups this Chief can manage', groupChoices, 'updateGroup', 'groupIds')),
        error ? h('p', { className: 'bt-danger bt-set-hint', role: 'alert' }, error) : null,
        h('div', { className: 'bt-set-row bt-task-foot' },
          onCancel ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, t('Cancel')) : null,
          h('button', { type: 'submit', className: 'bt-send bt-soft-sm' }, t(busy ? 'Saving…' : 'Save changes')))));
  };
}

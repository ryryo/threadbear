import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { ProfilePanel } from './profile-panel.mjs';
import { MemoryDialog } from './memory-dialog.mjs';
import { memoryChanges } from './memory-change-retry.mjs';
import { GroupSettingsPanel, groupSettingsText } from './group-settings-port/group-settings.mjs';
import { GroupOverview } from './group-settings-port/group-overview.mjs';
import { ConversationTaskIsland } from './task-conversation.browser.mjs';
import { ConversationSchedules } from './schedule-port/conversation-schedules.mjs';
import { Card } from './profile-cards.mjs';
import { chiefGrantForm } from './chief-grants-port/chief-grant-form.mjs';
import { hostText, language, t } from './avatar-i18n.mjs';
import { DICTIONARY, installLocale } from '../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js';

const { createElement: h, useRef, useState } = React;
const code = window.location.hash.slice(1);
const { pathname, search } = window.location;
window.history.replaceState(null, '', pathname + search);
const preferences = new URLSearchParams(search);
document.documentElement.lang = language;
document.body.toggleAttribute('data-ds-dark-theme', preferences.get('theme') === 'dark');
const root = createRoot(document.getElementById('root'));
installLocale({
  getLocale: () => ({ active: language }), register: () => {},
  bind: () => (key, params = {}) => (DICTIONARY[language]?.[key] ?? t(key))
    .replace(/\{(\w+)\}/g, (part, name) => Object.hasOwn(params, name) ? String(params[name]) : part),
});

async function request(path, method, data) {
  const response = await fetch(path, {
    method,
    headers: { 'X-Threadbear-Profile': code, ...(data ? { 'Content-Type': 'application/json' } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

const changeMemory = memoryChanges(input => request('/api/memory-change', 'POST', { language, ...input }));

const memoryView = flags => request('/api/memory-view', 'POST', { language, ...flags });
const memoryHistory = (pageContext, before, revision) =>
  request('/api/memory-history', 'POST', { language, pageContext, before, revision });
function memoryAsk(text) {
  const input = { language, text, operationId: crypto.randomUUID() };
  return request('/api/memory-question', 'POST', input).catch(error => {
    if (!(error instanceof TypeError)) throw error;
    return request('/api/memory-question', 'POST', input);
  });
}

function ConversationMemoryDialog({ owner }) {
  const closing = useRef(false);
  const [error, setError] = useState('');
  async function closeMemory() {
    if (closing.current) return;
    closing.current = true;
    setError('');
    try { await request('/api/conversation-memory/close', 'POST'); }
    catch (failure) { closing.current = false; setError(hostText(failure.message)); }
  }
  return h('main', null, h(MemoryDialog, {
    owner, actions: {
      memoryView: (_id, flags) => memoryView(flags),
      memoryChange: (_id, input) => changeMemory(input),
      memoryHistory: (_id, context, before, revision) => memoryHistory(context, before, revision),
      memoryAsk: (_id, text) => memoryAsk(text),
      ...(owner.pendingReview && {
        listProposals: () => request('/api/memory-proposals', 'POST', { action: 'list' }),
        decideProposal: (proposal, decision, text) => request('/api/memory-proposals', 'POST', {
          action: 'decide', reportId: proposal.reportId, index: proposal.index, decision, text, operationId: crypto.randomUUID(),
        }),
      }),
      closeMemory,
    },
  }), error ? h('p', { role: 'alert' }, error) : null);
}

async function mountProfile() {
  const [initial, initialExecution, initialManagement] = await Promise.all([
    request('/api/profile', 'GET'),
    request('/api/execution', 'GET').catch(error => {
      if (error.status !== 404) throw error;
      return undefined;
    }),
    request('/api/management', 'GET').then(result => result.settings).catch(error => {
      if (error.status !== 404) throw error;
      return undefined;
    }),
  ]);
  const selected = botId => {
    if (botId !== initial.id) throw new Error(hostText('Reopen this Bot profile in Threadbear.'));
  };
  root.render(h(ProfilePanel, {
    initial, initialExecution, t, appearance: true,
    saveExecution: input => request('/api/execution', 'PATCH', input),
    initialManagement,
    saveManagement: input => request('/api/management', 'PATCH', input),
    pickManagementFolder: input => request('/api/management-folder', 'POST', input),
    library: {
      avatarLibrary: ({ offset, limit }) => request('/api/avatar-library?' + new URLSearchParams({ offset, limit }), 'GET'),
      importAvatars: items => request('/api/avatar-library', 'POST', { items }),
      deleteAvatar: id => request('/api/avatar-library', 'DELETE', { id }),
    },
    async callOwner(method, params) {
      if (!['bots.update', 'bots.updateAppearance'].includes(method)) throw new Error(hostText('This Bot profile cannot be saved here.'));
      selected(params.botId);
      const { botId: _id, ...patch } = params;
      return request(method === 'bots.updateAppearance' ? '/api/appearance' : '/api/profile', 'PATCH', patch);
    },
    memory: {
      async memoryView(botId) {
        selected(botId);
        const { count } = await request('/api/memory-count', 'GET');
        if (!Number.isSafeInteger(count) || count < 0) throw new Error(hostText('Could not read the Bot’s memory count.'));
        // DS-Bot's unchanged hook only reads entries.length.
        return { entries: { length: count } };
      },
      async openMemory(botId) {
        selected(botId);
        await request('/api/open-memory', 'POST');
      },
      dialogView(botId, flags) {
        selected(botId);
        return memoryView(flags);
      },
      memoryChange(botId, input) {
        selected(botId);
        return changeMemory(input);
      },
      memoryHistory(botId, pageContext, before, revision) {
        selected(botId);
        return memoryHistory(pageContext, before, revision);
      },
      memoryAsk(botId, text) {
        selected(botId);
        return memoryAsk(text);
      },
    },
  }));
}

function GroupPanel({ initial, details }) {
  const [snapshot, setSnapshot] = useState(initial);
  const [showDetails, setShowDetails] = useState(details);
  const [opening, setOpening] = useState(false);
  const [error, setError] = useState('');
  const text = groupSettingsText(language);
  async function write(path, method, input) {
    try {
      const result = await request('/api/group-settings/' + path, method, input);
      if (result.status === 'saved') setSnapshot(result.snapshot);
      return result;
    } catch (error) {
      if (typeof error.status !== 'number' || error.status >= 500) throw error;
      const latest = error.status === 409 ? await request('/api/group-settings/view', 'GET').catch(() => undefined) : undefined;
      if (latest) setSnapshot(latest.snapshot);
      return { status: 'rejected', message: error.message, snapshot: latest?.snapshot };
    }
  }
  const navigate = input => request('/api/group-settings/navigate', 'POST', input);
  const actions = {
    save: input => write('edit', 'PATCH', input),
    pickFolder: input => write('folder', 'POST', input),
    archive: input => write('archive', 'POST', input),
    openMember: memberId => navigate({ action: 'member', memberId }),
    openMemory: () => navigate({ action: 'memory' }),
  };
  const open = async action => {
    if (opening) return;
    setOpening(true);
    setError('');
    try { await action(); }
    catch (error) { setError(hostText(error.message)); }
    finally { setOpening(false); }
  };
  return h('div', null,
    h('nav', { className: 'bt-gs-tabs', 'aria-label': text('Group') },
      h('button', { type: 'button', className: 'bt-soft', 'aria-pressed': showDetails, title: text('Details'),
        onClick: () => setShowDetails(true) }, text('Details')),
      h('button', { type: 'button', className: 'bt-soft', 'aria-pressed': !showDetails, title: text('Settings'),
        onClick: () => setShowDetails(false) }, text('Settings'))),
    h('section', { hidden: showDetails }, h(GroupSettingsPanel, { initial, language, actions })),
    showDetails ? h(GroupOverview, { snapshot, busy: opening, t: text, settings: () => setShowDetails(false),
      actions: { openMember: id => open(() => actions.openMember(id)), openMemory: () => open(actions.openMemory) } }) : null,
    error ? h('p', { role: 'alert' }, error) : null);
}

const ChiefGrantForm = chiefGrantForm({ React, Card, t });
function ChiefGrantsPanel({ initial }) {
  const [snapshot, setSnapshot] = useState(initial);
  const [saved, setSaved] = useState(false);
  const { chiefName, team } = snapshot;
  async function saveGrant(expectedRevision, grant) {
    setSaved(false);
    const { snapshot: stored } = await request('/api/chief-grants', 'POST', { action: 'save', expectedRevision, grant });
    setSnapshot(stored);
    setSaved(true);
  }
  return h('main', { className: 'tb-chief-grants' },
    h('h1', null, t('Management grants for {name}', { name: chiefName })),
    h('p', null, team.title),
    h(ChiefGrantForm, { ...snapshot, key: team.revision, saveGrant }),
    saved ? h('p', { role: 'status' }, t('Grants saved.')) : null);
}

try {
  if (pathname === '/bot-memory' || pathname === '/group-memory') {
    const owner = await request('/api/conversation-memory', 'GET');
    root.render(h(ConversationMemoryDialog, { owner }));
  } else if (pathname === '/chief-grants') {
    const { snapshot } = await request('/api/chief-grants', 'POST', { action: 'read' });
    root.render(h(ChiefGrantsPanel, { initial: snapshot }));
  } else if (pathname === '/group-settings') {
    const { snapshot, details } = await request('/api/group-settings/view', 'GET');
    root.render(h(GroupPanel, { initial: snapshot, details }));
  } else if (pathname === '/conversation-schedules') {
    const schedules = input => request('/api/conversation-schedules', 'POST', input);
    root.render(h(ConversationSchedules, { request: schedules, initial: await schedules({ action: 'list' }) }));
  } else if (pathname === '/conversation-tasks') {
    const tasks = input => request('/api/conversation-tasks', 'POST', input);
    root.render(h(ConversationTaskIsland, { request: tasks, initial: await tasks({ action: 'list' }), language }));
  } else {
    await mountProfile();
  }
} catch (error) {
  root.render(h('p', { role: 'alert' }, hostText(error.message)));
}

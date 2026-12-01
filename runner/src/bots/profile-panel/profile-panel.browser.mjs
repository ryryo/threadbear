import { createElement as h, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ProfilePanel } from './profile-panel.mjs';
import { MemoryDialog } from './memory-dialog.mjs';
import { memoryChanges } from './memory-change-retry.mjs';
import { language, t } from './avatar-i18n.mjs';
import { DICTIONARY, installLocale } from '../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js';

const code = window.location.hash.slice(1);
const { pathname, search } = window.location;
window.history.replaceState(null, '', pathname + search);
const preferences = new URLSearchParams(search);
document.documentElement.lang = language;
document.body.toggleAttribute('data-ds-dark-theme', preferences.get('theme') === 'dark');
const root = createRoot(document.getElementById('root'));
installLocale({
  getLocale: () => ({ active: language }), register: () => {},
  bind: () => (key, params = {}) => (DICTIONARY[language]?.[key] ?? key)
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
    catch (failure) { closing.current = false; setError(failure.message); }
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
    if (botId !== initial.id) throw new Error('Reopen this Bot profile in Threadbear.');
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

try {
  if (pathname === '/bot-memory' || pathname === '/group-memory') {
    const owner = await request('/api/conversation-memory', 'GET');
    root.render(h(ConversationMemoryDialog, { owner }));
  } else {
    await mountProfile();
  }
} catch (error) {
  root.render(h('p', { role: 'alert' }, error.message));
}

import { hostText, t as panelText } from './avatar-i18n.mjs';
import { createElement as h, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { CreateBot } from '../../../../third_party/dsbot/baseline/ds-bot/src/client/create-bot.js';
import { agentAvatar, routeOf } from './create-agent-routes.mjs';
import { DICTIONARY, installLocale, t } from '../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js';
import { readCatalog, submitDraft, cancelCreation, photos, resumeCreation } from './create-panel-api.mjs';

const preferences = new URLSearchParams(window.location.search);
const language = preferences.get('lang') === 'ja' ? 'ja' : 'en';
document.documentElement.lang = language;
document.body.toggleAttribute('data-ds-dark-theme', preferences.get('theme') === 'dark');
installLocale({
  getLocale: () => ({ active: language }),
  register: () => {},
  bind: () => (key, params = {}) => (DICTIONARY[language]?.[key] ?? panelText(key))
    .replace(/\{(\w+)\}/g, (part, name) => Object.hasOwn(params, name) ? String(params[name]) : part),
});

// The port keeps the original CLI badge, but the existing native photo
// repository accepts raster images only. Convert the exact built-in asset,
// never an arbitrary SVG supplied by another page.
async function runnerAppearance(draft) {
  const image = draft.avatar?.image;
  if (!image?.startsWith('data:image/svg+xml;')) return draft;
  if (image !== agentAvatar(routeOf(draft.model))?.image) throw new Error(t('Choose a PNG, JPEG, WebP, or GIF image'));
  const svg = new Image();
  svg.src = image;
  await svg.decode();
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 160;
  canvas.getContext('2d').drawImage(svg, 0, 0, 160, 160);
  return { ...draft, avatar: { ...draft.avatar, image: canvas.toDataURL('image/png') } };
}

function Creation({ initial }) {
  const [catalog, setCatalog] = useState(initial);
  const [saved, setSaved] = useState(false);
  const [closed, setClosed] = useState(false);
  const [error, setError] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const [canRetry, setCanRetry] = useState(false);
  const operation = useRef(null);
  const refresh = async () => {
    try { setCatalog(await readCatalog()); }
    catch (failure) { setError(failure); }
  };
  async function createBot(draft) {
    const appearance = await runnerAppearance(draft);
    const encoded = JSON.stringify(appearance);
    if (operation.current?.encoded !== encoded) {
      if (operation.current?.uncertain) throw new Error(t('Retry the previous creation before changing its settings.'));
      operation.current = { encoded, uncertain: false, payload: { ...appearance, kickoffLanguage: language,
        generation: catalog.generation, operationId: crypto.randomUUID() } };
    }
    return submit(operation.current);
  }
  function submit(pending) {
    pending.request ??= submitDraft(pending.payload).then(result => {
      pending.uncertain = false;
      setCanRetry(false);
      return { id: result.botId };
    }, failure => {
      // The Runner may already have accepted the original operation. A
      // catalogue refresh must not replace the submitted payload or ID.
      pending.uncertain = failure.status === 503 || failure.status === undefined;
      setCanRetry(pending.uncertain);
      if (!pending.uncertain) operation.current = null;
      throw failure;
    }).finally(() => { pending.request = null; });
    return pending.request;
  }
  async function retry() {
    setRetrying(true);
    setError(null);
    try {
      if (catalog.previousCreation) await resumeCreation(catalog.previousCreation.operationId);
      else await submit(operation.current);
      setSaved(true);
    } catch (failure) { setError(failure); }
    finally { setRetrying(false); }
  }
  if (saved) return h('p', { role: 'status' }, t('Bot created'));
  if (closed) return null;
  const actions = {
    ...photos,
    closeOverlay: () => cancelCreation().then(() => setClosed(true), setError),
    createBot, refreshModels: refresh, agentModels: refresh,
  };
  if (catalog.previousCreation) return h('main', { className: 'bt-create' },
    h('div', { className: 'bt-create-card', role: 'dialog', 'aria-label': t('Create Bot') },
      h('p', null, language === 'ja' ? '前回のBot作成を再開できます。' : 'Your previous Bot creation is ready to reopen.'),
      h('strong', null, catalog.previousCreation.name),
      error ? h('p', { role: 'alert' }, hostText(error.message)) : null,
      h('div', { className: 'bt-actions' },
        h('button', { type: 'button', className: 'bt-send', disabled: retrying, onClick: retry }, language === 'ja' ? 'Botを開く' : 'Open Bot'),
        h('button', { type: 'button', className: 'bt-soft', disabled: retrying, onClick: actions.closeOverlay }, t('Close')))));
  return h('main', null,
    h(CreateBot, { roster: catalog, actions, start: initial.start, brief: initial.start?.brief,
      onBack: actions.closeOverlay, onCreated: () => setSaved(true) }),
    canRetry ? h('button', { type: 'button', className: 'bt-soft', disabled: retrying, onClick: retry }, t('Retry')) : null,
    error ? h('p', { role: 'alert' }, hostText(error.message)) : null);
}

const root = createRoot(document.getElementById('root'));
try {
  root.render(h(Creation, { initial: await readCatalog() }));
} catch (error) {
  root.render(h('p', { role: 'alert' }, hostText(error.message)));
}

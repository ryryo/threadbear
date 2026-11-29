// Adapted for Threadbear from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a:
// client/bot-settings.js (execution settings), client/agent-cards.js (Runs on).
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0; see
// third_party/dsbot/LICENSE and NOTICE. The original ModelMenu is used directly.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react';
import { AgentBadge } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/agent-badge.js';
import { isLocalRoute, routeOf } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/agent-routes.js';
import { startModel } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/bot-draft.js';
import { CheckIcon } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/icons.js';
import { t } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js';
import { ModelMenu, modelOf } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/model-menu.js';
import { Segmented } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/motion.js';
import { agentAvatar, badgeOf } from '../create-agent-routes.mjs';
import { canPickExecutionModel } from './profile-execution.mjs';

const modelRef = bot => bot.model ?? bot.appliedModel;
const engineOf = bot => bot.engine ?? (isLocalRoute(modelRef(bot)) ? routeOf(modelRef(bot)) : undefined);

function modelHint(bot, roster, leaseView = false) {
  if (leaseView && !bot.model && !bot.canChooseFirstModel) return t('Choose a model in a Bot conversation first.');
  const shown = modelOf(bot, roster);
  if (shown === undefined) return t('Pick the model this Bot runs on.');
  if (!shown.served && (roster.models ?? []).length > 0) return t('This model is not available now. Pick another one.');
  if (bot.appliedModel && bot.appliedModel === bot.model) {
    // The match is an observation of the model only, not of the saved effort.
    return t(leaseView ? 'Last used model.' : 'Every message of this Bot runs on it.');
  }
  return t(leaseView ? 'Saved for new chats. Only eligible existing chats pick up this change.' : 'Applies from the next message.');
}

const softButton = (label, onClick, props = {}) => h('button', {
  type: 'button', className: 'bt-soft bt-soft-sm', title: t(label), onClick, ...props,
}, t(label));

// Local-agent discovery and sign-in are owned by Threadbear. Consume only the
// catalog's public presentation fields; never use command, args, or signIn from a row.
const SIGNED_IN = { true: 'Signed in', false: 'Not signed in', null: 'Sign-in unknown' };
function cliList({ agents, known, scanning, selected, onPick, actions, disabled }) {
  if (!known && scanning) return h('div', { className: 'bt-cli-none' },
    h('div', { className: 'bt-empty', role: 'status' }, t('Looking for agent CLIs…')));
  if (agents.length === 0) return h('div', { className: 'bt-cli-none' },
    h('div', { className: 'bt-empty', role: 'status' }, t(scanning ? 'Looking for agent CLIs…' : 'No agent CLIs found')),
    h('div', { className: 'bt-cli-none-actions' },
      actions.refreshAgents ? softButton('Refresh', actions.refreshAgents, { disabled: disabled || scanning }) : null,
      actions.openLocalAgents ? softButton('Local agents', actions.openLocalAgents, { disabled }) : null));
  return h('div', { className: 'bt-cli-list' }, agents.map(agent => {
    const picked = selected === agent.route;
    const logo = agentAvatar(agent.route)?.image;
    return h('div', { key: agent.route, className: 'bt-cli', 'data-selected': picked ? '' : undefined },
      h('button', { type: 'button', className: 'bt-cli-pick', title: agent.name, disabled, 'aria-pressed': picked, onClick: () => onPick(`${agent.route}/default`) },
        logo ? h('img', { className: 'bt-cli-logo', src: logo, width: 28, height: 28, alt: '' })
          : h('span', { className: 'bt-cli-logo bt-cli-mono', 'aria-hidden': true }, (agent.name.trim() || '?').slice(0, 2).toUpperCase()),
        h('span', { className: 'bt-cli-copy' },
          h('span', { className: 'bt-cli-name' }, agent.name),
          h('span', { className: 'bt-cli-meta', 'data-state': String(agent.signedIn ?? null) },
            h('i', { className: 'bt-cli-dot', 'aria-hidden': true }), t(SIGNED_IN[agent.signedIn ?? 'null']))),
        picked ? h('span', { className: 'bt-cli-check', 'aria-hidden': true }, h(CheckIcon)) : null),
      agent.signedIn === false && actions.openAgentSignIn
        ? softButton('Sign in', () => actions.openAgentSignIn(agent.route), { className: 'bt-soft bt-soft-sm bt-cli-login', disabled }) : null);
  }));
}

function RunModeCard({ bot, roster, actions, modelActions, pending, Card }) {
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState('model');
  const [target, setTarget] = useState('');
  const [scanning, setScanning] = useState(false);
  const scan = useRef(false);
  const scanned = useRef(false);
  const engine = engineOf(bot);
  useEffect(() => { setOpen(false); }, [engine]);
  const others = (roster.agents ?? []).filter(agent => agent.route !== engine);
  const targetRoute = routeOf(target);
  const engineName = (roster.models ?? []).find(model => model.provider === engine)?.providerName ?? (engine === undefined ? undefined : t('Local agent'));
  const refresh = actions.refreshAgents ?? actions.refreshModels;
  async function scanAgents() {
    if (!refresh || scan.current) return;
    scan.current = true;
    scanned.current = true;
    setScanning(true);
    try { await refresh(); }
    finally { scan.current = false; setScanning(false); }
  }
  useEffect(() => {
    if (open && mode === 'local' && roster.agents === undefined) void scanAgents();
  }, [open, mode]);
  function switchMode(next) {
    if (pending) return;
    setMode(next);
    setTarget(next === 'model' ? startModel(roster) : '');
  }
  function start() {
    if (pending) return;
    if (open) { setOpen(false); return; }
    switchMode(engine === undefined ? 'local' : 'model');
    setOpen(true);
  }
  const pick = next => { if (!pending) setTarget(next); };
  const visualEngine = /^local-acp-([a-z-]+)-[0-9a-f]{24}$/.exec(engine ?? '')?.[1];
  const badge = visualEngine && badgeOf(`local-${visualEngine}`) ? `local-${visualEngine}` : engine;
  return h(Card, { title: t('Runs on') },
    h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-bs-label' }, engine === undefined ? t('DS Bot model') : engineName, engine === undefined ? null : h(AgentBadge, { engine: badge })),
        h('span', { className: 'bt-set-hint' }, engine === undefined ? t('Answers with a model served by DS Bot, with DS Bot\'s tools.') : t('Answers through this CLI on your computer, with its own tools and sign-in.'))),
      softButton(open ? 'Close' : 'View other routes', start, { 'aria-expanded': open, disabled: pending })),
    open ? h('div', { className: 'bt-runmode' },
      h('div', { className: 'bt-set-hint', role: 'note' }, t('This Bot cannot switch to another CLI or login. Choose the route when creating a Bot.')),
      h(Segmented, { label: t('Runs on'), value: mode },
        softButton('DS Bot model', () => switchMode('model'), { className: undefined, disabled: pending, 'aria-pressed': mode === 'model' }),
        softButton('Local agent', () => switchMode('local'), { className: undefined, disabled: pending, 'aria-pressed': mode === 'local' })),
      mode === 'local'
        ? cliList({ agents: others, known: roster.agents !== undefined, scanning: scanning || (roster.agents === undefined && !scanned.current && !!refresh),
          selected: targetRoute, onPick: pick, actions: { ...actions, refreshAgents: refresh && scanAgents }, disabled: pending })
        : h(ModelMenu, { bot: { id: bot.id, name: bot.name, model: target || undefined }, roster, actions: modelActions, wide: true, withEfforts: false, onPick: pick })) : null);
}

const identityRun = result => result;

// Mount one instance per profile lease (key it when the lease changes). The host
// owns projected roster/profile snapshots and must accept the saved revision before
// `save` resolves true. `save` is already scoped to this Bot: no credential,
// account ID, arbitrary method name, avatar bytes, or target Bot ID crosses here.
export function BotExecutionCards({ bot, roster, actions, Card, status }) {
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState('');
  const latest = useRef({ bot, roster, actions });
  const alive = useRef(true);
  const busy = useRef(false);
  const lastAccepted = useRef(null);
  latest.current = { bot, roster, actions };
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const read = async (name, ...args) => {
    try {
      if (alive.current && latest.current.bot.id === bot.id) await latest.current.actions[name]?.(...args);
    } catch {
      if (alive.current && latest.current.bot.id === bot.id) setProblem('Could not read Bot settings.');
    }
  };
  const refreshModels = () => read('refreshModels');
  useEffect(() => { if (!status) void refreshModels(); }, [bot.id]);
  const hasDraft = status?.phase === 'conflict' || status?.phase === 'uncertain';
  const locked = hasDraft || status?.phase === 'saving';

  const save = async (patch) => {
    const state = latest.current;
    // A queued effort is always for the model whose slider was actually used.
    // Do not borrow the revision/model of a newly selected Bot or route.
    if (!alive.current || hasDraft || busy.current || state.bot.id !== bot.id || engineOf(state.bot) !== engineOf(bot) || modelRef(state.bot) !== modelRef(bot) ||
        state.roster.generation !== roster.generation) return false;
    // The slider can drain its next pick before React paints the receipt. Only
    // chain from our own acknowledged effort write, never from an unrelated GET.
    const accepted = lastAccepted.current;
    const view = state.actions.current?.();
    const base = Object.hasOwn(patch, 'effort') && accepted?.from === state.bot && accepted.to === view ? view : state;
    busy.current = true;
    setPending(true);
    setProblem('');
    try {
      const result = await state.actions.save({ ...patch, expectedRevision: base.bot.revision, generation: base.roster.generation });
      if (!alive.current || latest.current.bot.id !== bot.id) return false;
      if (result === true) {
        const next = state.actions.current?.();
        lastAccepted.current = Object.hasOwn(patch, 'effort') && next && modelRef(next.bot) === patch.expectedModel &&
          next.roster.generation === base.roster.generation
          ? { from: state.bot, to: next } : null;
        return true;
      }
      if (!status) setProblem('Could not save Bot settings.');
      return false;
    } catch {
      if (alive.current && latest.current.bot.id === bot.id) setProblem('Could not save Bot settings.');
      return false;
    } finally {
      busy.current = false;
      if (alive.current && latest.current.bot.id === bot.id) setPending(false);
    }
  };
  const modelActions = {
    refreshModels,
    ...(actions.agentModels && { agentModels: route => read('agentModels', route) }),
    ...(actions.openModels && { openModels: () => read('openModels') }),
    updateBot: (id, patch) => {
      if (id !== bot.id) return false;
      if (Object.hasOwn(patch, 'model')) {
        const target = patch.model;
        return canPickExecutionModel(bot, roster, target) ? save({ model: target }) : false;
      }
      const expectedModel = status ? bot.model : modelRef(bot);
      if (Object.hasOwn(patch, 'effort') && expectedModel) return save({ effort: patch.effort, expectedModel });
      return false;
    },
  };
  const runnerActions = {
    refreshModels: actions.refreshModels && refreshModels,
    refreshAgents: actions.refreshAgents && (() => read('refreshAgents')),
    openLocalAgents: actions.openLocalAgents && (() => read('openLocalAgents')),
    openAgentSignIn: actions.openAgentSignIn && (route => read('openAgentSignIn', route)),
  };
  const modelRoster = { ...roster, models: roster.models.filter(row => canPickExecutionModel(bot, roster, row.ref)) };
  return h(Fragment, null,
    h(RunModeCard, { key: bot.id, bot, roster, actions: runnerActions, modelActions, pending: pending || locked, Card }),
    h(Card, { title: t('Model') },
      h('div', { className: 'bt-set-row bt-bs-row' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Model')), h('span', { className: 'bt-set-hint' }, modelHint(bot, roster, !!status))),
        // Unmount the portal when reconciling a conflict or lost receipt, so
        // controls in document.body cannot accept another choice meanwhile.
        h('span', { className: 'bt-execution-picker', inert: hasDraft || undefined }, h(ModelMenu, {
          key: JSON.stringify([bot.id, engineOf(bot), modelRef(bot), hasDraft]),
           bot, roster: modelRoster, actions: modelActions, run: identityRun, withEfforts: !status || !!bot.model,
        }))),
      !status && pending ? h('div', { className: 'bt-execution-status', role: 'status' }, t('Saving…')) : null,
      problem ? h('div', { className: 'bt-execution-status', role: 'alert' }, t(problem)) : null,
      status ? h(ExecutionStatus, { status, actions }) : null));
}

function selectionLabel(roster, ref) {
  if (!ref) return t('No model selected');
  const row = roster.models.find(model => model.ref === ref);
  if (!row) return t('Model unavailable');
  const name = row.id === 'default' && isLocalRoute(ref) ? t('CLI default') : row.name;
  return [row.providerName, name].filter(Boolean).join(' · ');
}

function effortLabel(roster, model, effort) {
  if (effort === null) return t('Default');
  if (effort === undefined) return t('Not set');
  return t(roster.models.find(row => row.ref === model)?.reasoning?.efforts.find(level => level.id === effort)?.name ?? effort);
}

export function ExecutionStatus({ status, actions }) {
  const { phase, draft, view } = status;
  const problem = {
    conflict: 'Bot settings changed before this draft could be saved.',
    uncertain: 'Could not confirm the Bot settings save.',
    'read-error': 'Could not read Bot settings.',
    refused: 'Could not save Bot settings.',
  }[phase];
  if (!problem) return null;
  const roster = status.draftRoster ?? view?.roster;
  const candidate = draft && roster && (Object.hasOwn(draft, 'effort')
    ? `${selectionLabel(roster, draft.expectedModel)} · ${effortLabel(roster, draft.expectedModel, draft.effort)}`
    : selectionLabel(roster, draft.model));
  const currentModel = view && modelRef(view.bot);
  return h('div', { className: 'bt-execution-status' },
    h('div', { role: 'alert' }, t(problem)),
    candidate ? h('div', null, t('Your draft: {selection}', { selection: candidate })) : null,
    phase === 'conflict' && view && !status.currentUnavailable ? h('div', null, t('Current settings: {selection}', {
      selection: `${selectionLabel(view.roster, currentModel)} · ${effortLabel(view.roster, currentModel, view.bot.effort)}`,
    })) : null,
    h('div', { className: 'bt-execution-actions' },
      phase === 'uncertain' || phase === 'read-error' || (phase === 'conflict' && status.currentUnavailable)
        ? softButton('Retry', actions.retry) : null,
      phase === 'conflict' && status.canSaveDraft ? softButton('Save draft', actions.retry) : null,
      phase === 'conflict' ? softButton('Discard draft', actions.discard) : null));
}

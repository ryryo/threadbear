// One adapter per owner lease. The profile renderer serializes all profile and
// execution writes through the same queue. A refresh is not a write receipt.
const path = '/api/execution-settings';
const routeOf = ref => ref?.split('/')[0];

export function canPickExecutionModel(bot, roster, model) {
  if (typeof model !== 'string') return false;
  const route = routeOf(bot.model);
  return (route !== undefined ? routeOf(model) === route : bot.canChooseFirstModel && !model.startsWith('local-')) &&
    roster.models.some(row => row.ref === model);
}

function commandAt(draft, view) {
  const { bot, roster } = view;
  const base = { expectedRevision: bot.revision, generation: roster.generation };
  if (Object.hasOwn(draft, 'effort')) {
    const model = roster.models.find(row => row.ref === draft.expectedModel);
    if (bot.model !== draft.expectedModel || !model ||
        (draft.effort !== null && !model.reasoning?.efforts.some(level => level.id === draft.effort))) return undefined;
    return { ...base, effort: draft.effort, expectedModel: draft.expectedModel };
  }
  if (draft.changeEngine || !canPickExecutionModel(bot, roster, draft.model)) return undefined;
  return { ...base, model: draft.model };
}

export function profileExecution({ botId, request, reloadProfile, publish, operationId = () => crypto.randomUUID() }) {
  let state = { phase: 'loading' };
  let operation;
  let profileRevision;
  const show = patch => { state = { ...state, ...patch }; publish(state); };
  const current = () => state.view;
  const parse = result => {
    const { bot, roster } = result ?? {};
    if (bot?.id !== botId || typeof bot.name !== 'string' || !Number.isSafeInteger(bot.revision) ||
        typeof roster?.generation !== 'string' || !Array.isArray(roster.models)) throw new Error('Invalid execution settings.');
    return { bot, roster };
  };
  async function read() {
    if (state.phase === 'unsupported' || state.phase === 'saving') return;
    try {
      const view = parse(await request(path, 'GET'));
      if (state.view && view.bot.revision < state.view.bot.revision) throw new Error('Stale execution settings.');
      if (state.phase === 'conflict') show({ view, currentUnavailable: false, canSaveDraft: !!commandAt(state.draft, view) });
      else show({ view, ...(state.phase !== 'uncertain' && { phase: 'ready' }) });
    } catch (error) {
      if (state.phase === 'conflict') show({ currentUnavailable: true, canSaveDraft: false });
      else if (state.phase !== 'uncertain') show({ phase: error?.status === 404 && !state.view ? 'unsupported' : 'read-error' });
    }
  }
  async function syncProfile() {
    if (profileRevision === undefined) return;
    await reloadProfile(profileRevision);
    profileRevision = undefined;
  }
  async function submit() {
    const payload = operation;
    const wasUncertain = state.phase === 'uncertain';
    show({ phase: 'saving', draft: state.draft ?? payload, draftRoster: state.draftRoster ?? state.view?.roster, currentUnavailable: false, canSaveDraft: false });
    let view;
    try {
      const result = await request(path, 'PATCH', payload);
      if (result?.operationId !== payload.operationId) throw new Error('Missing execution settings receipt.');
      view = parse(result);
      if (view.bot.revision < (state.view?.bot.revision ?? 0)) throw new Error('Stale execution settings receipt.');
    } catch (error) {
      if (error?.status === 409) {
        operation = undefined;
        show({ phase: 'conflict', currentUnavailable: true });
        await read();
      } else if (!wasUncertain && [400, 403, 422].includes(error?.status)) {
        operation = undefined;
        show({ phase: 'refused', draft: undefined, draftRoster: undefined });
      } else show({ phase: 'uncertain' });
      return false;
    }
    operation = undefined;
    profileRevision = view.bot.revision;
    // Do not bump the profile CAS on top of a stale profile body. A retry here
    // fetches the profile only; the acknowledged settings command is finished.
    try { await syncProfile(); }
    catch { /* beforeProfileWrite will retry the read */ }
    show({ phase: 'ready', view, draft: undefined, draftRoster: undefined });
    return true;
  }
  return {
    read,
    current,
    profileChanged(profile) {
      if (state.view?.bot.revision === profile.revision - 1 &&
          (state.phase === 'ready' || state.phase === 'refused')) {
        show({ view: { ...state.view, bot: { ...state.view.bot, revision: profile.revision, name: profile.name } } });
      }
    },
    async beforeProfileWrite() {
      if (state.phase === 'uncertain') throw new Error('Check the previous Bot settings save before editing the profile.');
      await syncProfile();
    },
    async save(command) {
      if (!state.view || !['ready', 'refused', 'read-error'].includes(state.phase)) return false;
      if (!Object.hasOwn(command, 'effort') && (command.changeEngine || !canPickExecutionModel(state.view.bot, state.view.roster, command.model))) return false;
      const { expectedRevision, generation } = command;
      // Send only the agreed command union, not arbitrary UI fields or a Bot ID.
      const change = Object.hasOwn(command, 'effort')
        ? { effort: command.effort, expectedModel: command.expectedModel }
        : { model: command.model };
      operation = { ...change, expectedRevision, generation, operationId: operationId() };
      return submit();
    },
    async retry() {
      if (state.phase === 'uncertain') return submit();
      if (state.phase === 'conflict' && state.canSaveDraft) {
        const command = commandAt(state.draft, state.view);
        if (!command) return false;
        operation = { ...command, operationId: operationId() };
        return submit();
      }
      if (state.phase === 'conflict' || state.phase === 'read-error') await read();
      return false;
    },
    discard() {
      if (state.phase === 'conflict') show({ phase: state.currentUnavailable ? 'read-error' : 'ready', draft: undefined, draftRoster: undefined });
    },
  };
}

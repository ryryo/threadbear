import { createElement as h, useEffect, useMemo, useRef, useState } from 'react';
import { BotProfileCards, Card } from './profile-cards.mjs';
import { profileActions } from './profile-actions.mjs';
import { MemoryDialog } from './memory-dialog.mjs';
import { BotExecutionCards, ExecutionStatus } from './settings-port/settings-port.mjs';
import { profileExecution } from './settings-port/profile-execution.mjs';

export function ProfilePanel({ initial, callOwner, memory, library, appearance, t, executionRequest, readProfile }) {
  const [bot, setBot] = useState(initial);
  const [error, setError] = useState(null);
  const [pending, setPending] = useState(0);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const current = useRef(initial);
  const saves = useRef(new Set());
  const queue = useRef(Promise.resolve());
  const [settings, setSettings] = useState({ phase: 'loading' });
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const { actions, execution, executionActions } = useMemo(() => {
    const acceptProfile = profile => {
      if (!alive.current || current.current.id !== profile.id || current.current.revision > profile.revision) return;
      current.current = profile;
      setBot(profile);
    };
    const enqueue = (work, saving = false) => {
      if (saving) setPending(value => value + 1);
      const task = queue.current.then(() => {
        if (!alive.current) return false;
        if (saving) setError(null);
        return work();
      });
      queue.current = task.then(() => {}, () => {});
      if (!saving) return task;
      saves.current.add(task);
      return task.finally(() => {
        saves.current.delete(task);
        if (alive.current) setPending(value => value - 1);
      });
    };
    const execution = executionRequest && profileExecution({
      botId: initial.id, request: executionRequest,
      async reloadProfile(minimumRevision) {
        const profile = await readProfile();
        if (profile?.id !== initial.id || !Number.isSafeInteger(profile.revision) || profile.revision < minimumRevision) {
          throw new Error('Could not reload the Bot profile.');
        }
        acceptProfile(profile);
      },
      publish: next => { if (alive.current) setSettings(next); },
    });
    const refresh = execution && (() => enqueue(execution.read));
    let retry;
    const executionActions = execution && {
      save: command => enqueue(() => execution.save(command), true),
      current: execution.current, refreshModels: refresh, agentModels: refresh, refreshAgents: refresh,
      retry: () => (retry ??= enqueue(execution.retry, true).finally(() => { retry = undefined; })),
      discard: () => { if (!retry) execution.discard(); },
    };
    const edits = profileActions({
      visibleProfile: () => current.current,
      appearance,
      callOwner,
      enqueue: work => enqueue(async () => {
        // profileActions must read visibleProfile only after execution reloads it.
        try { await execution?.beforeProfileWrite(); }
        catch (error) { setError(error); return false; }
        return work();
      }, true),
      acceptProfile: profile => { acceptProfile(profile); execution?.profileChanged(profile); },
      report: setError,
    });
    const navigation = memory && {
      memoryView: memory.memoryView,
      async openMemory(botId) {
        try {
          // Focusing Manage can blur an edited profile field first.
          if ((await Promise.all(saves.current)).includes(false)) return;
          if (memory.memoryAsk) setMemoryOpen(true);
          else await memory.openMemory(botId);
        } catch (error) {
          setError(error);
        }
      },
    };
    return { actions: { ...edits, ...navigation, ...library }, execution, executionActions };
  }, [appearance, callOwner, memory, library, initial.id, executionRequest, readProfile]);
  useEffect(() => { void executionActions?.refreshModels(); }, [executionActions]);
  const cards = settings.view;
  const executionCards = cards ? h(BotExecutionCards, {
    key: cards.bot.id, bot: cards.bot, roster: cards.roster, actions: executionActions, Card,
    status: settings,
  }) : execution && settings.phase === 'read-error'
    ? h(Card, null, h(ExecutionStatus, { status: settings, actions: executionActions })) : null;
  return h('main', null,
    h(BotProfileCards, { bot, actions, appearance, execution: executionCards, t, run: result => result.catch(setError) }),
    memoryOpen ? h(MemoryDialog, { owner: bot, actions: {
      memoryView: memory.dialogView, memoryAsk: memory.memoryAsk, memoryHistory: memory.memoryHistory,
      memoryChange: memory.memoryChange, memoryMove: memory.memoryMove, closeMemory: () => setMemoryOpen(false),
    } }) : null,
    pending > 0 ? h('p', { role: 'status' }, t('Saving…')) : null,
    error ? h('p', { role: 'alert' }, t(error.message)) : null);
}

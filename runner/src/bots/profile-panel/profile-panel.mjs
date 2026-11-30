import { createElement as h, useMemo, useRef, useState } from 'react';
import { BotProfileCards } from './profile-cards.mjs';
import { profileActions } from './profile-actions.mjs';
import { MemoryDialog } from './memory-dialog.mjs';

export function ProfilePanel({ initial, initialExecution, saveExecution, callOwner, memory, library, appearance, t }) {
  const [bot, setBot] = useState(initial);
  const [execution, setExecution] = useState(initialExecution);
  const [error, setError] = useState(null);
  const [pending, setPending] = useState(0);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const current = useRef(initial);
  const executionView = useRef(initialExecution);
  const saves = useRef(new Set());
  const queue = useRef(Promise.resolve());
  const actions = useMemo(() => {
    const enqueue = work => {
      setPending(value => value + 1);
      const save = queue.current.then(() => { setError(null); return work(); });
      queue.current = save.then(() => {}, () => {});
      saves.current.add(save);
      return save.finally(() => {
        saves.current.delete(save);
        setPending(value => value - 1);
      });
    };
    const acceptProfile = profile => {
      current.current = profile;
      setBot(profile);
    };
    const edits = profileActions({ visibleProfile: () => current.current, appearance,
      callOwner, enqueue, acceptProfile, report: setError });
    const chooseExecution = choice => enqueue(async () => {
      const { generation, model } = executionView.current;
      try {
        const saved = await saveExecution({ expectedRevision: current.current.revision, generation, model, ...choice });
        acceptProfile(saved.bot);
        executionView.current = saved.execution;
        setExecution(saved.execution);
        return true;
      } catch (failure) {
        setError(failure);
        return false;
      }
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
    return { ...edits, chooseExecution, ...navigation, ...library };
  }, [appearance, callOwner, memory, library, saveExecution]);
  return h('main', null,
    h(BotProfileCards, { bot, execution, pending: pending > 0, actions, appearance, t, run: result => result.catch(setError) }),
    memoryOpen ? h(MemoryDialog, { key: bot.id, owner: bot, actions: {
      memoryView: memory.dialogView, memoryAsk: memory.memoryAsk, memoryHistory: memory.memoryHistory, memoryChange: memory.memoryChange,
      openNativeMemory: () => memory.openMemory(bot.id).catch(setError), closeMemory: () => setMemoryOpen(false),
    } }) : null,
    pending > 0 ? h('p', { role: 'status' }, t('Saving…')) : null,
    error ? h('p', { role: 'alert' }, error.message) : null);
}

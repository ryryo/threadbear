import { createElement as h, useCallback, useState } from 'react';
import { MemoryDialog } from '../memory-dialog.mjs';
import { GroupSettingsPanel, groupSettingsText } from './group-settings.mjs';

// Mount once per Group lease. The caller binds request and memoryActions to it.
export function GroupSettingsHost({ initial, request, memoryActions, language }) {
  const id = initial.room.id;
  const [name, setName] = useState(initial.room.name);
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryRefresh, setMemoryRefresh] = useState(0);
  const t = groupSettingsText(language);

  async function save({ expectedRevision, changes }) {
    const body = { expectedRevision, changes, operationId: crypto.randomUUID() };
    const post = () => request('/api/group-settings/save', 'POST', body);
    let result;
    try { result = await post(); }
    catch (error) {
      if (!(error instanceof TypeError) || error.status !== undefined) throw error;
      // A lost reply can follow a committed write. Only replay the same receipt.
      result = await post();
    }
    const room = result?.snapshot?.room;
    if (room?.id === id && Number.isSafeInteger(room.revision) &&
        (result.status === 'saved' && room.revision > expectedRevision ||
         result.status === 'rejected' && room.revision >= expectedRevision)) setName(room.name);
    return result; // The form publishes a saved or rejected snapshot and handles uncertain outcomes.
  }
  const memoryCount = useCallback(async () => {
    const { count } = await request('/api/group-settings/memory-count', 'POST', {});
    return count;
  }, [request]);
  function closeMemory() {
    setMemoryOpen(false);
    setMemoryRefresh(value => value + 1);
  }

  return h('div', null,
    h('div', { hidden: memoryOpen }, h(GroupSettingsPanel, {
      initial, language, t, memoryRefresh,
      permissionNote: t('Shared permissions are not available here.'),
      actions: { save, editMembership: false,
        ...(memoryActions && { memoryCount, openMemory: () => setMemoryOpen(true) }) },
    })),
    memoryOpen ? h(MemoryDialog, { owner: { id, name, group: true }, actions: { ...memoryActions, closeMemory } }) : null);
}

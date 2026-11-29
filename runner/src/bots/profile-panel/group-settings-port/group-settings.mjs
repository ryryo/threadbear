// Modified from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a:
// group-settings.js, bot-settings.js and memory-panel.js, connected to a scoped Threadbear owner adapter.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0; see third_party/dsbot/LICENSE and NOTICE.
import { createElement as h, useEffect, useRef, useState } from 'react';
import { PlusIcon, ChevronRightIcon, MemoryIcon } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/icons.js';
import { BotAvatar, BotMark, RoomAvatar } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/mark.js';
import { Segmented } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/motion.js';
import { JA } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/locales/ja.js';
import { Card, Row } from '../profile-cards.mjs';
import { GroupFolderMenu } from './folder-menu.mjs';
export { GROUP_SETTINGS_CSS } from './styles.mjs';

const extraJa = {
  'This Runner requires a group admin.': 'この Runner ではグループに管理者が必要です。',
  'Working folder settings are not available here.': 'ここでは作業フォルダを変更できません。',
  'Adding or removing members is not available here.': 'ここではメンバーを追加・削除できません。',
  'Shared permissions are not available here.': 'ここではグループ共通の権限を設定できません。',
  'Working folder: {folder}': '作業フォルダ: {folder}',
  'Current folder unavailable': '現在のフォルダを表示できません',
  'Opening…': '開いています…',
  'Could not read the working folders.': '作業フォルダを読み込めませんでした。',
  'Could not read the memory count.': '覚書の件数を読み込めませんでした。',
  'Could not open this view.': '画面を開けませんでした。',
  'Could not save group settings.': 'グループ設定を保存できませんでした。',
  'The result could not be confirmed. Reopen group settings to check what was saved.': '保存結果を確認できませんでした。グループ設定を開き直して保存内容を確認してください。',
};
export function groupSettingsText(language = 'en') {
  return (key, fields = {}) => (language === 'ja' ? extraJa[key] ?? JA[key] ?? key : key)
    .replace(/\{(\w+)\}/g, (slot, field) => fields[field] ?? slot);
}

export const ROOM_MODES = [
  ['admin', 'Admin leads', 'Plain messages go to the admin, who calls others with @Name.'],
  ['everyone', 'Everyone', 'Every member answers in turn, admin first.'],
];
const botIn = (room, roster) => room.admin != null && room.members.includes(room.admin) && Object.hasOwn(roster.byId, room.admin)
  ? roster.byId[room.admin] : undefined;
export const shownMode = (room, roster) => botIn(room, roster) ? room.mode : 'everyone';

// Settings save on blur or single-line Enter. Escape restores the saved value.
// Keep a draft on refusal, and do not let a late save erase a newer edit.
function InlineText({ label, value, placeholder, maxLength, multiline, onSave, readOnly, pending }) {
  const [draft, setDraft] = useState(null);
  const field = useRef(null);
  const edit = useRef({ version: 0, submitted: -1, draft: null });
  function change(next) {
    edit.current.version++;
    edit.current.draft = next;
    setDraft(next);
  }
  async function commit() {
    const { version, submitted, draft: typed } = edit.current;
    if (readOnly || typed === null || version === submitted) return;
    const next = typed.trim();
    // Even a return to the old value is an edit if another value is already on its way.
    if (!pending && next === (value ?? '')) { change(null); return; }
    edit.current.submitted = version;
    const ok = await onSave(next);
    if (edit.current.submitted === version) edit.current.submitted = -1;
    if (ok && edit.current.version === version) change(null);
  }
  return h(multiline ? 'textarea' : 'input', {
    ref: field, className: multiline ? 'bt-bs-input bt-bs-area' : 'bt-bs-input', value: draft ?? value ?? '', placeholder, maxLength,
    'aria-label': label, title: label, 'aria-busy': pending || undefined, readOnly, spellCheck: false,
    onChange: event => change(event.target.value), onBlur: commit,
    onKeyDown: event => {
      if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation(); event.nativeEvent?.stopPropagation?.();
        change(null);
        event.currentTarget.blur();
      }
      if (event.key === 'Enter' && !multiline) event.currentTarget.blur();
    },
  });
}

function SwitchRow({ label, hint, on, disabled, onChange }) {
  return h('div', { className: 'bt-set-row bt-bs-row' },
    h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, label), h('span', { className: 'bt-set-hint' }, hint)),
    h('button', { type: 'button', role: 'switch', className: 'bt-switch', 'aria-checked': on, 'aria-label': label, title: hint, disabled, onClick: () => { if (!disabled) return onChange(!on); } },
      h('span', { className: 'bt-switch-knob', 'aria-hidden': true })));
}

// The original shared preset row takes a catalog. An owner bridge must supply only
// supported shared presets, not fabricate them from Threadbear's permission ceiling.
function GroupPermission({ room, catalog, update, disabled, t }) {
  if (!catalog?.options?.length) return null;
  const shared = room.permission != null;
  const initial = catalog.options.some(option => option.value === catalog.defaultPreset) ? catalog.defaultPreset : catalog.options[0].value;
  return h(Card, { title: t('Permissions') },
    h(SwitchRow, {
      label: t('Same for every member'), hint: t("Replaces each member's own permissions in this group."), on: shared, disabled,
      onChange: on => update(on ? initial : null),
    }),
    shared ? h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-gs-perm bt-veil' },
      h(Segmented, { label: t('Permissions'), value: room.permission }, catalog.options.map(option => h('button', {
        key: option.value, type: 'button', title: option.description ?? option.name, disabled,
        'aria-pressed': option.value === room.permission,
        className: option.value === 'danger-full-access' ? 'bt-perm-danger' : undefined,
        onClick: () => { if (!disabled && option.value !== room.permission) return update(option.value); },
      }, option.name)))) : null);
}

// DS-Bot places this MemoryRow in Group Details, not in GroupSettingsForm.
// Threadbear also mounts it in settings; it opens the existing scoped Group dialog.
export function GroupMemoryRow({ room, memoryCount, open, busy, refresh, t }) {
  const [count, setCount] = useState(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!memoryCount) return;
    let current = true;
    setFailed(false);
    void Promise.resolve().then(() => { if (current) return memoryCount(); }).then(value => {
      if (!current) return;
      if (Number.isSafeInteger(value) && value >= 0) setCount(value);
      else setFailed(true);
    }, () => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [room.id, memoryCount, refresh]);
  const label = failed ? t('Could not read the memory count.') : count === null ? t('Loading…') : count === 0 ? t('Nothing saved yet') : count === 1 ? t('1 entry') : t('{count} entries', { count });
  const manage = t("Manage {name}'s memory", { name: room.name });
  return h('div', null,
    h('div', { className: 'bt-section-title' }, t('Memory')),
    h('button', { type: 'button', className: 'bt-mem-row', 'aria-label': manage, title: manage, onClick: open, disabled: busy, 'aria-busy': busy || undefined },
      h(MemoryIcon), h('span', { className: 'bt-mem-row-copy' }, memoryCount ? label : null),
      h('span', { className: 'bt-mem-row-go' }, t('Manage'), h(ChevronRightIcon))));
}

function GroupSettingsForm({ snapshot, actions, update, archive, navigate, busy, unavailable, t, memoryRefresh, permissionNote }) {
  const { room, roster, adminOptional } = snapshot;
  const [adding, setAdding] = useState(false);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setConfirming(false), 4000);
    return () => clearTimeout(timer);
  }, [confirming]);
  const members = room.members.flatMap(id => Object.hasOwn(roster.byId, id) ? [roster.byId[id]] : []);
  const outside = roster.bots.filter(bot => !room.members.includes(bot.id));
  const admin = botIn(room, roster);
  const mode = shownMode(room, roster);
  const modeHint = ROOM_MODES.find(([id]) => id === mode)?.[2] ?? '';
  const locked = unavailable || !actions.save || busy.has('archive');
  const disabled = key => locked || busy.has(key);
  const editMembership = actions.editMembership !== false;
  const membersDisabled = !editMembership || disabled('members');
  const membershipNote = t('Adding or removing members is not available here.');
  const minor = (key, label, tip, changes, blocked = false) => h('button', {
    type: 'button', className: 'bt-mini', title: tip, disabled: blocked || disabled(key),
    onClick: () => { if (!blocked && !disabled(key)) return update(key, changes); },
  }, label);
  const deleteTitle = confirming ? t('Delete {name}?', { name: room.name }) : t('Delete group');
  const adminRequired = t('This Runner requires a group admin.');
  return h('div', { className: 'bt-bs bt-group-settings' },
    h('div', { className: 'bt-bs-hero' },
      h(RoomAvatar, { room, roster, size: 64 }),
      h('div', { className: 'bt-bs-who' }, h('span', { className: 'bt-bs-name' }, room.name),
        h('span', { className: 'bt-bs-sub' }, [t('{count} members', { count: room.members.length }), admin ? t('Admin {name}', { name: admin.name }) : t('No admin')].join(' · ')))),
    h(Card, { title: t('Profile') },
      h(Row, { label: t('Name'), hint: t('Leave it empty to name the group after its members.') },
        h(InlineText, { label: t('Group name'), value: room.named ? room.name : '', placeholder: t('Name after members'), maxLength: 60,
          readOnly: locked, pending: busy.has('name'), onSave: name => update('name', { name }, true) })),
      h(Row, { label: t('Notice'), hint: t('Every member reads it before speaking in this group.'), stack: true },
        h(InlineText, { label: t('Group notice'), value: room.notice, multiline: true, maxLength: 2000, placeholder: t('Shared instructions every member reads before speaking…'),
          readOnly: locked, pending: busy.has('notice'), onSave: notice => update('notice', { notice }, true) }))),
    h(Card, { title: t('Who answers') },
      h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
        h(Segmented, { label: t('Who answers'), value: mode }, ROOM_MODES.map(([id, label, hint]) => h('button', {
          key: id, type: 'button', 'aria-pressed': mode === id, disabled: disabled('mode') || (id === 'admin' && !admin),
          title: id === 'admin' && !admin ? t('Choose an admin first') : t(hint),
          onClick: () => { if (!disabled('mode') && mode !== id && (id !== 'admin' || admin)) return update('mode', { mode: id }); },
        }, t(label)))),
        h('span', { key: mode, className: 'bt-set-hint bt-veil' }, `${t(modeHint)} ${t('@mentions always pick who answers.')}`))),
    snapshot.nativeFolder !== true && h(Card, { title: t('Working folder') },
      h('div', { className: 'bt-set-row bt-bs-row' },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Folder')),
          !actions.folders ? h('span', { className: 'bt-set-hint' }, t('Working folder settings are not available here.')) : null),
        h(GroupFolderMenu, { saved: room.folder, folders: actions.folders, t, disabled: disabled('folder') || !actions.folders,
          onPick: folderRef => update('folder', { folderRef }) }))),
    permissionNote ? h(Card, { title: t('Permissions') },
      h('div', { className: 'bt-set-row bt-bs-row' }, h('span', { className: 'bt-set-hint' }, permissionNote)))
      : h(GroupPermission, { room, catalog: roster.permissions, t, disabled: disabled('permission'), update: permission => update('permission', { permission }) }),
    h(Card, { title: t('Members · {count}', { count: members.length }) },
      members.map(member => {
        const leads = admin?.id === member.id;
        const open = t("Open {name}'s chat", { name: member.name });
        const remove = t('Remove {name} from the group', { name: member.name });
        return h('div', { key: member.id, className: 'bt-set-row bt-bs-row bt-gs-member' },
          h('button', { type: 'button', className: 'bt-gs-who', title: open, 'aria-label': open, disabled: !actions.openMember || busy.has('navigation') || unavailable,
            onClick: () => navigate(() => actions.openMember(member.id)) },
            h(BotAvatar, { bot: member, size: 26, main: roster.mainBotIds?.includes(member.id), admin: leads, live: false }),
            h('span', { className: 'bt-row-title' }, member.name), leads ? h('span', { className: 'bt-tag' }, t('Admin')) : null),
          leads
            ? minor('admin', t('Unset'), adminOptional === true ? t('Leave the group without an admin') : adminRequired, { admin: null }, adminOptional !== true)
            : minor('admin', t('Make admin'), t('Make admin'), { admin: member.id }),
          members.length > 2 ? h('button', { type: 'button', className: 'bt-x', 'aria-label': remove,
            title: !editMembership ? membershipNote : leads && adminOptional !== true ? adminRequired : t('Remove from group'),
            disabled: membersDisabled || (leads && adminOptional !== true),
            onClick: () => { if (!membersDisabled && (!leads || adminOptional === true)) return update('members', { remove: [member.id] }); },
          }, '×') : null);
      }),
      adding && editMembership
        ? [...outside.map(bot => h('button', { key: bot.id, type: 'button', className: 'bt-set-row bt-bs-row bt-gs-pick', title: t('Add'), disabled: membersDisabled,
            onClick: () => { if (!membersDisabled) { setAdding(false); return update('members', { add: [bot.id] }); } } },
          h(BotMark, { bot, size: 22 }), h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, bot.name)), h('span', { className: 'bt-set-hint' }, t('Add')))),
          h('button', { key: 'cancel', type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', title: t('Cancel'), onClick: () => setAdding(false) }, t('Cancel'))]
        : outside.length > 0 ? h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', title: editMembership ? t('Add member') : membershipNote,
          disabled: membersDisabled, onClick: () => { if (!membersDisabled) setAdding(true); } }, h(PlusIcon), t('Add member')) : null,
      h('div', { className: 'bt-set-row bt-gs-note' }, h('span', { className: 'bt-set-hint' },
        members.length < 2 && editMembership ? t('Add a Bot first: a group chat needs at least two.') : admin
          ? t('{name} leads this group: it can call members with @Name, change the group, and post here.', { name: admin.name })
          : t('No admin yet. An admin can call members with @Name, change the group, and post here.')), admin && adminOptional !== true
            ? h('span', { className: 'bt-set-hint' }, adminRequired) : null,
        !editMembership ? h('span', { className: 'bt-set-hint' }, membershipNote) : null)),
    h(Card, { title: t('Sidebar') },
      h(SwitchRow, { label: t('Pin'), hint: t('Kept above the other chats.'), on: room.pinned === true, disabled: disabled('pinned'), onChange: pinned => update('pinned', { pinned }) }),
      h(SwitchRow, { label: t('Hide from sidebar'), hint: t('Search still finds it.'), on: room.hidden === true, disabled: disabled('hidden'), onChange: hidden => update('hidden', { hidden }) })),
    roster.memory !== false && actions.openMemory ? h(GroupMemoryRow, { room, memoryCount: actions.memoryCount, t, refresh: memoryRefresh,
      busy: busy.has('navigation') || unavailable, open: () => navigate(actions.openMemory) }) : null,
    actions.archive ? h(Card, { title: t('Manage') },
      h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-bs-danger', title: deleteTitle, 'data-confirm': confirming || undefined, disabled: disabled('archive'),
        onClick: () => { if (!disabled('archive')) { if (!confirming) setConfirming(true); else return archive(); } } },
        h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, deleteTitle),
          h('span', { className: 'bt-set-hint' }, confirming ? t('Click again to delete. Its history is archived.') : t('Removes the group chat. Its members stay on the team.'))),
        h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))) : null);
}

// One instance per lease. Only owner responses, not request patches, publish
// saved UI. Serialize blur followed by click; stop queued edits on a refusal so a
// refreshed revision is used only on a new, explicit user submission.
export function GroupSettingsPanel({ initial, actions, language, t = groupSettingsText(language), memoryRefresh, permissionNote }) {
  const [snapshot, setSnapshot] = useState(initial);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(new Set());
  const [unavailable, setUnavailable] = useState(false);
  const [state] = useState(() => ({ current: initial, epoch: 0, batch: 0, blocked: false, pending: new Map(), tail: Promise.resolve(true) }));
  useEffect(() => () => { state.epoch++; }, [state]);
  function mark(key, delta) {
    const count = (state.pending.get(key) ?? 0) + delta;
    if (count > 0) state.pending.set(key, count);
    else state.pending.delete(key);
    setBusy(new Set(state.pending.keys()));
  }
  function schedule(key, write, multiple = false) {
    if (state.blocked || state.pending.has('archive') || (!multiple && state.pending.has(key))) return Promise.resolve(false);
    mark(key, 1);
    const { epoch, batch } = state;
    const publish = (candidate, saved) => {
      const now = state.current.room;
      if (candidate?.room?.id !== now.id || !Number.isSafeInteger(candidate.room.revision) ||
          candidate.room.revision < now.revision || (saved && candidate.room.revision === now.revision)) return false;
      state.current = candidate;
      setSnapshot(candidate);
      return true;
    };
    const task = state.tail.then(async () => {
      if (epoch !== state.epoch || batch !== state.batch) return false;
      setError('');
      try {
        const result = await write(state.current.room.revision);
        if (epoch !== state.epoch) return false;
        if (key === 'archive' && result?.status === 'archived') {
          state.blocked = true;
          setUnavailable(true);
          return true;
        }
        if (key !== 'archive' && result?.status === 'saved' && publish(result.snapshot, true)) return true;
        if (result?.status === 'rejected') {
          if (result.snapshot) publish(result.snapshot, false);
          setError(result.message || t('Could not save group settings.'));
        } else {
          state.blocked = true;
          setUnavailable(true);
          setError(t('The result could not be confirmed. Reopen group settings to check what was saved.'));
        }
      } catch {
        if (epoch !== state.epoch) return false;
        state.blocked = true;
        setUnavailable(true);
        setError(t('The result could not be confirmed. Reopen group settings to check what was saved.'));
      }
      state.batch++;
      return false;
    }).finally(() => { if (epoch === state.epoch) mark(key, -1); });
    state.tail = task;
    return task;
  }
  const update = (key, changes, multiple) => actions.save
    ? schedule(key, expectedRevision => actions.save({ expectedRevision, changes }), multiple)
    : Promise.resolve(false);
  const archive = async () => {
    const epoch = state.epoch;
    if (!actions.archive || !await schedule('archive', expectedRevision => actions.archive({ expectedRevision })) || epoch !== state.epoch) return;
    try { await actions.onArchived?.(); }
    catch { if (epoch === state.epoch) setError(t('Could not open this view.')); }
  };
  async function navigate(open) {
    if (state.blocked || state.pending.has('archive') || state.pending.has('navigation')) return;
    const { epoch } = state;
    const waiting = [...state.pending.keys()].some(key => key !== 'navigation');
    mark('navigation', 1);
    try {
      if (waiting && !await state.tail) return;
      if (epoch === state.epoch && !state.blocked && !state.pending.has('archive')) await open();
    } catch { if (epoch === state.epoch) setError(t('Could not open this view.')); }
    finally { if (epoch === state.epoch) mark('navigation', -1); }
  }
  return h('main', null,
    error ? h('div', { className: 'bt-gs-error bt-error', role: 'alert' }, error) : null,
    busy.size ? h('div', { className: 'bt-gs-status', role: 'status' }, t(busy.size === 1 && busy.has('navigation') ? 'Opening…' : 'Saving…')) : null,
    h(GroupSettingsForm, { snapshot, actions, update, archive, navigate, busy, unavailable, t, memoryRefresh, permissionNote }));
}

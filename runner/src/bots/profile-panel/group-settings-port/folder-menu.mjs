// Modified from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a folder-menu.js.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0; see third_party/dsbot/LICENSE and NOTICE.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CheckIcon } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/icons.js';
import { Caret, useAnchoredMenu } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/model-menu.js';

// Display guard, not authorization. The owner must project these fields before
// any data crosses the lease and recheck the reference when the user selects it.
const refFormat = /^[A-Za-z0-9_-]{1,128}$/;
const unsafeLabel = /[\\/:\u0000-\u001f\u007f]/;
function safeFolder(entry) {
  if (typeof entry?.ref !== 'string' || !refFormat.test(entry.ref) || typeof entry.label !== 'string' ||
      !entry.label.trim() || entry.label.length > 160 || unsafeLabel.test(entry.label)) return null;
  return { ref: entry.ref, label: entry.label };
}

const Tick = ({ on }) => h('span', { className: 'bt-model-tick', 'aria-hidden': true }, on ? h(CheckIcon) : null);

// Same trigger, anchored menu, checked choice and default row as DS-Bot, with
// only the existing owner-approved choices. No paths or filesystem traversal.
export function GroupFolderMenu({ saved, folders, onPick, disabled, t }) {
  const { isOpen, shownPlace, leaving, button, menu, open, close } = useAnchoredMenu();
  const request = useRef(0);
  const [options, setOptions] = useState([]);
  const [reading, setReading] = useState(false);
  const [problem, setProblem] = useState('');
  useEffect(() => () => { request.current++; }, []);
  const current = safeFolder(saved);
  const fallback = t("Each Bot's own folder");
  const isDefault = saved === null;
  const shown = current?.label ?? (isDefault ? fallback : t('Current folder unavailable'));
  const title = t('Working folder: {folder}', { folder: shown });
  function toggle() {
    if (disabled) return;
    if (isOpen) { close(); return; }
    const read = ++request.current;
    setOptions([]);
    setProblem('');
    setReading(true);
    open();
    void Promise.resolve().then(() => { if (read === request.current) return folders(); }).then(rows => {
      if (read !== request.current) return;
      if (!Array.isArray(rows)) { setProblem(t('Could not read the working folders.')); return; }
      const known = new Map();
      for (const row of rows) {
        const choice = safeFolder(row);
        if (choice && !known.has(choice.ref)) known.set(choice.ref, choice);
      }
      setOptions([...known.values()]);
    }, () => { if (read === request.current) setProblem(t('Could not read the working folders.')); }).finally(() => {
      if (read === request.current) setReading(false);
    });
  }
  const rows = current && !options.some(row => row.ref === current.ref) ? [current, ...options] : options;
  function choose(ref) {
    if (!isOpen || leaving || disabled) return;
    close();
    if (ref === null ? !isDefault : ref !== current?.ref) return onPick(ref);
  }
  const inactive = !isOpen || leaving || disabled;
  return h(Fragment, null,
    h('button', { ref: button, type: 'button', className: 'bt-model-trigger', disabled, 'aria-haspopup': 'menu', 'aria-expanded': isOpen,
      'aria-label': title, title, onClick: toggle },
      h('span', { className: 'bt-model-copy' }, h('span', { className: 'bt-model-name' }, shown)), h(Caret)),
    shownPlace ? createPortal(h('div', { ref: menu, className: `bt-menu bt-model-menu bt-folder-menu${shownPlace.bottom !== undefined ? ' bt-menu-up' : ''}`,
      role: 'menu', 'aria-label': t('Working folder'), style: shownPlace, 'data-leaving': leaving || undefined, 'aria-hidden': leaving || undefined },
      h('div', { className: 'bt-folder-view' },
        h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': isDefault, title: fallback, disabled: inactive, onClick: () => choose(null) },
          h('span', { className: 'bt-menu-label' }, fallback), h(Tick, { on: isDefault })),
        rows.length > 0 ? h('div', { className: 'bt-model-group', role: 'presentation' }, t('Folders')) : null,
        rows.map(row => h('button', { key: row.ref, type: 'button', role: 'menuitemradio', 'aria-checked': row.ref === current?.ref, title: row.label,
          disabled: inactive, onClick: () => choose(row.ref) }, h('span', { className: 'bt-menu-label' }, row.label), h(Tick, { on: row.ref === current?.ref }))),
        reading ? h('div', { className: 'bt-model-none', role: 'status' }, t('Loading…')) : null,
        problem ? h('div', { className: 'bt-folder-error', role: 'alert' }, problem) : null)), document.body) : null);
}

// Adapted from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a, ds-bot/src/client/paste-card.js.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
// Threadbear: only the NewChat card, folding rule, and applicable styles are needed here.
import { createElement as h } from 'react'
import { TextIcon } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/icons.js'
import { t } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js'

// Longer than this and the paste folds. It is where the transcript starts folding a
// message, so "long" means the same in the box and in the chat.
export const PASTE_LIMIT = 1500
// The kept text of a paste that is long enough to fold, else null.
export const foldPastedText = text => (typeof text === 'string' && text.length > PASTE_LIMIT ? text : null)

// One pasted text: how long it is, and the two things the user can do with it.
export function PasteCard({ text, onPutBack, onRemove }) {
  return h('div', { className: 'bt-paste-card' },
    h('span', { className: 'bt-paste-icon', 'aria-hidden': true }, h(TextIcon)),
    h('span', { className: 'bt-paste-label' }, t('Pasted text · {count} characters', { count: text.length.toLocaleString() })),
    onPutBack === undefined ? null : h('button', {
      type: 'button', className: 'bt-paste-put', title: t('Put back into the box'), onClick: onPutBack,
    }, t('Put back')),
    h('button', {
      type: 'button', className: 'bt-paste-x', 'aria-label': t('Remove pasted text'), title: t('Remove pasted text'), onClick: onRemove,
    }, '×'))
}

export const NEW_CHAT_PASTE_CSS = `
.bt-paste-dock{box-sizing:border-box;width:calc(100% - var(--dsh-composer-side-clearance,0px) - var(--dsh-composer-side-clearance,0px) - var(--dsh-composer-dock-inset,0px) - var(--dsh-composer-dock-inset,0px));max-width:calc(var(--dsh-composer-card-max-width,748px) - var(--dsh-composer-dock-inset,0px) - var(--dsh-composer-dock-inset,0px));margin:0 auto calc(0px - var(--dsh-composer-stack-gap,8px) + 8px);padding:0 var(--dsh-composer-dock-inset,0px);flex:none;display:flex;flex-direction:column;gap:6px}
.bt-paste-card{box-sizing:border-box;display:flex;align-items:center;gap:8px;min-height:36px;padding:4px 5px 4px 10px;border:.5px solid var(--bt-line-2);border-radius:12px;background:var(--bt-main);color:var(--bt-ink);font:inherit;font-size:13px;line-height:18px}
.bt-paste-icon{flex:none;display:inline-flex;width:16px;height:16px;color:var(--bt-ink-3)}
.bt-paste-label{min-width:0;flex:auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-paste-put{flex:none;border:0;border-radius:8px;background:none;color:var(--bt-accent);font:inherit;font-size:13px;line-height:18px;padding:4px 6px;cursor:pointer}
.bt-paste-put:hover{background:color-mix(in srgb,var(--bt-accent) 10%,transparent)}
.bt-paste-x{position:relative;flex:none;display:grid;place-items:center;width:24px;height:24px;border:0;border-radius:8px;background:none;color:var(--bt-ink-3);font:inherit;font-size:15px;line-height:1;cursor:pointer}
.bt-paste-x::after{content:"";position:absolute;inset:-4px}
.bt-paste-x:hover{background:color-mix(in srgb,var(--bt-ink) 8%,transparent);color:var(--bt-ink)}
`

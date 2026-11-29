// Adapted from DS Bot d104d9ca18d69a35460f14e15dff4d553181433a:
// ds-bot/src/client/memory-panel.js (TidyNote, Entries and undoTidy).
// Copyright 2026 Fei2411 and the DS Bot contributors.
// SPDX-License-Identifier: Apache-2.0
import { createElement as h, Fragment, useLayoutEffect, useRef, useState } from 'react'

// Originally capped by the DS Bot host (memory-tidy.js::ITEMS_SHOWN).
const ITEMS_SHOWN = 20
const englishLine = 'Tidied: {merged} merged, {moved} moved, {retired} archived'
// DS Bot client/locales/ja.js: original summary, Undo and Saving… strings.
const japanese = {
  [englishLine]: '整理完了: {merged} 件統合、{moved} 件移動、{retired} 件アーカイブ',
  Undo: '元に戻す',
  'Saving…': '保存中…',
}
const identity = text => text

function TidyNote({ ownerId, tidy, actions, show, language, hostText }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const flight = useRef(null)
  // Invalidate at commit, not after passive effects. A newly opened panel or
  // a different scope or batch must not receive this instance's completion.
  useLayoutEffect(() => () => { flight.current = null }, [])
  const t = text => language === 'ja' ? japanese[text] ?? text : text
  const { scope, batch, merged, moved, retired } = tidy
  const counts = { merged, moved, retired }
  const line = t(englishLine).replace(/\{(merged|moved|retired)\}/g, (_, key) => counts[key])
  const undo = async (event) => {
    event.preventDefault()
    if (flight.current !== null) return
    const ticket = {}
    flight.current = ticket
    setBusy(true)
    setError(null)
    try {
      let next
      try {
        next = await actions.memoryTidyUndo(ownerId, scope, batch)
      } catch (failure) {
        if (flight.current === ticket) setError(failure?.message ?? String(failure))
        return
      }
      if (flight.current === ticket && next !== undefined) show?.(next)
    } finally {
      if (flight.current === ticket) {
        flight.current = null
        setBusy(false)
      }
    }
  }
  const buttonLabel = t(busy ? 'Saving…' : 'Undo')
  return h(Fragment, null,
    h('details', { className: 'bt-mem-tidy' },
      h('summary', { title: line }, h('span', null, line),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, title: buttonLabel, onClick: undo }, buttonLabel)),
      h('ul', null, tidy.items.slice(0, ITEMS_SHOWN).map((item, at) => h('li', { key: at }, item.text)))),
    error !== null ? h('div', { className: 'bt-error', role: 'alert' }, t('Undo'), ': ', hostText(error)) : null)
}

// The first child of the original Entries view. The host projects only the
// latest tidy for the open memory. It owns Undo and returns the refreshed view.
export function EntriesTidyNote({ ownerId, view, actions, show, language = 'en', hostText = identity, active = true }) {
  const tidy = view?.tidy
  if (!active || !tidy) return null
  return h(TidyNote, { key: JSON.stringify([ownerId, tidy.scope, tidy.batch]), ownerId, tidy, actions, show, language, hostText })
}

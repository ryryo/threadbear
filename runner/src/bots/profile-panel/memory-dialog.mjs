// Modified from DS-Bot memory-panel.js at d104d9ca18d69a35460f14e15dff4d553181433a.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0; see third_party/dsbot/LICENSE and NOTICE.
import { createElement as h, Fragment, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { MoveIcon } from '../../../../third_party/dsbot/baseline/ds-bot/src/client/icons.js'
import { useEscape } from './memory-escape.mjs'
import { ArrowUpIcon, CheckIcon, ChevronLeftIcon, CloseIcon, DotsIcon, MemoryIcon, PinIcon, TrashIcon } from './avatar-icons.mjs'
import { dateLocale, hostText, language, t } from './avatar-i18n.mjs'
import { summaryBlocks } from './memory-summary-text.mjs'
import { noteCount } from './memory-count.mjs'
import { stepMenuFocus, useLinger } from './motion.mjs'
import { EntriesTidyNote } from './tidy-card-port/tidy-card.mjs'

const POLL_MS = 1500
const MENU_EXIT_MS = 120
const MOVE_MENU_GAP = 12

// From DS-Bot locales/ja.js. The remaining labels already use the profile dictionary.
const moveLabels = { 'Move to…': '移動先…', Bots: 'Bot', 'Group chats': 'グループチャット' }
const moveText = text => language === 'ja' ? moveLabels[text] : text

// As in DS-Bot, Escape and arrows go to the open menu, not the dialog below it.
function useMenuDismiss(open, menuRef, triggerRef, close) {
  useEffect(() => {
    if (!open) return undefined
    const onDown = event => {
      if (!menuRef.current?.contains(event.target) && !triggerRef.current?.contains(event.target)) close()
    }
    const onKey = event => {
      if (event.isComposing || event.keyCode === 229) return
      if (stepMenuFocus(menuRef.current, event, triggerRef.current) || event.key !== 'Escape') return
      event.preventDefault()
      event.stopImmediatePropagation()
      close()
      triggerRef.current?.focus()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [open, menuRef, triggerRef, close])
}

function ago(at, now) {
  const seconds = Math.max(0, Math.round((now - at) / 1000))
  if (seconds < 60) return null
  const format = new Intl.RelativeTimeFormat(dateLocale(), { numeric: 'auto' })
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return format.format(-minutes, 'minute')
  const hours = Math.round(minutes / 60)
  if (hours < 24) return format.format(-hours, 'hour')
  return format.format(-Math.round(hours / 24), 'day')
}

function Skeleton({ label }) {
  return h('div', { className: 'bt-mem-skel', 'aria-busy': true },
    [0, 1].map(block => h('div', { key: block, className: 'bt-mem-skel-block' },
      h('span', { className: 'bt-mem-skel-head' }),
      h('span', null), h('span', null), h('span', { style: { width: block === 0 ? '62%' : '48%' } }))),
    label ? h('div', { className: 'bt-mem-skel-label' }, label) : null)
}

function Summary({ owner, view, regenerate }) {
  if (view.activeCount === 0) {
    return h('div', { className: 'bt-mem-empty' },
      h('div', { className: 'bt-mem-empty-mark' }, h(MemoryIcon)),
      h('div', { className: 'bt-mem-empty-title' }, owner.group ? t('Nothing is saved for this group yet') : t('{name} has not saved anything yet', { name: owner.name })),
      h('div', { className: 'bt-mem-empty-text' }, owner.group
        ? t('A group keeps the decisions, rules, and facts its work needs, for its members to read here. Tell it below, or in the group.')
        : t('Bots keep lasting preferences, decisions, and what you ask them to remember. Tell {name} below, or in its chat.', { name: owner.name })))
  }
  if (!view.canAsk) return h('p', { className: 'bt-mem-none' }, t('No Bot is left in this group chat'))
  const failed = view.error && !view.summarizing
    ? h('div', { className: 'bt-mem-failed', role: 'alert' },
        h('span', null, view.summary ? t('The summary is out of date: {reason}', { reason: hostText(view.error) }) : t('The summary could not be written: {reason}', { reason: hostText(view.error) })),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: regenerate }, t('Try again')))
    : null
  if (!view.summary) return h(Fragment, null, failed, failed ? null : h(Skeleton, { label: t('Writing the summary…') }))
  return h(Fragment, null, failed,
    h('div', { key: view.summary.at, className: 'bt-mem-summary', 'data-stale': !view.fresh || undefined },
      summaryBlocks(view.summary.text).map((block, index) => (block.kind === 'h'
        ? h('h3', { key: index }, block.text)
        : h('p', { key: index }, block.text)))))
}

function changeLine(change) {
  const text = change.text.length > 120 ? `${change.text.slice(0, 120)}…` : change.text
  if (!change.ok) return t('Not changed: {text} ({reason})', { text, reason: hostText(change.error ?? '') })
  if (change.op === 'remove') return change.scope === 'team' ? t('Removed from team memory: {text}', { text }) : t('Removed: {text}', { text })
  if (change.op === 'edit') return t('Updated: {text}', { text })
  return change.scope === 'team' ? t('Added to team memory: {text}', { text }) : t('Added: {text}', { text })
}

const groupEntries = entries => entries.reduce((groups, entry) => {
  const key = `${entry.scope}:${entry.topic ?? ''}`
  const group = groups.find(item => item.key === key)
  if (group) group.entries.push(entry)
  else groups.push({ key, scope: entry.scope, topic: entry.topic, entries: [entry] })
  return groups
}, [])

function EntryRow({ entry, remove, pin, layer, openMove, moveMenuId, movePending, movingHere }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const rowBusy = busy || movingHere
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 3000)
    return () => clearTimeout(timer)
  }, [confirming])
  const by = entry.source === 'memory panel' ? t('by you') : entry.by ? t('by {name}', { name: entry.by }) : null
  const until = entry.until ? t(entry.expired ? 'ended {day}' : 'until {day}', { day: entry.until }) : null
  const meta = [entry.added, by, until].filter(Boolean).join(' · ')
  const place = t(entry.topic ? 'Every conversation' : 'Only when needed')
  const click = async () => {
    if (!confirming) { setConfirming(true); return }
    setBusy(true)
    if (!await remove(entry)) setBusy(false)
  }
  return h('li', { className: 'bt-mem-entry', 'data-busy': rowBusy || undefined },
    h('div', { className: 'bt-mem-entry-copy' },
      h('span', { className: 'bt-mem-entry-text' }, entry.text),
      meta ? h('span', { className: 'bt-mem-entry-meta' }, meta) : null),
    h('button', {
      type: 'button', className: 'bt-mem-remove bt-mem-pin', 'data-on': entry.pinned || undefined, disabled: rowBusy, 'aria-pressed': entry.pinned,
      'aria-label': entry.pinned ? t('Unpin') : t('Pin'), title: entry.pinned ? t('Unpin') : t('Pin'), onClick: async () => { setBusy(true); await pin(entry, !entry.pinned); setBusy(false) },
    }, h(PinIcon)),
    layer && entry.scope === 'team' && entry.target ? h('button', {
      type: 'button', className: 'bt-mem-place', disabled: rowBusy, title: place,
      onClick: async () => { setBusy(true); try { await layer(entry, Boolean(entry.topic)) } finally { setBusy(false) } },
    }, place) : null,
    openMove ? h('button', {
      type: 'button', className: 'bt-mem-remove', disabled: busy, 'aria-disabled': movePending || undefined,
      'aria-haspopup': 'menu', 'aria-expanded': Boolean(moveMenuId), 'aria-controls': moveMenuId,
      'aria-label': moveText('Move to…'), title: moveText('Move to…'),
      onClick: event => { if (!movePending) openMove(entry, event.currentTarget) },
    }, h(MoveIcon)) : null,
    h('button', {
      type: 'button', className: 'bt-mem-remove', 'data-confirm': confirming || undefined, disabled: rowBusy,
      'aria-label': confirming ? t('Click again to remove') : t('Remove from memory'), title: confirming ? undefined : t('Remove from memory'), onClick: click,
    }, confirming ? t('Remove') : h(TrashIcon)))
}

function movePlaces(view, scope) {
  const places = view?.movePlaces?.[scope]
  return Array.isArray(places) ? places : []
}

function sameMoveRow(entry, selected) {
  return Boolean(entry?.target && selected?.target && entry.scope === selected.scope &&
    entry.target.entryId === selected.target.entryId && entry.target.file === selected.target.file &&
    entry.target.fingerprint === selected.target.fingerprint)
}

const placeName = place => place.kind === 'team' ? t('Team memory') : place.name

// As in DS-Bot, Team is first, then Bot and group-chat sections. The profile
// lease supplies the already eligible places for this exact source scope.
function MoveMenu({ id, menuRef, places, box, pick, leaving }) {
  const item = place => h('button', { key: place.key, type: 'button', role: 'menuitem', disabled: leaving,
    title: placeName(place), onClick: () => pick(place) }, h('span', { className: 'bt-menu-label' }, placeName(place)))
  const list = (kind, head) => {
    const rows = places.filter(place => place.kind === kind)
    return rows.length === 0 ? null : h(Fragment, null, h('div', { className: 'bt-menu-sub-head', role: 'presentation' }, head), rows.map(item))
  }
  return h('div', { id, ref: menuRef, className: 'bt-menu bt-mem-move', role: 'menu', 'aria-label': moveText('Move to…'),
    style: box, 'data-leaving': leaving || undefined, 'aria-hidden': leaving || undefined },
    places.filter(place => place.kind === 'team').map(item),
    list('bot', moveText('Bots')),
    list('group', moveText('Group chats')))
}

function Entries({ owner, view, remove, pin, layer, openMove, moving, moveMenuId, moveResult, undoTidy }) {
  const groups = groupEntries(view.entries)
  const sections = owner.group
    ? [{ scope: 'group', title: t('Group memory'), hint: t('Only its members read it'), size: view.sizes.group }]
    : [
        { scope: 'own', title: t("{name}'s memory", { name: owner.name }), size: view.sizes.own },
        { scope: 'team', title: t('Team memory'), hint: t('Every Bot reads it'), size: view.sizes.team },
      ]
  return h('div', { className: 'bt-mem-entries' },
    h(EntriesTidyNote, { ownerId: owner.id, view, actions: { memoryTidyUndo: undoTidy }, language, hostText }),
    sections.map(section => h('section', { key: section.scope, className: 'bt-mem-section' },
      h('div', { className: 'bt-mem-section-head' },
        h('h3', null, section.title),
        section.hint ? h('span', null, section.hint) : null,
        h('span', { className: 'bt-mem-size', title: t('MEMORY.md, which every conversation reads') }, t('{used} of {limit} characters', { used: section.size.toLocaleString(dateLocale()), limit: view.limits[section.scope].toLocaleString(dateLocale()) }))),
      groups.some(group => group.scope === section.scope)
        ? groups.filter(group => group.scope === section.scope).map(group => h(Fragment, { key: group.key },
            group.topic ? h('div', { className: 'bt-mem-topic' }, group.topic) : null,
            h('ul', { className: 'bt-mem-list' }, group.entries.map(entry => h(EntryRow, {
              key: entry.target?.fingerprint ?? entry.id, entry, remove, pin, layer: view.teamLayer ? layer : undefined,
               openMove: entry.target && movePlaces(view, entry.scope).length > 0 ? openMove : undefined,
               moveMenuId: sameMoveRow(entry, moving?.entry) ? moveMenuId : undefined, movePending: moveResult?.pending,
               movingHere: moveResult?.pending && sameMoveRow(entry, moveResult.entry),
            })))))
        : h('div', { className: 'bt-mem-none' }, t('Nothing saved yet')))))
}

function historyLine(row) {
  const text = row.text.length > 120 ? `${row.text.slice(0, 120)}…` : row.text
  if (row.op === 'remove') return row.scope === 'team' ? t('Removed from team memory: {text}', { text }) : t('Removed: {text}', { text })
  if (row.op === 'replace') return t('Updated: {text}', { text })
  return row.scope === 'team' ? t('Added to team memory: {text}', { text }) : t('Added: {text}', { text })
}

export function HistoryRow({ row, undo, now }) {
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 3000)
    return () => clearTimeout(timer)
  }, [confirming])
  const when = ago(Date.parse(row.time), now) ?? t('just now')
  const meta = [when, row.by === 'user' ? t('by you') : t('by {name}', { name: row.by })].join(' · ')
  const click = async () => {
    if (!confirming) { setConfirming(true); return }
    setBusy(true)
    if (!await undo(row)) setBusy(false)
  }
  return h('li', { className: 'bt-mem-entry', 'data-busy': busy || undefined },
    h('div', { className: 'bt-mem-entry-copy' },
      h('span', { className: 'bt-mem-entry-text' }, historyLine(row)),
      h('span', { className: 'bt-mem-entry-meta' }, meta)),
    row.restored
      ? h('span', { className: 'bt-mem-undone' }, t('Undone'))
      : h('button', {
        type: 'button', className: 'bt-mem-remove', 'data-confirm': confirming || undefined, disabled: busy,
        'aria-label': confirming ? t('Click again to undo') : t('Undo this change'), title: confirming ? undefined : t('Undo this change'), onClick: click,
      }, t('Undo')))
}

export function History({ owner, actions, undo, now }) {
  const [rows, setRows] = useState(null)
  const [more, setMore] = useState(null)
  const [paging, setPaging] = useState(false)
  const [loadError, setLoadError] = useState('')
  const load = useCallback(async (before) => {
    try {
      setLoadError('')
      const page = await actions.memoryHistory(owner.id, before)
      setRows(prev => (before === undefined ? page.rows : [...(prev ?? []), ...page.rows]))
      setMore(page.more)
    } catch (failure) {
      setLoadError(failure?.message ?? String(failure))
      setRows(prev => prev ?? [])
    }
  }, [owner.id])
  useEffect(() => { void load() }, [owner.id])
  const reload = async () => { setRows(null); setMore(null); await load() }
  const undoRow = async row => (await undo(row) ? reload() : false)
  const moreClick = async () => {
    setPaging(true)
    try { await load(more) } finally { setPaging(false) }
  }
  if (rows === null) return h(Skeleton)
  if (loadError) return h('div', { className: 'bt-error', role: 'alert' }, hostText(loadError))
  if (rows.length === 0) return h('div', { className: 'bt-mem-none' }, t('No changes yet'))
  return h('div', { className: 'bt-mem-entries' },
    h('ul', { className: 'bt-mem-list' }, rows.map(row => h(HistoryRow, { key: row.id, row, undo: undoRow, now }))),
    more ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: paging, onClick: () => void moreClick() }, t('Load more')) : null)
}

function Reply({ answer, dismiss }) {
  return h('div', { className: 'bt-mem-reply', role: 'status' },
    h('div', { className: 'bt-mem-reply-head' },
      h('span', { className: 'bt-mem-reply-asked' }, answer.asked),
      answer.pending ? null : h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Dismiss'), onClick: dismiss }, h(CloseIcon))),
    answer.pending ? h('div', { className: 'bt-mem-reply-text bt-shimmer' }, t('Thinking…'))
      : answer.error ? h('div', { className: 'bt-mem-reply-text bt-danger' }, hostText(answer.error))
        : h(Fragment, null,
            answer.reply ? h('div', { className: 'bt-mem-reply-text' }, answer.reply) : null,
            answer.changes.length > 0
              ? h('ul', { className: 'bt-mem-changes' }, answer.changes.map((change, index) => h('li', { key: index, 'data-ok': change.ok || undefined },
                  change.ok ? h(CheckIcon) : h(CloseIcon), h('span', null, changeLine(change)))))
              : null))
}

// The view as the host has it, loaded again while a summary is being written. Only the
// latest request's answer counts.
function useMemoryView(id, actions) {
  const [view, setView] = useState(null)
  const [error, setError] = useState('')
  const timer = useRef(0)
  const latest = useRef(0)
  const alive = useRef(true)
  const show = useCallback((next) => {
    setView(next)
    setError('')
    noteCount(id, next.entries.length)
  }, [id])
  const load = useCallback(async (flags = {}) => {
    clearTimeout(timer.current)
    const ticket = ++latest.current
    try {
      const next = await actions.memoryView(id, flags)
      if (!alive.current || ticket !== latest.current) return
      show(next)
      if (next.summarizing) timer.current = setTimeout(() => void load({ summarize: flags.summarize || flags.regenerate }), POLL_MS)
    } catch (failure) {
      if (alive.current && ticket === latest.current) setError(failure?.message ?? String(failure))
    }
  }, [id])
  useEffect(() => {
    alive.current = true
    void load({ summarize: true })
    return () => { alive.current = false; clearTimeout(timer.current) }
  }, [id])
  return { view, error, load, show }
}

function useNow(every) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), every)
    return () => clearInterval(id)
  }, [every])
  return now
}

// The profile lease supplies the data for DS-Bot's summary, entries and history.
export function MemoryDialog({ owner, actions }) {
  const { view, error, load } = useMemoryView(owner.id, actions)
  const [page, setPage] = useState('summary')
  const [menu, setMenu] = useState(false)
  const menuRef = useRef(null)
  const dotsRef = useRef(null)
  const [moving, setMoving] = useState(null)
  const [moveShown, moveLeaving] = useLinger(moving, MENU_EXIT_MS)
  const [moveResult, setMoveResult] = useState(null)
  const moveRef = useRef(null)
  const moveMenuId = useId()
  const moveAnchor = useRef(null)
  const inFlight = useRef(null)
  const retryRef = useRef(null)
  const returnFocus = useRef(null)
  const closeMenu = useCallback(() => setMenu(false), [])
  const closeMove = useCallback(() => setMoving(null), [])
  const canMove = typeof actions.memoryMove === 'function'
  const places = movePlaces(view, moving?.entry.scope)
  const activeMove = moving && canMove && page === 'entries' && places.length > 0 &&
    view.entries.some(row => sameMoveRow(row, moving.entry) && row.revision === moving.entry.revision) ? moving : null
  useMenuDismiss(menu, menuRef, dotsRef, closeMenu)
  useMenuDismiss(Boolean(activeMove), moveRef, moveAnchor, closeMove)
  useLayoutEffect(() => {
    if (moving && !activeMove) {
      if (moveRef.current?.contains(document.activeElement)) {
        const anchor = moveAnchor.current?.isConnected ? moveAnchor.current : dotsRef.current
        anchor?.focus({ preventScroll: true })
      }
      closeMove()
    }
    if (returnFocus.current && !moveResult) {
      if (document.activeElement === document.body) (returnFocus.current.isConnected ? returnFocus.current : dotsRef.current)?.focus()
      returnFocus.current = null
    }
  }, [moving, activeMove, moveResult, closeMove])
  useEffect(() => {
    if (!activeMove) return undefined
    const onScroll = event => {
      if (moveRef.current?.contains(event.target)) return
      if (moveRef.current?.contains(document.activeElement)) moveAnchor.current?.focus({ preventScroll: true })
      closeMove()
    }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onScroll)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onScroll)
    }
  }, [activeMove, closeMove])
  useEffect(() => () => { inFlight.current = null }, [owner.id])

  const openMove = (entry, button) => {
    if (inFlight.current) return
    setMenu(false)
    if (activeMove && moveAnchor.current === button) { closeMove(); return }
    moveAnchor.current = button
    const rect = button.getBoundingClientRect()
    const below = window.innerHeight - rect.bottom - MOVE_MENU_GAP
    const above = rect.top - MOVE_MENU_GAP
    const right = Math.max(MOVE_MENU_GAP, Math.min(window.innerWidth - rect.right, window.innerWidth - 200 - MOVE_MENU_GAP))
    const maxWidth = Math.max(0, Math.min(280, window.innerWidth - right - MOVE_MENU_GAP))
    setMoving({ entry, places: movePlaces(view, entry.scope), box: above > below
      ? { right, maxWidth, bottom: window.innerHeight - rect.top + 4, maxHeight: above, '--bt-origin': 'bottom right' }
      : { right, maxWidth, top: rect.bottom + 4, maxHeight: below, '--bt-origin': 'top right' } })
  }
  const move = async (intent, retrying = false) => {
    if (!canMove || inFlight.current) return
    inFlight.current = intent
    closeMove()
    setMoveResult({ ...intent, pending: true, retrying })
    try {
      await actions.memoryMove(owner.id, intent.entry, intent.place.key)
    } catch (failure) {
      if (inFlight.current === intent) {
        inFlight.current = null
        setMoveResult({ ...intent, error: failure?.message ?? String(failure) })
      }
      return
    }
    if (inFlight.current !== intent) return
    const focused = document.activeElement === intent.anchor || document.activeElement === retryRef.current
    await load()
    if (inFlight.current !== intent) return
    inFlight.current = null
    if (focused) returnFocus.current = intent.anchor
    setMoveResult(null)
  }
  const pickMove = place => {
    if (!activeMove || inFlight.current || !places.some(row => row.key === place.key)) return
    const anchor = moveAnchor.current
    closeMove()
    anchor?.focus()
    void move({ entry: activeMove.entry, place, anchor })
  }
  const change = async (row, mutation) => {
    try {
      await actions.memoryChange(owner.id, row, mutation)
    } catch (failure) {
      setAnswer({ asked: row.text, error: failure?.message ?? String(failure) })
      await load({ summarize: page === 'summary' })
      return false
    }
    await load({ summarize: page === 'summary' })
    return true
  }
  const entryPage = name => { closeMenu(); closeMove(); setPage(name) }
  const remove = entry => change(entry, { op: 'remove', entryId: entry.id, target: entry.target })
  const pin = (entry, pinned) => change(entry, { op: 'pin', entryId: entry.id, pinned, target: entry.target })
  const layer = (entry, always) => change(entry, { op: 'layer', target: entry.target, always })
  const undo = row => change(row, { op: 'restore', changeId: row.changeId })
  const undoTidy = async (selected, scope, batch) => {
    const tidy = view?.tidy
    if (selected !== owner.id || tidy?.scope !== scope || tidy.batch !== batch) throw new Error(t('The current memory tidy changed.'))
    await actions.memoryChange(selected, tidy, { op: 'restore', changeId: batch }, batch)
    await load()
  }
  const [text, setText] = useState('')
  const [answer, setAnswer] = useState(null)
  const [reviewRecovery, setReviewRecovery] = useState(null)
  const recoveringReview = useRef(false)
  const retryReview = async () => {
    if (recoveringReview.current || !actions.retryReview) return
    recoveringReview.current = true
    setReviewRecovery({ pending: true })
    try {
      await actions.retryReview()
      setReviewRecovery({ saved: true })
      await load({ summarize: true })
    } catch (failure) {
      setReviewRecovery({ error: failure.message })
    } finally { recoveringReview.current = false }
  }
  const inputRef = useRef(null)
  const now = useNow(30_000)
  useEffect(() => {
    if (!view || view.summarizing) return undefined
    const timer = setTimeout(() => void load({ summarize: true }), 5_000)
    return () => clearTimeout(timer)
  }, [view, load])
  useEffect(() => {
    if (view?.fingerprint) setAnswer(previous => previous?.fingerprint && previous.fingerprint !== view.fingerprint ? null : previous)
  }, [view?.fingerprint])
  useEscape(actions.closeMemory, !menu && !activeMove)
  const regenerate = () => { entryPage('summary'); void load({ regenerate: true }) }
  const ask = async (event) => {
    event.preventDefault()
    const asked = text.trim()
    if (asked === '' || answer?.pending) return
    setText('')
    setAnswer({ asked, pending: true })
    try {
      const result = await actions.memoryAsk(owner.id, asked)
      setAnswer({ asked, reply: result.reply, changes: result.changes, fingerprint: result.fingerprint })
      if (result.changes.some(change => change.ok)) void load({ summarize: true })
    } catch (failure) {
      setAnswer({ asked, error: failure?.message ?? String(failure) })
      setText(previous => previous || asked)
    }
    inputRef.current?.focus()
  }
  const when = view?.summary ? ago(view.summary.at, now) : null
  const status = view?.summarizing && view.summary ? t('Updating…')
    : view?.summary && view.fresh ? (when ? t('Updated {time}', { time: when }) : t('Updated just now')) : ''
  const busy = answer?.pending === true
  return h('div', { className: 'bt-mem-layer' },
    h('div', { className: 'bt-scrim bt-mem-scrim', onMouseDown: actions.closeMemory }),
    h('div', { className: 'bt-mem', role: 'dialog', 'aria-modal': true, 'aria-label': t("{name}'s memory", { name: owner.name }),
      'aria-owns': activeMove ? moveMenuId : undefined },
      h('div', { className: 'bt-mem-head' },
        page === 'summary' ? null : h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back to the summary'), title: t('Back to the summary'), onClick: () => { entryPage('summary'); void load({ summarize: true }) } }, h(ChevronLeftIcon)),
        h('h2', null, page === 'entries' ? t('All entries') : page === 'history' ? t('Change history') : t('Memory summary')),
        h('span', { className: 'bt-mem-status' }, page === 'summary' ? [owner.name, status].filter(Boolean).join(' · ') : ''),
        h('span', { className: 'bt-mem-head-gap' }),
        h('button', { ref: dotsRef, type: 'button', className: 'bt-icon-btn', 'aria-label': t('Memory options'), title: t('Memory options'), 'aria-haspopup': 'menu', 'aria-expanded': menu, onClick: () => { closeMove(); setMenu(value => !value) } }, h(DotsIcon)),
        h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close memory'), title: t('Close memory'), onClick: actions.closeMemory }, h(CloseIcon)),
        menu ? h('div', { ref: menuRef, className: 'bt-mem-menu', role: 'menu', 'aria-label': t('Memory options') },
          h('button', { type: 'button', role: 'menuitem', onClick: () => entryPage('entries') }, t('All entries')),
          h('button', { type: 'button', role: 'menuitem', onClick: () => entryPage('history') }, t('Change history')),
          h('button', { type: 'button', role: 'menuitem', disabled: !view?.activeCount || !view.canAsk || view.summarizing, onClick: regenerate }, t('Regenerate summary'))) : null),
      h('div', { className: 'bt-mem-body' },
        error ? h('div', { className: 'bt-error', role: 'alert' }, hostText(error)) : null,
        page === 'summary' && (actions.retryReview || reviewRecovery) ? h('div', { className: 'bt-mem-reply' },
          actions.retryReview ? h('p', null, t('Some replies could not be verified. You can retry from the same point with the available history.')) : null,
          actions.retryReview ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', title: t('Retry the Group review'),
            disabled: reviewRecovery?.pending, onClick: retryReview }, t(reviewRecovery?.pending ? 'Reviewing the Group…' : 'Retry the Group review')) : null,
          reviewRecovery?.error ? h('p', { role: 'alert' }, t(reviewRecovery.error)) : null,
          reviewRecovery?.saved ? h('p', { role: 'status' }, t('The Group review finished.')) : null) : null,
        view === null ? (error ? null : h(Skeleton))
          : page === 'entries' ? h(Entries, { owner, view, remove, pin, layer, undoTidy,
            openMove: canMove ? openMove : undefined, moving: activeMove, moveMenuId, moveResult })
            : page === 'history' ? h(History, { key: view.fingerprint, owner, actions, undo, now })
              : h(Summary, { owner, view, regenerate })),
      h('div', { className: 'bt-mem-foot' },
        moveResult ? h('div', { className: 'bt-mem-reply', role: moveResult.pending ? 'status' : 'alert' },
          h('div', { className: 'bt-mem-reply-head' },
            h('span', { className: 'bt-mem-reply-asked', title: moveResult.entry.text }, moveResult.entry.text),
            moveResult.pending ? null : h('button', { type: 'button', className: 'bt-icon-btn',
              'aria-label': t('Dismiss'), title: t('Dismiss'), onClick: () => { (moveResult.anchor?.isConnected ? moveResult.anchor : dotsRef.current)?.focus(); setMoveResult(null) } }, h(CloseIcon))),
          h('div', { className: 'bt-mem-reply-text' },
            h('div', null, `${moveText('Move to…')} ${placeName(moveResult.place)}`),
            h('div', { className: moveResult.pending ? undefined : 'bt-danger' }, moveResult.pending ? t('Saving…') : hostText(moveResult.error))),
          !moveResult.pending || moveResult.retrying ? h('button', { ref: retryRef, type: 'button', className: 'bt-soft bt-soft-sm bt-mem-move-retry',
            title: t('Try again'), 'aria-disabled': moveResult.pending || !canMove || undefined,
            onClick: () => { if (!moveResult.pending) void move(moveResult, true) } }, t('Try again')) : null) : null,
        answer ? h(Reply, { answer, dismiss: () => setAnswer(null) }) : null,
        h('form', { className: 'bt-mem-ask', onSubmit: ask },
          h('input', {
            ref: inputRef, className: 'bt-mem-input', value: text, maxLength: 2000, disabled: !view?.canAsk,
            placeholder: t('Ask or update'), 'aria-label': t("Ask about or update {name}'s memory", { name: owner.name }),
            onChange: event => setText(event.target.value),
          }),
          h('button', { type: 'submit', className: 'bt-mem-send', disabled: !view?.canAsk || busy || text.trim() === '', 'aria-label': t('Send'), title: t('Send') },
            busy ? h('span', { className: 'bt-mem-spin', 'aria-hidden': true }) : h(ArrowUpIcon))))),
    // The original fixed menu is a sibling of the clipping, animated dialog.
    moveShown ? h(MoveMenu, {
      id: moveMenuId, menuRef: moveRef, places: activeMove ? places : moveShown.places,
      box: moveShown.box, pick: pickMove, leaving: moveLeaving || !activeMove,
    }) : null)
}

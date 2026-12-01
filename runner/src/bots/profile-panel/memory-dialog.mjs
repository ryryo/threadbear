// DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a. Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
import { createElement as h, Fragment, useCallback, useEffect, useRef, useState } from 'react'
import { useEscape } from './memory-escape.mjs'
import { ArrowUpIcon, CheckIcon, ChevronLeftIcon, CloseIcon, DotsIcon, MemoryIcon, PinIcon, TrashIcon } from './avatar-icons.mjs'
import { dateLocale, hostText, language, t } from './avatar-i18n.mjs'
import { summaryBlocks } from './memory-summary-text.mjs'
import { noteCount } from './memory-count.mjs'

const POLL_MS = 1500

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
  if (view.entries.length === 0) {
    return h('div', { className: 'bt-mem-empty' },
      h('div', { className: 'bt-mem-empty-mark' }, h(MemoryIcon)),
      h('div', { className: 'bt-mem-empty-title' }, owner.group ? t('Nothing is saved for this group yet') : t('{name} has not saved anything yet', { name: owner.name })),
      h('div', { className: 'bt-mem-empty-text' }, owner.group
        ? t('A group keeps the decisions, rules, and facts its work needs, for its members to read here. Tell it below, or in the group.')
        : t('Bots keep lasting preferences, decisions, and what you ask them to remember. Tell {name} below, or in its chat.', { name: owner.name })))
  }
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

function stepMenuFocus(menu, event, trigger) {
  if (!menu || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return false
  const items = Array.from(menu.querySelectorAll('button[role^="menuitem"]:not(:disabled)'))
  if (items.length === 0) return false
  const target = document.activeElement
  const current = items.indexOf(target)
  if (current === -1 && target !== menu && target !== trigger) return false
  event.preventDefault()
  event.stopPropagation()
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (current + 1) % items.length
        : (current <= 0 ? items.length - 1 : current - 1)
  items[next]?.focus()
  return true
}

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

const groupEntries = entries => entries.reduce((groups, entry) => {
  const key = `${entry.scope}:${entry.topic ?? ''}`
  const group = groups.find(item => item.key === key)
  if (group) group.entries.push(entry)
  else groups.push({ key, scope: entry.scope, topic: entry.topic, entries: [entry] })
  return groups
}, [])

function historyLine(row) {
  const text = row.text.length > 120 ? `${row.text.slice(0, 120)}…` : row.text
  if (row.op === 'remove') return row.scope === 'team' ? t('Removed from team memory: {text}', { text }) : t('Removed: {text}', { text })
  if (row.op === 'replace') return t('Updated: {text}', { text })
  return row.scope === 'team' ? t('Added to team memory: {text}', { text }) : t('Added: {text}', { text })
}

function ConfirmChange({ label, armedLabel, caption, icon, disabled, onConfirm }) {
  const [armed, setArmed] = useState(false)
  useEffect(() => {
    if (!armed) return undefined
    const timer = setTimeout(() => setArmed(false), 3000)
    return () => clearTimeout(timer)
  }, [armed])
  const click = () => {
    if (!armed) { setArmed(true); return }
    setArmed(false)
    onConfirm()
  }
  return h('button', { type: 'button', className: 'bt-mem-remove', disabled, 'data-confirm': armed || undefined,
    'aria-label': armed ? armedLabel : label, title: armed ? armedLabel : label, onClick: click }, armed || !icon ? caption : icon)
}

function MoveControl({ destinations, move, disabled }) {
  const [position, setPosition] = useState(null)
  const trigger = useRef(null)
  const menu = useRef(null)
  const close = useCallback(() => setPosition(null), [])
  useMenuDismiss(position !== null, menu, trigger, close)
  if (destinations.length === 0) return null
  const label = t('Move to…')
  return h(Fragment, null,
    h('button', { ref: trigger, type: 'button', className: 'bt-mem-remove', disabled, title: label, 'aria-label': label,
      'aria-haspopup': 'menu', 'aria-expanded': position !== null, onClick: event => {
        if (position) return close()
        const box = event.currentTarget.getBoundingClientRect()
        setPosition({ position: 'fixed', top: Math.min(box.bottom + 4, window.innerHeight - 160), right: window.innerWidth - box.right,
          maxHeight: 'min(260px, 40vh)' })
      } }, label),
    position ? h('div', { ref: menu, className: 'bt-mem-menu bt-mem-move', role: 'menu', 'aria-label': label, style: position },
      destinations.map(place => h('button', { key: place.key, type: 'button', role: 'menuitem', onClick: () => { close(); move(place) } },
        place.kind === 'team' ? t('Team memory') : place.name))) : null)
}

function EntryRow({ entry, onRemove, onPin, onLayer, onMove, destinations, writeLocked }) {
  const by = entry.source === 'memory panel' ? t('by you') : entry.by ? t('by {name}', { name: entry.by }) : null
  const until = entry.until ? t(entry.expired ? 'ended {day}' : 'until {day}', { day: entry.until }) : null
  const meta = [entry.added, by, until].filter(Boolean).join(' · ')
  const pinLabel = t(entry.pinned ? 'Unpin' : 'Pin')
  const layerLabel = t(entry.topic ? 'Every conversation' : 'Only when needed')
  return h('li', { className: 'bt-mem-entry' },
    h('div', { className: 'bt-mem-entry-copy' },
      h('span', { className: 'bt-mem-entry-text' }, entry.text),
      meta ? h('span', { className: 'bt-mem-entry-meta' }, meta) : null),
    h('button', { type: 'button', className: 'bt-mem-remove bt-mem-pin', title: pinLabel, 'aria-label': pinLabel,
      'data-on': entry.pinned || undefined, 'aria-pressed': entry.pinned, disabled: writeLocked, onClick: () => onPin(entry) }, h(PinIcon)),
    entry.scope === 'team' ? h('button', { type: 'button', className: 'bt-mem-place', title: layerLabel,
      disabled: writeLocked, onClick: () => onLayer(entry) }, layerLabel) : null,
    h(MoveControl, { destinations, move: place => onMove(entry, place), disabled: writeLocked }),
    h(ConfirmChange, { label: t('Remove from memory'), armedLabel: t('Click again to remove'), caption: t('Remove'),
      icon: h(TrashIcon), disabled: writeLocked, onConfirm: () => onRemove(entry) }))
}

function TidyNote({ tidy, undo, writeLocked }) {
  const line = t('Tidied: {merged} merged, {moved} moved, {retired} archived', tidy)
  return h('details', { className: 'bt-mem-tidy' },
    h('summary', null, h('span', null, line),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', title: t('Undo'), disabled: writeLocked,
        onClick: event => { event.preventDefault(); undo(tidy) } }, t('Undo'))),
    h('ul', null, tidy.items.map((item, at) => h('li', { key: at }, item.text))))
}

function Entries({ owner, sections, destinations, remove, pin, layer, move, tidy, undo, writeLocked }) {
  return h('div', { className: 'bt-mem-entries' }, tidy ? h(TidyNote, { tidy, undo, writeLocked }) : null, sections.map(section => {
    const title = section.scope === 'group' ? t('Group memory')
      : section.scope === 'team' ? t('Team memory') : t("{name}'s memory", { name: owner.name })
    const groups = groupEntries(section.notes.map(note => ({ ...note, scope: section.scope })))
    const targets = destinations.filter(place => place.currentScope !== section.scope)
    return h('section', { key: section.scope, className: 'bt-mem-section' },
      h('div', { className: 'bt-mem-section-head' },
        h('h3', null, title),
        h('span', { className: 'bt-mem-size', title: t('MEMORY.md, which every conversation reads') },
          t('{used} of {limit} characters', { used: section.size.toLocaleString(dateLocale()), limit: section.limit.toLocaleString(dateLocale()) }))),
      groups.length === 0 ? h('div', { className: 'bt-mem-none' }, t('Nothing saved yet'))
        : groups.map(group => h(Fragment, { key: group.key },
            group.topic ? h('div', { className: 'bt-mem-topic' }, group.topic) : null,
            h('ul', { className: 'bt-mem-list' }, group.entries.map(entry => h(EntryRow, { key: entry.id, entry, writeLocked, destinations: targets,
              onRemove: note => remove(section, note), onPin: note => pin(section, note), onLayer: note => layer(section, note),
              onMove: (note, place) => move(section, note, place) }))))))
  }))
}

function PendingProposals({ actions, reloadMemory }) {
  const { listProposals, decideProposal } = actions
  const [proposals, setProposals] = useState(null)
  const [error, setError] = useState(null)
  const [draft, setDraft] = useState(null)
  const pending = useRef(false)
  const [busy, setBusy] = useState(false)
  const reading = useRef(0)
  const refresh = useCallback(async () => {
    if (pending.current) return
    const read = ++reading.current
    try {
      const { proposals } = await listProposals()
      if (read === reading.current) setProposals(proposals)
    } catch (failure) {
      if (read !== reading.current) return
      setProposals(null)
      setError(failure.message)
    }
  }, [listProposals])
  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 5000)
    return () => { clearInterval(timer); reading.current++ }
  }, [refresh])
  const decide = async (proposal, decision, text) => {
    if (pending.current) return
    pending.current = true
    reading.current++
    setBusy(true)
    setError(null)
    try {
      setProposals((await decideProposal(proposal, decision, text)).proposals)
      setDraft(null)
      if (decision === 'accept') void reloadMemory()
    } catch (failure) {
      setError(failure.message)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }
  const button = (label, handler, disabled = busy) => h('button', { type: 'button', className: 'bt-soft bt-soft-sm',
    title: label, disabled, onClick: handler }, label)
  const labels = { add: t('Add'), edit: t('Edit'), remove: t('Remove') }
  return h('div', { className: 'bt-mem-entries' },
    error ? h('div', { className: 'bt-mem-failed', role: 'alert' }, h('span', null, hostText(error)),
      button(t('Refresh proposals'), () => { setError(null); void refresh() })) : null,
    !proposals ? (error ? null : h(Skeleton)) : proposals.length === 0
      ? h('div', { className: 'bt-mem-none' }, t('No pending memory proposals.'))
      : h('ul', { className: 'bt-mem-list', 'aria-busy': busy }, proposals.map(proposal => {
        const key = proposal.reportId + ':' + proposal.index
        const editing = draft?.key === key
        return h('li', { className: 'bt-mem-entry', key },
          h('div', { className: 'bt-mem-entry-copy' },
            h('span', { className: 'bt-mem-entry-meta' }, labels[proposal.op]),
            h('span', { className: 'bt-mem-entry-text' }, proposal.text),
            proposal.before ? h('span', { className: 'bt-mem-entry-meta' }, t('Previous note: {text}', { text: proposal.before })) : null,
            editing ? h('textarea', { className: 'bt-mem-input', 'aria-label': t('Edit proposed note'), value: draft.text,
              disabled: busy, onChange: event => setDraft({ key, text: event.currentTarget.value }) }) : null,
            h('div', { className: 'bt-mem-proposal-actions' },
              button(t('Accept'), () => void decide(proposal, 'accept', editing ? draft.text.trim() : undefined),
                busy || (editing && !draft.text.trim())),
              editing ? button(t('Cancel'), () => setDraft(null))
                : proposal.op !== 'remove' ? button(t('Edit and accept'), () => setDraft({ key, text: proposal.text })) : null,
              button(t('Reject'), () => void decide(proposal, 'reject')))))
      })))
}

function HistoryRow({ row, now, undo, writeLocked }) {
  const when = ago(Date.parse(row.time), now) ?? t('just now')
  const by = row.by === 'user' ? t('by you') : row.by ? t('by {name}', { name: row.by }) : null
  const restored = language === 'ja' ? '復元済み' : 'Restored'
  return h('li', { className: 'bt-mem-entry' },
    h('div', { className: 'bt-mem-entry-copy' },
      h('span', { className: 'bt-mem-entry-text' }, row.op === 'restore' ? restored + ': ' + row.text : historyLine(row)),
      h('span', { className: 'bt-mem-entry-meta' }, [when, by].filter(Boolean).join(' · '))),
    row.restored ? h('span', { className: 'bt-mem-undone' }, t('Undone'))
      : row.op === 'restore' || row.moved ? null
        : h(ConfirmChange, { label: t('Undo this change'), armedLabel: t('Click again to undo'), caption: t('Undo'),
          disabled: writeLocked, onConfirm: () => undo(row) }))
}

function History({ owner, readPage, onReadFailure, now, undo, writeLocked }) {
  const [history, setHistory] = useState(null)
  const [busy, setBusy] = useState(true)
  const [loadError, setLoadError] = useState('')
  const ticket = useRef(0)
  const pending = useRef(false)
  const load = useCallback(async (previous) => {
    if (pending.current) return
    const current = ++ticket.current
    pending.current = true
    setBusy(true)
    setLoadError('')
    try {
      const page = await readPage(owner.id, previous?.more, previous?.revision)
      if (current !== ticket.current) return
      setHistory(previous ? { ...page, rows: [...previous.rows, ...page.rows] } : page)
    } catch (failure) {
      if (current !== ticket.current) return
      setHistory(null)
      setLoadError(failure?.message ?? String(failure))
      if (failure?.status === 403 || failure?.status === 409) onReadFailure()
    } finally {
      if (current === ticket.current) {
        pending.current = false
        setBusy(false)
      }
    }
  }, [owner.id, readPage, onReadFailure])
  useEffect(() => {
    void load()
    return () => { ticket.current += 1; pending.current = false }
  }, [load])
  if (loadError) return h('div', { className: 'bt-mem-failed', role: 'alert' },
    h('span', null, hostText(loadError)),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void load() }, t('Try again')))
  if (history === null) return h(Skeleton)
  if (history.rows.length === 0) return h('div', { className: 'bt-mem-none' }, t('No changes yet'))
  return h('div', { className: 'bt-mem-entries', 'aria-busy': busy },
    h('ul', { className: 'bt-mem-list' }, history.rows.map(row => h(HistoryRow, { key: row.id, row, now, undo, writeLocked }))),
    history.more ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy,
      onClick: () => void load(history) }, t('Load more')) : null)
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
  const readFailures = useRef(0)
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
      if (alive.current && ticket === latest.current) {
        readFailures.current += 1
        setView(null)
        setError(failure?.message ?? String(failure))
      }
    }
  }, [id])
  useEffect(() => {
    alive.current = true
    void load({ summarize: true })
    return () => { alive.current = false; clearTimeout(timer.current) }
  }, [id])
  const clearView = useCallback(() => {
    latest.current += 1
    clearTimeout(timer.current)
    setView(null)
  }, [])
  return { view, error, load, show, readFailures, clearView }
}

function useNow(every) {
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), every)
    return () => clearInterval(id)
  }, [every])
  return now
}

// The profile and its memory dialog share the existing owner connection.
// The native editor is opened explicitly for storage management.
export function MemoryDialog({ owner, actions }) {
  const [page, setPage] = useState('summary')
  const [menuOpen, setMenuOpen] = useState(false)
  const pageRef = useRef('summary')
  const menuRef = useRef(null)
  const dotsRef = useRef(null)
  const { view, error, load, readFailures, clearView } = useMemoryView(owner.id, {
    memoryView: (id, flags) => actions.memoryView(id, { ...flags, ...(pageRef.current === 'entries' && { entries: true }) }),
  })
  const pageContext = view?.pageContext
  const currentContext = useRef(pageContext)
  currentContext.current = pageContext
  const writing = useRef(false)
  const [writeState, setWriteState] = useState(null)
  const activeWrite = writeState?.input.pageContext === pageContext ? writeState : null
  const writeLocked = Boolean(activeWrite?.pending || activeWrite?.retry)
  useEffect(() => () => { currentContext.current = undefined }, [])
  const change = async input => {
    if (!input.pageContext || currentContext.current !== input.pageContext || writing.current) return
    writing.current = true
    setWriteState({ input, pending: true })
    try {
      await actions.memoryChange(owner.id, input)
      if (currentContext.current === input.pageContext) await load()
      setWriteState(null)
    } catch (failure) {
      if (currentContext.current === input.pageContext) {
        const retry = !failure?.status || failure.status === 408 || failure.status >= 500
        setWriteState({ input, retry, error: failure?.message ?? String(failure) })
        if (!retry) void load()
      }
    } finally {
      writing.current = false
    }
  }
  const remove = (section, note) => void change({ pageContext, scope: section.scope, expectedRevision: section.revision,
    mutation: { op: 'remove', entryId: note.id } })
  const pin = (section, note) => void change({ pageContext, scope: section.scope, expectedRevision: section.revision,
    mutation: { op: 'pin', entryId: note.id, pinned: !note.pinned } })
  const layer = (section, note) => void change({ pageContext, scope: section.scope, expectedRevision: section.revision,
    mutation: { op: 'layer', entryId: note.id, always: Boolean(note.topic) } })
  const move = (section, note, place) => void change({ pageContext, scope: section.scope, expectedRevision: section.revision,
    mutation: { op: 'move', entryId: note.id, destination: place.key, destinationRevision: place.revision } })
  const undo = row => void change({ pageContext, scope: row.scope, expectedRevision: row.revision,
    mutation: { op: 'restore', changeId: row.changeId } })
  const readHistory = useCallback((id, before, revision) => actions.memoryHistory(id, pageContext, before, revision),
    [actions.memoryHistory, pageContext])
  const closeMenu = useCallback(() => setMenuOpen(false), [])
  useMenuDismiss(menuOpen, menuRef, dotsRef, closeMenu)
  const refreshAfterDeniedRead = useCallback(() => { void load() }, [load])
  const changePage = next => {
    pageRef.current = next
    setPage(next)
    closeMenu()
    if (next === 'entries') {
      clearView()
      void load()
    }
  }
  const [text, setText] = useState('')
  const [answer, setAnswer] = useState(null)
  const inputRef = useRef(null)
  const now = useNow(30_000)
  useEffect(() => {
    if (!view || view.summarizing) return undefined
    const timer = setTimeout(() => void load(view.canSummarize === false ? {} : { summarize: true }), 5_000)
    return () => clearTimeout(timer)
  }, [view, load])
  useEffect(() => {
    if (error) setAnswer(null)
    else if (view?.fingerprint) setAnswer(previous => previous?.fingerprint && previous.fingerprint !== view.fingerprint ? null : previous)
  }, [error, view?.fingerprint])
  useEscape(actions.closeMemory, !menuOpen)
  const regenerate = () => {
    changePage('summary')
    void load({ regenerate: true })
  }
  const backToSummary = () => {
    changePage('summary')
    void load({ summarize: true })
  }
  const ask = async (event) => {
    event.preventDefault()
    const asked = text.trim()
    if (!view?.canSummarize || asked === '' || answer?.pending) return
    const generation = readFailures.current
    setText('')
    setAnswer({ asked, pending: true })
    try {
      const result = await actions.memoryAsk(owner.id, asked)
      if (generation !== readFailures.current) return
      setAnswer({ asked, reply: result.reply, changes: result.changes, fingerprint: result.fingerprint })
      if (result.changes.some(change => change.ok)) void load({ summarize: true })
    } catch (failure) {
      if (generation !== readFailures.current) return
      setAnswer({ asked, error: failure?.message ?? String(failure) })
    }
    inputRef.current?.focus()
  }
  const when = view?.summary ? ago(view.summary.at, now) : null
  const status = view?.summarizing && view.summary ? t('Updating…')
    : view?.summary && view.fresh ? (when ? t('Updated {time}', { time: when }) : t('Updated just now')) : ''
  const count = view?.sections?.reduce((total, section) => total + section.notes.length, 0) ?? view?.entries.length ?? 0
  const entryCount = count === 1 ? t('1 entry') : t('{count} entries', { count })
  const title = page === 'entries' ? t('All entries') : page === 'history' ? t('Change history')
    : page === 'pending' ? t('Pending proposals') : t('Memory summary')
  const statusText = page === 'entries' ? entryCount : page === 'summary' ? [owner.name, status].filter(Boolean).join(' · ') : ''
  const nativeMemoryLabel = language === 'ja' ? 'メモリタブで開く' : 'Open in Memory tab'
  const busy = answer?.pending === true
  return h('div', { className: 'bt-mem-layer' },
    h('div', { className: 'bt-scrim bt-mem-scrim', onMouseDown: actions.closeMemory }),
    h('div', { className: 'bt-mem', role: 'dialog', 'aria-modal': true, 'aria-label': t("{name}'s memory", { name: owner.name }) },
      h('div', { className: 'bt-mem-head' },
        page !== 'summary' ? h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back to the summary'),
          title: t('Back to the summary'), onClick: backToSummary }, h(ChevronLeftIcon)) : null,
        h('h2', null, title),
        h('span', { className: 'bt-mem-status' }, statusText),
        h('span', { className: 'bt-mem-head-gap' }),
        h('button', { ref: dotsRef, type: 'button', className: 'bt-icon-btn', 'aria-label': t('Memory options'),
          title: t('Memory options'), 'aria-haspopup': 'menu', 'aria-expanded': menuOpen,
          onClick: () => setMenuOpen(open => !open) }, h(DotsIcon)),
        h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Close memory'), title: t('Close memory'), onClick: actions.closeMemory }, h(CloseIcon)),
        menuOpen ? h('div', { ref: menuRef, className: 'bt-menu bt-mem-menu', role: 'menu', 'aria-label': t('Memory options') },
          h('button', { type: 'button', role: 'menuitem', title: t('All entries'), onClick: () => changePage('entries') },
            h('span', { className: 'bt-menu-label' }, t('All entries')), h('span', { className: 'bt-menu-hint' }, String(count))),
          h('button', { type: 'button', role: 'menuitem', title: t('Change history'), onClick: () => changePage('history') },
            h('span', { className: 'bt-menu-label' }, t('Change history'))),
          actions.listProposals ? h('button', { type: 'button', role: 'menuitem', title: t('Pending proposals'), onClick: () => changePage('pending') },
            h('span', { className: 'bt-menu-label' }, t('Pending proposals'))) : null,
          h('button', { type: 'button', role: 'menuitem', title: t('Regenerate summary'),
            disabled: !view?.canSummarize || !view.entries.length || view.summarizing, onClick: regenerate },
            h('span', { className: 'bt-menu-label' }, t('Regenerate summary')))) : null),
      h('div', { className: 'bt-mem-body' },
        error ? h('div', { className: 'bt-mem-failed', role: 'alert' },
          h('span', null, hostText(error)),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void load({ summarize: true }) }, t('Try again'))) : null,
        view === null ? (error ? null : h(Skeleton))
          : page === 'entries' ? (view.sections ? h(Entries, { owner, sections: view.sections, destinations: view.moveTargets ?? [],
              remove, pin, layer, move, tidy: view.tidy, undo, writeLocked }) : h(Skeleton))
            : page === 'history' ? h(History, { key: view.pageContext + ':' + view.fingerprint, owner, readPage: readHistory,
              onReadFailure: refreshAfterDeniedRead, now, undo, writeLocked })
              : page === 'pending' ? h(PendingProposals, { actions, reloadMemory: load })
                : view.canSummarize === false && view.entries.length > 0 && !view.summary
                  ? h('p', { role: 'status', className: 'bt-mem-empty' }, t('Questions and summary are unavailable for this memory.'))
                  : h(Summary, { owner, view, regenerate }),
        actions.openNativeMemory && page !== 'summary' && view ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-mem-native',
          title: nativeMemoryLabel, onClick: actions.openNativeMemory }, nativeMemoryLabel) : null),
      h('div', { className: 'bt-mem-foot' },
        activeWrite?.pending ? h('p', { role: 'status' }, t('Saving…')) : null,
        activeWrite?.error ? h('div', { className: 'bt-mem-failed', role: 'alert' },
          h('span', null, hostText(activeWrite.error)),
          activeWrite.retry ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void change(activeWrite.input) }, t('Try again')) : null) : null,
        view && answer && (!answer.fingerprint || answer.fingerprint === view.fingerprint) ? h(Reply, { answer, dismiss: () => setAnswer(null) }) : null,
        h('form', { className: 'bt-mem-ask', onSubmit: ask },
          h('input', {
            ref: inputRef, className: 'bt-mem-input', value: text, maxLength: 2000, disabled: !view?.canSummarize,
            placeholder: t('Ask or update'), 'aria-label': t("Ask about or update {name}'s memory", { name: owner.name }),
            onChange: event => setText(event.target.value),
          }),
          h('button', { type: 'submit', className: 'bt-mem-send', disabled: !view?.canSummarize || busy || text.trim() === '', 'aria-label': t('Send'), title: t('Send') },
            busy ? h('span', { className: 'bt-mem-spin', 'aria-hidden': true }) : h(ArrowUpIcon))))))
}

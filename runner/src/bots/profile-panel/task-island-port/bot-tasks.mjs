// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fei2411 and the DS Bot contributors.
// Extracted/adapted from ds-bot/src/client/bot-tasks.js at d104d9ca18d69a35460f14e15dff4d553181433a.
// See third_party/dsbot/LICENSE and third_party/dsbot/NOTICE.

import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MarkdownText } from './markdown.mjs'
import { colorOf, inkText, Elapsed, sendsOnEnter, isImeComposing, relativeShort, useTaskStrings, defaultT, useMarkdownLabels } from './task-primitives.mjs'
import { ArrowUpIcon, CheckIcon, ChevronDownIcon, ChevronLeftIcon, ChevronRightIcon } from './icons.mjs'
import { useMorph } from './motion.mjs'
export { TASKS_CSS } from './task-styles.mjs'
export { TaskIslandLocale } from './task-primitives.mjs'

export const ACTIVE_TASK_STATUSES = new Set(['running', 'waiting_work', 'waiting_approval'])

export const isActiveTask = task => task !== undefined && task !== null && ACTIVE_TASK_STATUSES.has(task.status)

const taskSort = (a, b) => {
  const aRank = a.status === 'waiting_approval' ? 0 : isActiveTask(a) ? 1 : 2
  const bRank = b.status === 'waiting_approval' ? 0 : isActiveTask(b) ? 1 : 2
  if (aRank !== bRank) return aRank - bRank
  return (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0)
}

// Background tasks scoped to one conversation:
// - Bot DM: `bot.tasks` without a `roomId`
// - Group chat: all members' tasks whose `roomId === room.id`
export function tasksForChat({ bot, room, roster }) {
  if (room !== undefined) {
    const out = []
    for (const memberId of room.members ?? []) {
      const member = roster?.byId?.[memberId]
      if (!member) continue
      for (const task of member.tasks ?? []) {
        if (task?.roomId === room.id) out.push({ ...task, bot: member, botId: member.id })
      }
    }
    return out.sort(taskSort)
  }
  if (bot !== undefined) {
    return (bot.tasks ?? [])
      .filter(task => task && !task.roomId)
      .map(task => ({ ...task, bot, botId: bot.id }))
      .sort(taskSort)
  }
  return []
}

// Sidebar counts for a Bot DM or a Group chat.
export function taskCountsOf({ bot, room, roster }) {
  const list = tasksForChat({ bot, room, roster })
  let active = 0
  let waitingApproval = 0
  for (const task of list) {
    if (!isActiveTask(task)) continue
    active += 1
    if (task.status === 'waiting_approval') waitingApproval += 1
  }
  return { active, waitingApproval, total: list.length }
}

// Builds the Focus Deck items for one conversation:
// pending approvals first (each linked to its task if any), followed by active tasks
// not already represented by an approval, and finally recent settled tasks when the user
// explicitly focuses one.
export function taskDeckItems({ bot, room, roster, approvals = [], focusTaskId = null, t = defaultT }) {
  const tasks = tasksForChat({ bot, room, roster })
  const taskById = new Map(tasks.map(item => [item.id, item]))
  const items = []
  const coveredTaskIds = new Set()

  for (const entry of approvals) {
    const taskId = entry.kind === 'tool' ? entry.approval?.taskId : undefined
    const task = taskId !== undefined ? taskById.get(taskId) : undefined
    if (task !== undefined) coveredTaskIds.add(task.id)
    const approvalTitle = entry.kind === 'computer-app'
      ? entry.ask?.appName
      : entry.approval?.detail?.text || entry.approval?.taskTitle || task?.title || entry.approval?.tool
    items.push({
      key: `${entry.kind}:${entry.id}`,
      kind: 'approval',
      approvalItem: entry,
      bot: entry.bot ?? task?.bot ?? bot,
      task,
      title: approvalTitle ?? t('Waiting for your approval'),
      at: entry.at ?? task?.startedAt,
    })
  }

  for (const task of tasks) {
    if (coveredTaskIds.has(task.id)) continue
    if (!isActiveTask(task) && task.id !== focusTaskId) continue
    items.push({
      key: `task:${task.id}`,
      kind: 'task',
      bot: task.bot ?? bot,
      task,
      title: task.title,
      at: task.startedAt ?? task.updatedAt,
    })
  }
  return items
}

export function taskStatusLabel(status, t = defaultT) {
  switch (status) {
    case 'running': return t('Running')
    case 'waiting_work': return t('Waiting for teammate')
    case 'waiting_approval': return t('Waiting for approval')
    case 'completed': return t('Done')
    case 'failed': return t('Failed')
    case 'interrupted': return t('Interrupted')
    case 'stopped': return t('Stopped')
    default: return status ?? ''
  }
}

export function taskOriginLabel(origin, t = defaultT) {
  switch (origin) {
    case 'fg-handoff': return t('Moved from chat')
    case 'bot-handoff': return t('Teammate request')
    default: return ''
  }
}

// Header Dynamic Island pod for background tasks: compact bar while closed,
// expanding smoothly inside GoalIsland into a focused single-card pager with
// Left/Right (←/→) stepping, inline approvals, Stop, View details, and follow-up.
export function TaskIslandPod({ bot, room, roster, tasks = tasksForChat({ bot, room, roster }), approvals = [], open = false, focusTaskId = null, targetId, actions }) {
  const { t } = useTaskStrings()
  const active = tasks.filter(isActiveTask)
  if (active.length === 0) return null
  const waiting = Math.max(active.filter(item => item.status === 'waiting_approval').length, approvals.length)
  const needsApproval = waiting > 0
  const label = active.length === 1
    ? active[0].title
    : needsApproval
      ? t('{count} background tasks · {waiting} needs approval', { count: active.length, waiting })
      : t('{count} background tasks running', { count: active.length })
  return h(Fragment, null,
    h('button', {
      type: 'button',
      className: 'bt-task-bar',
      title: label,
      'aria-label': label,
      disabled: !actions.toggleTaskDeck && !actions.openTaskDeck,
      'data-approval': needsApproval || undefined,
      'aria-expanded': open,
      onClick: () => (actions.toggleTaskDeck ? actions.toggleTaskDeck(targetId) : actions.openTaskDeck?.(targetId)),
    },
    h('span', { className: 'bt-task-dot', 'data-status': needsApproval ? 'waiting_approval' : 'running', 'aria-hidden': true }),
    h('span', { className: 'bt-task-bar-label' }, label),
    active.length === 1 && active[0].startedAt
      ? h(Elapsed, { at: active[0].startedAt, className: 'bt-task-bar-time' })
      : h('span', { className: 'bt-task-bar-count' }, active.length),
    h('span', { className: 'bt-goal-chev', 'aria-hidden': true }, h(ChevronDownIcon))),
    open ? h(TaskIslandPanel, { bot, room, roster, approvals, focusTaskId, targetId, actions }) : null)
}

// Expanded Dynamic Island panel (shares GoalIsland's glass surface, body,
// segmented indicator, and footer grammar). Switches cards with Left/Right (←/→).
export function TaskIslandPanel(props) {
  // Foreground switches must not carry drafts or pending actions to the next chat.
  const { targetId, room, bot } = props
  return h(TaskDeck, { ...props, key: JSON.stringify([targetId, room?.id, room?.sessionId, bot?.id, bot?.sessionId]) })
}

function TaskDeck({ bot, room, roster, approvals = [], focusTaskId = null, targetId, actions }) {
  const strings = useTaskStrings()
  const { t, hostText } = strings
  const items = useMemo(
    () => taskDeckItems({ bot, room, roster, approvals, focusTaskId, t }),
    [bot, room, roster, approvals, focusTaskId, t],
  )

  const [index, setIndex] = useState(() => {
    if (!focusTaskId) return 0
    const found = items.findIndex(item => item.task?.id === focusTaskId)
    return found >= 0 ? found : 0
  })
  const [busy, setBusy] = useState(null)
  const inFlight = useRef(false)
  const [drafts, setDrafts] = useState({})
  const [sent, setSent] = useState(null)
  const [failure, setFailure] = useState(null)
  const mounted = useRef(false)
  const bodyRef = useRef(null)
  const sentTimerRef = useRef(null)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      if (sentTimerRef.current) clearTimeout(sentTimerRef.current)
    }
  }, [])

  useEffect(() => {
    if (focusTaskId) {
      const found = items.findIndex(item => item.task?.id === focusTaskId)
      if (found >= 0) { setIndex(found); return }
    }
    setIndex(prev => (items.length === 0 ? 0 : Math.min(prev, items.length - 1)))
  }, [focusTaskId, items.length])

  const selectIndex = useCallback((nextIdx) => {
    if (items.length === 0) return
    if (sentTimerRef.current) { clearTimeout(sentTimerRef.current); sentTimerRef.current = null }
    setSent(null)
    setIndex(((nextIdx % items.length) + items.length) % items.length)
  }, [items.length])

  const step = useCallback((delta) => {
    if (items.length <= 1) return
    selectIndex(index + delta)
  }, [items.length, index, selectIndex])

  useEffect(() => {
    const onKey = (event) => {
      if (items.length <= 1 || event.defaultPrevented || isImeComposing(event)) return
      const typing = event.target instanceof HTMLElement && (event.target.tagName === 'TEXTAREA' || event.target.tagName === 'INPUT' || event.target.isContentEditable)
      if (event.key === 'ArrowLeft' && (!typing || event.altKey)) {
        event.preventDefault()
        selectIndex(index - 1)
      } else if (event.key === 'ArrowRight' && (!typing || event.altKey)) {
        event.preventDefault()
        selectIndex(index + 1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [items.length, index, selectIndex])

  const item = items[index]
  useMorph(bodyRef, item?.key ?? '')
  if (!item) return null

  const ownerBot = item.bot ?? bot
  const task = item.task
  const itemKey = item.key
  const draft = drafts[itemKey] ?? ''
  const error = failure?.key === itemKey ? failure.message : ''
  const sentNote = sent === itemKey ? t('Sent to background task') : ''
  const setDraftFor = (key, updater) => setDrafts(prev => ({ ...prev, [key]: typeof updater === 'function' ? updater(prev[key] ?? '') : updater }))
  const approvalItem = item.kind === 'approval' ? item.approvalItem : null
  const isApproval = approvalItem !== null
  const taskActive = task !== undefined && isActiveTask(task)
  const panelSubject = room?.sessionId ?? room?.id ?? bot?.sessionId ?? bot?.id ?? targetId

  // Lock before React commits disabled controls. Keep replies on their card.
  const run = async (name, invoke, onSuccess, onFailure) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy({ key: itemKey, name })
    setFailure(null)
    try {
      await invoke()
      if (mounted.current) onSuccess?.()
    } catch (err) {
      if (mounted.current) {
        onFailure?.()
        setFailure({ key: itemKey, message: hostText(err?.message ?? String(err)) })
      }
    } finally {
      inFlight.current = false
      if (mounted.current) setBusy(null)
    }
  }
  const pending = name => busy?.key === itemKey && busy.name === name

  const answerApproval = choice => {
    if (!approvalItem) return
    const isApp = approvalItem.kind === 'computer-app'
    const answer = isApp ? actions.computerAppAnswer : actions.answerApproval
    if (typeof answer !== 'function') return
    void run(choice, () => answer.call(actions, isApp ? approvalItem.ask.id : approvalItem.approval.id, choice))
  }

  const stopFocusedTask = () => {
    if (!task || !ownerBot || typeof actions.stopTask !== 'function') return
    void run('stop', () => actions.stopTask(ownerBot.id, task.id))
  }

  const openTaskReader = () => {
    if (!task || !ownerBot || !actions.openTask) return
    actions.closeTaskDeck?.()
    actions.openTask(panelSubject, ownerBot.id, task.id)
  }

  const sendFollowup = () => {
    const text = draft.trim()
    if (text === '' || inFlight.current || !task || !ownerBot || typeof actions.sendTask !== 'function') return
    if (sentTimerRef.current) { clearTimeout(sentTimerRef.current); sentTimerRef.current = null }
    setSent(null)
    setDraftFor(itemKey, '')
    void run('send', () => actions.sendTask(ownerBot.id, task.id, text), () => {
      setSent(itemKey)
      sentTimerRef.current = setTimeout(() => { sentTimerRef.current = null; setSent(null) }, 2200)
    }, () => setDraftFor(itemKey, prev => (prev === '' ? text : prev)))
  }

  const statusKey = isApproval ? 'waiting_approval' : (task?.status ?? 'running')

  return h('div', { className: 'bt-task-panel', role: 'region', 'aria-label': t('Background tasks') },
    h('div', { className: 'bt-goal-body', ref: bodyRef },
      h('div', { className: 'bt-btask-card' },
        h('div', { className: 'bt-btask-head' },
          h('div', { className: 'bt-btask-meta' },
            h('span', { className: 'bt-task-dot bt-btask-dot', 'data-status': statusKey, 'aria-hidden': true }),
            room !== undefined && ownerBot ? h('span', { className: 'bt-btask-who', style: { color: inkText(colorOf(ownerBot)) } }, ownerBot.name) : null,
            h('span', { className: 'bt-btask-status', 'data-status': statusKey }, taskStatusLabel(statusKey, t)),
            task && taskActive && typeof task.startedAt === 'number'
              ? h(Elapsed, { at: task.startedAt, className: 'bt-btask-time' })
              : item.at ? h(Fragment, null, h('span', { className: 'bt-btask-sep', 'aria-hidden': true }, '·'), h('span', { className: 'bt-btask-time' }, relativeShort(item.at, strings))) : null),
          items.length > 1
            ? h('div', { className: 'bt-task-stepper', role: 'group', 'aria-label': t('Background tasks') },
                h('button', { type: 'button', className: 'bt-task-arrow', title: t('Previous item'), 'aria-label': t('Previous item'), onClick: () => step(-1) }, h(ChevronLeftIcon)),
                h('span', { className: 'bt-task-pcount' }, `${index + 1}/${items.length}`),
                h('button', { type: 'button', className: 'bt-task-arrow', title: t('Next item'), 'aria-label': t('Next item'), onClick: () => step(1) }, h(ChevronRightIcon)))
            : null),

        isApproval && approvalItem.kind === 'computer-app'
          ? h('div', { className: 'bt-btask-title' }, t('Allow {name} to use {app}?', { name: ownerBot?.name ?? t('a Bot'), app: approvalItem.ask.appName }))
          : h('div', { className: 'bt-btask-title' }, item.title),

        isApproval && approvalItem.kind === 'tool'
          ? h(Fragment, null,
              approvalItem.approval.reason ? h('div', { className: 'bt-btask-reason' }, approvalItem.approval.reason) : null,
              approvalItem.approval.detail?.code
                ? h('div', { className: 'bt-btask-cmd' },
                    approvalItem.approval.tool ? h('span', { className: 'bt-btask-cmd-tool' }, approvalItem.approval.tool) : null,
                    h('code', { className: 'bt-btask-cmd-code', title: approvalItem.approval.detail.code }, approvalItem.approval.detail.code))
                : null)
          : null,

        !isApproval && task
          ? h(Fragment, null,
              task.error ? h('div', { className: 'bt-btask-err' }, task.error) : null,
              task.summary ? h('div', { className: 'bt-btask-desc' }, task.summary)
                : task.brief && task.brief !== task.title ? h('div', { className: 'bt-btask-desc' }, task.brief) : null)
          : null,

        task && taskActive && !isApproval && typeof actions.sendTask === 'function'
          ? h('div', { className: 'bt-btask-reply' },
              h('textarea', {
                className: 'bt-btask-input',
                rows: 1,
                value: draft,
                disabled: Boolean(busy),
                title: t('Sending to {title}', { title: task.title }),
                placeholder: t('Send follow-up or guidance…'),
                'aria-label': t('Sending to {title}', { title: task.title }),
                onChange: (event) => { setDraftFor(itemKey, event.target.value); if (error) setFailure(null) },
                onKeyDown: (event) => {
                  if (event.key !== 'Enter' || !sendsOnEnter(roster?.prefs) || event.shiftKey || isImeComposing(event)) return
                  event.preventDefault()
                  sendFollowup()
                },
              }),
              h('button', {
                type: 'button',
                className: 'bt-btask-send',
                disabled: Boolean(busy) || draft.trim() === '',
                'aria-busy': pending('send') || undefined,
                title: t('Send'),
                'aria-label': t('Send'),
                onClick: sendFollowup,
              }, h(ArrowUpIcon)))
          : null,

        error ? h('div', { className: 'bt-btask-err', role: 'alert' }, error) : null,
        sentNote ? h('div', { className: 'bt-btask-ok', role: 'status' }, h(CheckIcon), sentNote) : null)),

    h('div', { className: 'bt-goal-foot bt-btask-foot' },
      task
        ? h('button', { type: 'button', className: 'bt-goal-checks', title: t('View details'), disabled: !actions.openTask, onClick: openTaskReader },
            t('View details'),
            h('span', { className: 'bt-task-foot-go', 'aria-hidden': true }, h(ChevronRightIcon)))
        : h('span'),
      h('span', { className: 'bt-goal-facts' },
        isApproval && approvalItem.kind === 'computer-app'
          ? h(Fragment, null,
              h('button', { type: 'button', className: 'bt-btask-btn', disabled: Boolean(busy) || !actions.computerAppAnswer, 'aria-busy': pending('deny') || undefined, title: t('Deny'), onClick: () => answerApproval('deny') }, t('Deny')),
              h('button', { type: 'button', className: 'bt-btask-btn', disabled: Boolean(busy) || !actions.computerAppAnswer, 'aria-busy': pending('once') || undefined, title: t('This time'), onClick: () => answerApproval('once') }, t('This time')),
              h('button', { type: 'button', className: 'bt-btask-btn is-primary', disabled: Boolean(busy) || !actions.computerAppAnswer, 'aria-busy': pending('always') || undefined, title: t('Always'), onClick: () => answerApproval('always') }, t('Always')))
          : isApproval
            ? h(Fragment, null,
                h('button', { type: 'button', className: 'bt-btask-btn', disabled: Boolean(busy) || !actions.answerApproval, 'aria-busy': pending('reject') || undefined, title: t('Reject'), onClick: () => answerApproval('reject') }, t('Reject')),
                h('button', { type: 'button', className: 'bt-btask-btn is-primary', disabled: Boolean(busy) || !actions.answerApproval, 'aria-busy': pending('allow') || undefined, title: t('Allow once'), onClick: () => answerApproval('allow') }, t('Allow once')))
            : taskActive
              ? h('button', { type: 'button', className: 'bt-btask-btn is-danger', disabled: Boolean(busy) || !actions.stopTask, 'aria-busy': pending('stop') || undefined, title: t('Stop'), onClick: stopFocusedTask }, t('Stop'))
              : null)))
}

// Right-panel read-only task transcript viewer (reuses BotPanel).
// Never switches `bot.sessionId`.
export function TaskReaderView(props) {
  const { bot, task } = props
  if (!bot || !task) return null
  return h(TaskReader, { ...props, key: JSON.stringify([bot.id, bot.sessionId, task.roomId, task.id]) })
}

// Native TaskReader pages cover 64 log positions, even if some positions do
// not project a row. throughSeq pins the latest end; cursors stay opaque.
const readerPageSize = 64
const pageStart = end => Math.max(1, end - readerPageSize + 1)
const pageItems = page => page.items.map(item => withSession(item, page))
const earlierPage = (page, before) => page.cursor ? { cursor: page.cursor, before, through: page.throughSeq } : null
const snapshotOf = page => ({
  items: pageItems(page), through: page.throughSeq, anchor: page.cursor ?? null,
  earlier: earlierPage(page, pageStart(page.throughSeq)), visibility: page.visibilityEpoch,
})
const seqKey = item => Number.isInteger(item.seq) ? JSON.stringify([item.sessionId ?? '', item.seq]) : null

function prependPage(snapshot, page, earlier) {
  if (snapshot.visibility && page.visibilityEpoch !== snapshot.visibility) throw new Error('The task reader is unavailable.')
  const items = pageItems(page)
  if (earlier.through === undefined) {
    // The legacy port may return overlapping rows and multiple session parts.
    const seen = new Set(snapshot.items.map(seqKey).filter(Boolean))
    const unique = items.filter(item => {
      const key = seqKey(item)
      if (key === null) return true
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    return { ...snapshot, items: [...unique, ...snapshot.items], earlier: earlierPage(page) }
  }
  if (page.throughSeq !== earlier.through) throw new Error('The task reader is unavailable.')
  const from = pageStart(earlier.before - 1)
  // Replace the whole covered range, not just the returned rows. Gaps in a
  // projection are not evidence that the old rows are still visible.
  return { ...snapshot, earlier: earlierPage(page, from), items: [
    ...snapshot.items.filter(item => item.seq < from),
    ...items,
    ...snapshot.items.filter(item => item.seq >= earlier.before),
  ] }
}

function carryHistory(previous, next) {
  const from = pageStart(next.through)
  return { ...next, items: [...previous.items.filter(item => item.seq < from), ...next.items],
    // A jump larger than one page leaves an unread gap. Page back from the
    // new end to fill it; explicit paging replaces overlaps by range.
    earlier: from > previous.through + 1 ? next.earlier : previous.earlier,
  }
}

function TaskReader({ bot, task, actions }) {
  const strings = useTaskStrings()
  const { t, hostText } = strings
  const labels = useMarkdownLabels(t)
  const [snapshot, setSnapshot] = useState(null)
  const snapshotRef = useRef(null)
  const publish = useCallback(next => { snapshotRef.current = next; setSnapshot(next) }, [])
  const [showSteps, setShowSteps] = useState(false)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState('')
  const latestInFlight = useRef(null)
  const olderInFlight = useRef(null)
  const resetEarlier = useCallback((locked = false) => {
    olderInFlight.current = null
    setLoadingMore(locked)
  }, [])
  const stopInFlight = useRef(false)
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const reqGenRef = useRef(0)
  const mountedRef = useRef(true)
  const botId = bot?.id
  const taskId = task?.id
  const active = isActiveTask(task)
  const nativeVisibility = Boolean(snapshot?.visibility)

  useLayoutEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadLatest = useCallback(async (quiet = false, gen = reqGenRef.current) => {
    const readTask = actionsRef.current?.readTask
    if (typeof readTask !== 'function') { setLoading(false); return }
    if (latestInFlight.current?.checking) resetEarlier()
    const request = { checking: false }
    latestInFlight.current = request
    const current = () => mountedRef.current && gen === reqGenRef.current && latestInFlight.current === request
    const read = cursor => readTask(botId, taskId, cursor, showSteps)
    if (!quiet) setLoading(true)
    try {
      const prior = snapshotRef.current
      const known = quiet && prior?.visibility ? { visibilityEpoch: prior.visibility, throughSeq: prior.through } : undefined
      const page = await (known ? readTask(botId, taskId, undefined, showSteps, known) : read(undefined))
      if (!current()) return
      if (page.unchanged) {
        if (!known || page.visibilityEpoch !== known.visibilityEpoch || page.throughSeq !== known.throughSeq) {
          throw new Error('The task reader is unavailable.')
        }
        setError('')
        return
      }
      let next = snapshotOf(page)
      const previous = snapshotRef.current
      if (previous?.visibility || next.visibility) {
        if (previous?.visibility && previous.visibility === next.visibility && previous.through <= next.through) {
          next = carryHistory(previous, next)
        }
      } else if (previous?.anchor && previous.anchor === next.anchor && previous.through === next.through && next.through !== undefined) {
        // Identical native cursor and bounds: the visibility binding matches.
        next = carryHistory(previous, next)
      } else if (previous?.through > 0 && previous.through < next.through && next.earlier &&
          (previous.anchor || next.earlier.before <= readerPageSize + 1)) {
        request.checking = true
        resetEarlier(true)
        try {
          if (previous.anchor) {
            // The native server rejects this cursor if the selection or any
            // rewind/withhold changed. throughSeq growth alone proves nothing.
            const proof = await read(previous.anchor)
            if (proof.throughSeq !== previous.through) throw new Error('The task reader is unavailable.')
            next = carryHistory(previous, next)
          } else {
            // No old cursor to verify. One fresh page can cover the beginning
            // here; never promote the unverified old rows into the new view.
            next = prependPage(next, await read(next.earlier.cursor), next.earlier)
          }
        } catch {
          if (!current()) return
          // Do not use even the new head: it may predate the failed check.
          publish(null)
          setLoading(true)
          next = snapshotOf(await read())
        }
      }
      if (!current()) return
      if (next.earlier !== snapshotRef.current?.earlier) resetEarlier()
      publish(next)
      setError('')
    } catch (err) {
      if (!current()) return
      resetEarlier()
      publish(null)
      setError(hostText(err?.message ?? String(err)))
    } finally {
      if (current()) {
        latestInFlight.current = null
        if (request.checking) resetEarlier()
        setLoading(false)
      }
    }
  }, [botId, taskId, showSteps, hostText, publish, resetEarlier])

  useLayoutEffect(() => {
    reqGenRef.current += 1
    const gen = reqGenRef.current
    latestInFlight.current = null
    resetEarlier()
    setError('')
    publish(null)
    void loadLatest(false, gen)
  }, [loadLatest, publish, resetEarlier])

  const latestLoader = useRef(loadLatest)
  latestLoader.current = loadLatest
  const wasActiveRef = useRef(active)
  useEffect(() => {
    if (wasActiveRef.current && !active) void loadLatest(true, reqGenRef.current)
    wasActiveRef.current = active
    if (active || nativeVisibility) {
      const timer = setInterval(() => {
        if (latestInFlight.current === null) void loadLatest(true, reqGenRef.current)
      }, 2500)
      return () => clearInterval(timer)
    }
    return undefined
  }, [active, nativeVisibility, loadLatest])

  const earlier = snapshot?.earlier

  const loadEarlier = async () => {
    const readTask = actionsRef.current?.readTask
    if (!earlier || earlier !== snapshotRef.current?.earlier || olderInFlight.current ||
        latestInFlight.current?.checking || typeof readTask !== 'function') return
    const request = {}
    olderInFlight.current = request
    const current = () => mountedRef.current && olderInFlight.current === request
    setError('')
    setLoadingMore(true)
    try {
      const prev = await readTask(botId, taskId, earlier.cursor, showSteps)
      if (!current()) return
      publish(prependPage(snapshotRef.current, prev, earlier))
    } catch (err) {
      if (!current()) return
      // The cursor may have been revoked. An already-issued head read cannot
      // restore its snapshot after this refusal, even if it arrives later.
      latestInFlight.current = null
      publish(null)
      setLoading(false)
      setError(hostText(err?.message ?? String(err)))
    } finally {
      if (current()) resetEarlier()
    }
  }

  const stop = async () => {
    const stopTask = actionsRef.current?.stopTask
    if (stopInFlight.current || !stopTask) return
    stopInFlight.current = true
    setStopping(true)
    setError('')
    try {
      await stopTask(botId, taskId)
      if (mountedRef.current) await latestLoader.current(true)
    } catch (err) {
      if (mountedRef.current) setError(hostText(err?.message ?? String(err)))
    } finally {
      stopInFlight.current = false
      if (mountedRef.current) setStopping(false)
    }
  }

  const items = snapshot?.items ?? []
  const preview = snapshot && snapshot.through === undefined ? task.summary || task.brief : null
  const origin = taskOriginLabel(task.origin, t)
  const hasBotReply = items.some(entry => entry.kind === 'bot')

  return h('div', { className: 'bt-tread' },
    h('div', { className: 'bt-tread-head' },
      h('div', { className: 'bt-tread-top' },
        h('button', { type: 'button', className: 'bt-icon-btn bt-tread-back', 'aria-label': t('Back to details'), title: t('Back to details'), onClick: () => actions.closeTask?.() }, h(ChevronLeftIcon)),
        h('span', { className: 'bt-task-dot', 'data-status': task.status, 'aria-hidden': true }),
        h('span', { className: 'bt-tread-title', title: task.title }, task.title),
        active ? h('button', { type: 'button', className: 'bt-tread-pill is-danger', disabled: stopping || !actions.stopTask, 'aria-busy': stopping || undefined, title: t('Stop'), onClick: () => { void stop() } }, t('Stop')) : null),
      h('div', { className: 'bt-tread-bar' },
        h('div', { className: 'bt-tread-sub' },
          h('span', { className: 'bt-btask-status', 'data-status': task.status }, taskStatusLabel(task.status, t)),
          active && typeof task.startedAt === 'number'
            ? h(Elapsed, { at: task.startedAt, className: 'bt-btask-time' })
            : task.endedAt ? h(Fragment, null, h('span', { className: 'bt-tread-sep', 'aria-hidden': true }, '·'), h('span', { className: 'bt-btask-time' }, relativeShort(task.endedAt, strings))) : null,
          origin ? h(Fragment, null, h('span', { className: 'bt-tread-sep', 'aria-hidden': true }, '·'), h('span', null, origin)) : null),
        h('div', { className: 'bt-tread-controls' },
          h('button', {
            type: 'button',
            className: `bt-tread-pill${showSteps ? ' is-on' : ''}`,
            'aria-pressed': showSteps,
             title: showSteps ? t('Hide steps') : t('Show steps'),
            onClick: () => setShowSteps(value => !value),
          }, showSteps ? t('Hide steps') : t('Show steps'))))),

    error ? h('div', { className: 'bt-tread-err', role: 'alert' }, error) : null,

    h('div', { className: 'bt-tread-scroll' },
      earlier
        ? h('button', { type: 'button', className: 'bt-tread-more', disabled: loadingMore, title: t('Load earlier'), onClick: () => { void loadEarlier() } },
            loadingMore ? t('Loading…') : t('Load earlier'))
        : null,
      loading && items.length === 0
        ? h('div', { className: 'bt-tread-empty' }, t('Loading…'))
        : items.length === 0
          ? h('div', { className: 'bt-tread-empty' }, preview || t('No messages yet'))
          : items.map((entry, idx) => {
              const key = `${entry.seq ?? 'x'}:${entry.kind}:${idx}`
              if (entry.kind === 'task-brief') {
                return h('div', { key, className: 'bt-tread-brief' },
                  entry.name ? h('div', { className: 'bt-tread-brief-from' }, entry.name) : null,
                  h('div', { className: 'bt-tread-brief-text' }, entry.text ?? ''))
              }
              if (entry.kind === 'user') {
                return h('div', { key, className: 'bt-tread-row is-user' },
                  h('div', { className: 'bt-tread-user' }, entry.text ?? ''))
              }
              if (entry.kind === 'steps') {
                const tools = Array.isArray(entry.tools) ? entry.tools : []
                if (!showSteps || tools.length === 0) return null
                return h('div', { key, className: 'bt-tread-steps' },
                  tools.map((tool, sIdx) => h('div', { key: sIdx, className: 'bt-tread-step', 'data-ok': tool.ok === false ? 'false' : undefined },
                    h('span', { className: 'bt-tread-step-dot', 'aria-hidden': true }),
                    h('span', { className: 'bt-tread-step-name' }, tool.label || tool.name || 'tool'))))
              }
              if (entry.kind === 'bot') {
                return entry.text
                  ? h('div', { key, className: 'bt-tread-row is-bot' },
                      h('div', { className: 'bt-tread-bot' }, h(MarkdownText, { text: entry.text, labels, variant: 'compact' })))
                  : null
              }
              if (entry.text) {
                return h('div', { key, className: 'bt-tread-event' }, entry.text)
              }
              return null
            }),
      active && !loading && !hasBotReply
        ? h('div', { className: 'bt-tread-live' },
            h('span', { className: 'bt-task-dot', 'data-status': task.status, 'aria-hidden': true }),
            h('span', null, taskStatusLabel(task.status, t)))
        : null))
}

// Pages may come from different parts with the same sequence numbers.
const withSession = (item, page) => item.sessionId || !page?.sessionId ? item : { ...item, sessionId: page.sessionId }

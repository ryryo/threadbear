// Adapted from DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a, ds-bot/src/client/new-chat.js.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.
// Threadbear: use the pinned baseline and injected surfaces; guard CEF IME, repeated dispatch and stale panes.
import { createElement as h, useLayoutEffect, useRef, useState } from 'react'
import { PlusIcon, PeopleIcon, ArrowUpIcon } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/icons.js'
import { AdminStar, BotMark } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/mark.js'
import { useEscape } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/overlay-hooks.js'
import { QUICK_EDGES, useFlip, useGlide, useMorph } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/motion.js'
import { t } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/i18n.js'
import { isImeComposing, sendsOnEnter } from './enter-key.mjs'
import { PasteCard, foldPastedText } from './paste-card.mjs'

export { NEW_CHAT_PASTE_CSS } from './paste-card.mjs'

export function NewChat({ mode, sectionId = null, paneLeft, roster, actions, CreateBot, FishLogo }) {
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState([])
  const [group, setGroup] = useState(mode === 'group')
  // A new group chat picks its admin first, then the other members.
  const [admin, setAdmin] = useState(null)
  const [message, setMessage] = useState('')
  // A long paste waits here as a card; it goes with the message whole.
  const [pasted, setPasted] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [cursor, setCursor] = useState(0)
  // The Create Bot form, opened straight from 'create' mode or from the list.
  const [draft, setDraft] = useState(mode === 'create' ? { name: '', fromList: false, sectionId } : null)
  const currentDraft = useRef(draft)
  const inputRef = useRef(null)
  const messageRef = useRef(null)
  const draftText = () => `${message}${pasted?.text ?? ''}`
  // A CEF pane can be dismissed or replaced while an owner action awaits its receipt.
  const activePane = useRef(true)
  const inFlight = useRef(false)
  useLayoutEffect(() => {
    activePane.current = true
    return () => { activePane.current = false }
  }, [])
  const close = () => {
    if (!activePane.current) return
    activePane.current = false
    actions.closeOverlay()
  }
  const open = id => {
    if (!activePane.current) return
    actions.openSession(id)
    close()
  }
  const runOption = option => {
    if (activePane.current && !inFlight.current) option.run()
  }
  useEscape(close)
  const wanted = query.trim().toLowerCase()
  const matches = roster.bots.filter(bot => !picked.includes(bot.id) && bot.id !== admin && (wanted === '' || bot.name.toLowerCase().includes(wanted) || (bot.role ?? '').toLowerCase().includes(wanted)))
  const choosingAdmin = group && admin === null
  const exact = roster.bots.some(bot => bot.name.toLowerCase() === wanted)
  const pickedBots = picked.map(id => roster.byId[id]).filter(Boolean)
  const run = async (task) => {
    if (!activePane.current || inFlight.current) return
    inFlight.current = true
    setError('')
    setBusy(true)
    try { await task() } catch (failure) {
      if (activePane.current) setError(failure?.message ?? String(failure))
    } finally {
      inFlight.current = false
      if (activePane.current) setBusy(false)
    }
  }
  const pick = (bot) => {
    setPicked(current => [...current, bot.id])
    setQuery('')
    setCursor(0)
    inputRef.current?.focus()
  }
  const chooseAdmin = (bot) => {
    setAdmin(bot.id)
    setQuery('')
    setCursor(0)
    inputRef.current?.focus()
  }
  const openBot = bot => run(async () => {
    if (choosingAdmin) { chooseAdmin(bot); return }
    if (group || picked.length > 0) { pick(bot); return }
    if (bot.hidden || (sectionId && bot.sectionId !== sectionId)) {
      await actions.setFlags(bot.id, { ...(bot.hidden ? { hidden: false } : {}), ...(sectionId ? { sectionId } : {}) })
    }
    if (!activePane.current) return
    if (draftText().trim()) await actions.send(bot.id, draftText().trim())
    open(bot.id)
  })
  const createBot = () => {
    setError('')
    currentDraft.current = { name: query.trim() !== '' && !exact ? query.trim() : '', fromList: true, sectionId }
    setDraft(currentDraft.current)
  }
  // Close first: closing the new-chat pane keeps the details panel, while closing
  // nothing would clear it.
  const created = (bot) => {
    if (!activePane.current || currentDraft.current !== draft) return
    close()
    actions.openSession(bot.id)
    actions.showDetails(bot.id, 'settings')
  }
  // The admin and at least one more Bot make a group; a message typed below goes with it,
  // else the admin opens by asking what the group is for.
  const makeGroup = async () => {
    if (admin === null || picked.length === 0) return
    const text = draftText().trim()
    const room = await actions.createRoom([admin, ...picked], { admin, ...(sectionId ? { sectionId } : {}), ...(text ? {} : { greet: true }) })
    if (!activePane.current) return
    if (text) await actions.send(room.id, text)
    open(room.id)
  }
  const createGroup = () => run(makeGroup)
  const sendMessage = () => run(async () => {
    const text = draftText().trim()
    if (group && admin !== null) { await makeGroup(); return }
    if (text === '' || picked.length === 0) return
    if (picked.length === 1) {
      if (sectionId) await actions.setFlags(picked[0], { sectionId })
      if (!activePane.current) return
      await actions.send(picked[0], text)
      open(picked[0])
      return
    }
    const room = await actions.createRoom(picked, sectionId ? { sectionId } : {})
    if (!activePane.current) return
    await actions.send(room.id, text)
    open(room.id)
  })
  const options = []
  if (!group && picked.length === 0 && mode !== 'search' && wanted === '') {
    options.push({ key: 'new', icon: h(PlusIcon), label: t('Create new Bot'), run: createBot })
    options.push({ key: 'group', icon: h(PeopleIcon), label: t('Create group chat'), run: () => { setGroup(true); setCursor(0); inputRef.current?.focus() } })
    // A team holds at most one DSH Agent; the entry exists only while there is none.
    if ((roster.agents ?? []).length === 0 && actions.addAgent) {
      options.push({ key: 'agent', icon: h(FishLogo, { size: 16 }), label: t('Add DSH Agent'), run: () => run(async () => { await actions.addAgent(); close() }) })
    }
  }
  for (const bot of matches) {
    options.push({ key: bot.id, bot, label: bot.name, hint: choosingAdmin ? t('Make admin') : group || picked.length > 0 ? t('Add to group chat') : undefined, run: () => openBot(bot) })
  }
  if (wanted !== '' && !exact && mode !== 'search') options.push({ key: 'create', icon: h(PlusIcon), label: t('Create new Bot “{name}”', { name: query.trim() }), run: createBot })
  const active = Math.min(cursor, Math.max(options.length - 1, 0))
  const listed = options.map(option => option.key).join('\n')
  const glide = useGlide(`${active}\n${listed}`, { axis: 'y', ...QUICK_EDGES })
  useFlip(glide.box, listed, '[data-flip]')
  const drop = useRef(null)
  useMorph(drop, listed)
  if (draft) {
    return h('div', { className: 'bt-pane', style: { left: paneLeft } },
      h(CreateBot, {
        roster, actions: { ...actions, closeOverlay: close }, start: draft, brief: draftText().trim(), canGoBack: draft.fromList,
        onBack: draft.fromList ? () => {
          if (!activePane.current || currentDraft.current !== draft) return
          currentDraft.current = null
          setDraft(null)
          setTimeout(() => { if (activePane.current) inputRef.current?.focus() })
        } : close,
        onCreated: created,
      }))
  }
  const adminBot = admin === null ? undefined : roster.byId[admin]
  const recipients = adminBot ? [adminBot, ...pickedBots] : pickedBots
  const placeholder = recipients.length > 0 ? t('Message {name}', { name: recipients.map(bot => bot.name).join(t(' and ')) }) : t('Message Bot')
  const unpick = () => {
    if (picked.length > 0) setPicked(current => current.slice(0, -1))
    else if (admin !== null) setAdmin(null)
  }
  return h('div', { className: 'bt-pane', style: { left: paneLeft } },
    h('div', { className: 'bt-newchat', role: 'dialog', 'aria-busy': busy || undefined, 'aria-label': mode === 'search' ? t('Search') : t('New chat') },
      h('div', { className: 'bt-to-wrap' },
        h('div', { className: 'bt-to' },
          h('span', { className: 'bt-to-label' }, t('To:')),
          adminBot ? h('span', { key: adminBot.id, className: 'bt-token bt-token-admin', title: t('Admin') },
            h(BotMark, { bot: adminBot, size: 16 }), adminBot.name, h(AdminStar),
            h('button', { type: 'button', 'aria-label': t('Remove {name}', { name: adminBot.name }), title: t('Remove {name}', { name: adminBot.name }), onClick: () => setAdmin(null) }, '×')) : null,
          choosingAdmin ? h('span', { className: 'bt-to-star', 'aria-hidden': true }, h(AdminStar)) : null,
          pickedBots.map(bot => h('span', { key: bot.id, className: 'bt-token' },
            h(BotMark, { bot: bot, size: 16 }), bot.name,
            h('button', { type: 'button', 'aria-label': t('Remove {name}', { name: bot.name }), title: t('Remove {name}', { name: bot.name }), onClick: () => setPicked(current => current.filter(id => id !== bot.id)) }, '×'))),
          h('input', {
            ref: inputRef, autoFocus: true, value: query, 'aria-label': t('Recipient'), title: t('Recipient'),
            placeholder: mode === 'search' ? t('Search Bots…') : choosingAdmin ? t('Choose the group admin') : group ? t('Who to chat with…') : t('Start a chat with…'),
            onChange: (event) => { setQuery(event.target.value); setCursor(0) },
            onKeyDown: (event) => {
              if (isImeComposing(event)) return
              if (event.key === 'ArrowDown') { event.preventDefault(); setCursor(Math.min(active + 1, options.length - 1)) }
              else if (event.key === 'ArrowUp') { event.preventDefault(); setCursor(Math.max(active - 1, 0)) }
              else if (event.key === 'Enter' && options[active]) { event.preventDefault(); runOption(options[active]) }
              else if (event.key === 'Backspace' && query === '') unpick()
            },
          }),
          group && admin !== null ? h('button', {
            type: 'button', className: 'bt-send bt-to-create', disabled: busy || picked.length === 0,
            title: picked.length === 0 ? t('Add at least one more Bot') : t('Create group chat'), onClick: createGroup,
          }, t('Create group chat')) : null,
          h('button', { type: 'button', className: 'bt-x', 'aria-label': t('Close new chat'), title: t('Close new chat'), onClick: close }, '×')),
        h('div', { ref: drop, className: 'bt-drop' }, h('div', { ref: glide.box, role: 'listbox', 'aria-label': t('Recipients'), className: 'bt-drop-list' },
        h('span', { ref: glide.thumb, className: 'bt-thumb', 'aria-hidden': true }),
        options.length === 0 ? h('div', { className: 'bt-hint' }, mode === 'search' ? t('No Bots match') : t('Type a name to create a Bot'))
          : options.map((option, index) => h('button', {
              key: option.key, type: 'button', role: 'option', className: 'bt-option', 'aria-selected': index === active, 'data-flip': option.key,
              'aria-disabled': busy || undefined, title: option.label,
              onMouseEnter: () => setCursor(index),
              onClick: () => runOption(option),
            },
            option.bot ? h(BotMark, { bot: option.bot, size: 22 }) : h('span', { className: 'bt-option-icon' }, option.icon),
            h('span', { className: 'bt-option-label' }, option.label),
            option.hint && index === active ? h('span', { className: 'bt-option-hint' }, option.hint) : null))))),
      h('div', { className: 'bt-nc-spacer' }),
      error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
      h('div', { className: 'bt-nc-compose' },
        pasted === null ? null : h('div', { className: 'bt-paste-dock' }, h(PasteCard, {
          text: pasted.text,
          onPutBack: () => { setMessage(current => `${current}${pasted.text}`); setPasted(null); messageRef.current?.focus() },
          onRemove: () => setPasted(null),
        })),
        h('div', { className: 'bt-nc-card' },
          h('span', { className: 'bt-nc-plus', 'aria-hidden': true }, h(PlusIcon)),
          h('textarea', {
            ref: messageRef, rows: 1, value: message, placeholder, 'aria-label': placeholder, title: placeholder,
            onChange: event => setMessage(event.target.value),
            onPaste: (event) => {
              if ((event.clipboardData?.files?.length ?? 0) > 0) return
              const kept = foldPastedText(event.clipboardData?.getData('text/plain') ?? '')
              if (kept === null) return
              event.preventDefault()
              setPasted({ text: kept })
            },
            onKeyDown: (event) => {
              if (event.key === 'Enter' && sendsOnEnter(roster.prefs) && !event.shiftKey && !isImeComposing(event)) { event.preventDefault(); void sendMessage() }
            },
          }),
          h('button', { type: 'button', className: 'bt-nc-send', 'aria-label': t('Send message'), title: t('Send message'), disabled: busy || draftText().trim() === '' || picked.length === 0, onClick: sendMessage }, h(ArrowUpIcon))))))
}

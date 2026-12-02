// Derived from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a.
// Copyright 2026 Fei2411 and the DS Bot contributors.
// SPDX-License-Identifier: Apache-2.0
// Modified for Threadbear: explicit recall uses pre-authorized Markdown snapshots
// instead of the DS Bot host, lookup and file cache.

import { MAIN, MEMORY_LIMITS, bodySize, cleanTopic, formatEntry, parseMemory, squash } from './memory-entries.js'
import { rankEntries } from './memory-search.js'

// ds-bot/src/host/memory.js L50, L64, L505, L525, L583–584, L1242.
const RECALL_MAX = 30
const QUERY_TERMS_MAX = 6
const sizeNote = (file, mainLimit) => (file.topic === undefined ? `${MAIN}: ${bodySize(file)} of ${mainLimit} characters` : `${file.file}: ${file.content.length} of ${MEMORY_LIMITS.topic} characters`)
const capital = text => text[0].toUpperCase() + text.slice(1)
const allEntries = files => files.flatMap(file => file.entries.map(entry => ({ ...entry, file })))

export function memoryRecallSource(kind, botName) {
  return {
    tag: kind === 'team' ? 'team' : kind === 'group' ? 'group' : kind === 'own' ? 'yours' : botName ?? '?',
    label: kind === 'team' ? 'the team memory' : kind === 'group' ? 'the group memory' : kind === 'own' ? 'your memory' : `${botName ?? 'that Bot'}'s memory`,
  }
}

// memory.js L159–167, L204–213: resident first, then topics in the caller's order.
const parsedFile = (topic, content) => ({ topic, file: topic === undefined ? MAIN : `${topic}.md`, content, ...parseMemory(content) })

// memory.js L1260–1314. Only the source of `loaded` is replaced: no lookups or I/O here.
export function memoryRecall(snapshots, args = {}) {
  const wantsTopic = args.topic !== undefined && String(args.topic).trim() !== ''
  const query = String(args.query ?? '').trim().slice(0, 120)
  const searching = !wantsTopic && query !== ''
  const loaded = snapshots.map(({ tag, label, mainLimit, main, topics }) => {
    const files = [parsedFile(undefined, main), ...topics.map(({ topic, content }) => parsedFile(topic, content))]
    return { tag, label, mainLimit, files, entries: searching ? allEntries(files) : undefined }
  })
  if (wantsTopic) {
    const topic = cleanTopic(args.topic)
    for (const { mainLimit, label, files } of loaded) {
      const file = files.find(item => item.topic === topic)
      if (file !== undefined) return `Topic [[${topic}]] in ${label} (${sizeNote(file, mainLimit)}):\n${file.content.trim() || '(empty)'}`
    }
    const known = loaded.flatMap(({ tag, files }) => files.filter(file => file.topic).map(file => `[[${file.topic}]] (${tag})`))
    return `No topic [[${String(args.topic).slice(0, 60)}]] there. Topics: ${known.join(', ') || 'none yet'}.`
  }
  const where = (tag, file) => `${tag} · ${file.topic === undefined ? MAIN : `[[${file.topic}]]`}`
  if (!searching) {
    return loaded.map(({ mainLimit, tag, label, files }) => {
      const [main, ...topics] = files
      return [
        `${capital(label)}: ${MAIN} has ${main.entries.length} entries (${sizeNote(main, mainLimit)})${topics.length > 0 ? `; topics ${topics.map(file => `[[${file.topic}]] (${file.entries.length})`).join(', ')}` : '; no topics'}.`,
        ...main.entries.map(entry => `[${where(tag, main)}] ${formatEntry(entry.text, entry.meta).slice(2)}`),
      ].join('\n')
    }).join('\n\n')
  }
  // The cap is on the user's own words, each counted once, so a long phrase's
  // pairs do not push its end or later words out. A run of Han characters has
  // no spaces to split on: the word itself is a term, so an entry holding the
  // whole phrase outranks one holding only its parts; its character pairs
  // stand for the words inside it, and a Latin part of a mixed word is a
  // term too.
  const words = [...new Set(squash(query).split(' ').filter(Boolean))].slice(0, QUERY_TERMS_MAX)
  const terms = [...new Set(words.flatMap((word) => {
    if (!/[\u4e00-\u9fff]/.test(word)) return [word]
    const parts = new Set(word.match(/[a-z0-9]+/g) ?? [])
    for (const run of word.match(/[\u4e00-\u9fff]{2,}/g) ?? []) for (let at = 0; at + 1 < run.length; at += 1) parts.add(run.slice(at, at + 2))
    return [word, ...parts]
  }))]
  const scored = loaded.flatMap(({ tag, entries }) => entries.map((entry) => {
    const hay = squash(`${entry.text} ${entry.file.topic ?? ''}`)
    return { entry, tag, count: terms.filter(term => hay.includes(term)).length }
  })).filter(hit => hit.count > 0)
  const every = scored.filter(hit => hit.count === terms.length)
  const scores = new Map(rankEntries(scored.map(hit => hit.entry), query).map(hit => [hit.entry, hit.score]))
  const hits = (every.length > 0 ? every : scored).sort((a, b) => b.count - a.count || (scores.get(b.entry) ?? 0) - (scores.get(a.entry) ?? 0)).slice(0, RECALL_MAX)
  const names = loaded.map(item => item.label)
  const labels = names.length > 2 ? `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}` : names.join(' and ')
  if (hits.length === 0) return `Nothing in ${labels} mentions "${query}". Use read_thread without a thread id for recent messages in this conversation.`
  return [
    every.length > 0 ? `Entries with "${query}" in ${labels}:` : `No entry has all of "${query}"; entries with the most of these words:`,
    ...hits.map(({ entry, tag }) => `[${where(tag, entry.file)}] ${formatEntry(entry.text, entry.meta).slice(2)}`),
  ].join('\n')
}

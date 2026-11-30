// Derived from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/src/host/memory.js. Copyright 2026 Fei2411 and the DS Bot contributors.
// SPDX-License-Identifier: Apache-2.0
// Modified for Threadbear: extract the team layer calculation and resident delta
// from the host. The caller owns a settled snapshot, the date, and publication.
import { createHash } from 'node:crypto';
import {
  addLink, bodySize, cleanTopic, EMPTY_MAIN, entryId, HEADING, insertEntry, isExpired, isPinned,
  joinLines, MAIN, matchEntries, MEMORY_LIMITS, NO_MATCH, parseMemory, removeLink, TEAM_SHARED,
} from './memory-entries.js';

const OVERFLOW = 'earlier';
const bodyOf = lines => bodySize(parseMemory(joinLines(lines)));
const writeStep = (path, text) => ({ action: 'write', path, text });
const removeStep = path => ({ action: 'remove', path });
const overflowName = at => (at === 1 ? OVERFLOW : `${OVERFLOW}-${at}`);

function placeMoved(files, moved) {
  const placed = new Map();
  let at = 1;
  let size = files.find(file => file.topic === overflowName(at))?.content.length ?? 0;
  for (const line of moved) {
    while (size > 0 && size + line.length + 1 > MEMORY_LIMITS.topic) {
      at += 1;
      size = files.find(file => file.topic === overflowName(at))?.content.length ?? 0;
    }
    placed.set(overflowName(at), [...placed.get(overflowName(at)) ?? [], line]);
    size += line.length + 1;
  }
  return placed;
}

// `keep` is the line this change writes, which is not the one to move.
export function makeRoom(files, limit, lines, keep, today) {
  const main = files[0];
  let kept = lines;
  let moved = [];
  let placed = new Map();
  // Use the draft index: promoting the last entry of `earlier` removes its link,
  // but the overflow can reuse that same topic in this change.
  const links = parseMemory(joinLines(lines)).links;
  const linked = () => [...placed.keys()].filter(name => !links.includes(name)).reduce((list, name) => addLink(list, name), kept);
  // A file already past its size (edited by hand) may still shrink.
  const grew = bodyOf(lines) > bodySize(main);
  while (grew && bodyOf(linked()) > limit) {
    const entries = parseMemory(joinLines(kept)).entries.filter(entry => kept[entry.line] !== keep && !isPinned(entry));
    if (entries.length === 0) break;
    const age = entry => (isExpired(entry, today) ? '' : String(entry.meta.added ?? ''));
    const oldest = entries.reduce((a, b) => (age(b) < age(a) ? b : a));
    moved = [...moved, kept[oldest.line]];
    kept = kept.filter((_line, at) => at !== oldest.line);
    placed = placeMoved(files, moved);
  }
  const steps = [...placed].map(([name, entries]) => {
    const file = files.find(item => item.topic === name);
    const base = file === undefined || file.lines.length === 0 ? parseMemory(`# ${name}\n`).lines : file.lines;
    return writeStep(`${name}.md`, joinLines(entries.reduce(insertEntry, base)));
  });
  return { lines: linked(), steps, moved };
}

// Team has no topic-count cap. A full name continues in `<name>-2`, etc.
export function roomInTopic(files, topic, length) {
  for (let at = 1; ; at += 1) {
    const name = at === 1 ? topic : `${topic}-${at}`;
    const file = files.find(item => item.topic === name);
    if (file === undefined || file.content.length + length + 1 <= MEMORY_LIMITS.topic) return name;
  }
}

// `topic` narrows where to look; undefined looks in every file of the team.
function findOne(files, topic, wanted) {
  const label = 'the team memory';
  const pool = topic === undefined ? files : files.filter(file => file.topic === topic);
  const missing = message => Object.assign(new Error(message), { code: NO_MATCH });
  if (topic !== undefined && pool.length === 0) throw missing(`The team memory has no topic [[${topic}]].`);
  const found = matchEntries(pool.flatMap(file => file.entries.map(entry => ({ ...entry, file }))), wanted);
  const shown = String(wanted ?? '').slice(0, 80);
  if (found.length === 0) throw missing(`No entry in ${label}${topic ? ` (topic [[${topic}]])` : ''} matches "${shown}". bot_recall shows what is saved.`);
  const fileName = file => (file.topic === undefined ? MAIN : `topic [[${file.topic}]]`);
  if (found.length > 1) throw missing(`"${shown}" matches ${found.length} entries in ${label}; quote more of the one you mean:\n${found.slice(0, 8).map(entry => `- ${entry.text} (${fileName(entry.file)})`).join('\n')}`);
  return found[0];
}

export const teamLayerEntryFingerprint = raw => createHash('sha256').update(raw).digest('hex');

function exactEntry(files, target) {
  const file = files.find(row => row.file === target.file);
  const matches = file?.entries.filter(entry => entryId(entry) === target.entryId &&
    teamLayerEntryFingerprint(file.lines[entry.line]) === target.fingerprint);
  if (matches?.length !== 1) throw new Error('The selected Team note changed or no longer has a unique match.');
  return { ...matches[0], file };
}

// Legacy entries can share a short id. Pair equal raw lines first, not just ids.
function mainChanges(before, after) {
  const byId = ({ lines, entries }) => Map.groupBy(entries.map(entry => ({ ...entry, raw: lines[entry.line] })), entryId);
  const left = byId(before);
  const right = byId(parseMemory(after));
  return [...new Set([...left.keys(), ...right.keys()])].flatMap(id => {
    const added = [...right.get(id) ?? []];
    const removed = (left.get(id) ?? []).filter(entry => {
      const same = added.findIndex(next => next.raw === entry.raw);
      if (same < 0) return true;
      added.splice(same, 1);
      return false;
    });
    return Array.from({ length: Math.max(removed.length, added.length) }, (_, at) => ({
      ...(removed[at] === undefined ? {} : { before: removed[at].raw }),
      ...(added[at] === undefined ? {} : { after: added[at].raw }),
    }));
  });
}

export function planTeamMemoryLayer(snapshot, { topic, text, target, always, today, residentLimit = MEMORY_LIMITS.team }) {
  if (snapshot[0]?.file !== MAIN) throw new Error('Expected MEMORY.md first in the team memory snapshot');
  const files = snapshot.map(({ file, content }) => ({
    file, content, topic: file === MAIN ? undefined : file.slice(0, -3), ...parseMemory(content),
  }));
  const narrowed = topic == null ? undefined : cleanTopic(topic);
  if (topic != null && narrowed === undefined) throw new Error('Choose a valid Team memory topic.');
  const old = target ? exactEntry(files, target) : findOne(files, narrowed, text);
  if ((always === true) === (old.file.topic === undefined)) return undefined;

  const line = old.file.lines[old.line];
  const remaining = old.file.lines.filter((_line, at) => at !== old.line);
  const main = files[0];
  let steps;
  let mainText;
  let to = MAIN;
  if (always === true) {
    const emptied = remaining.every(item => item.trim() === '' || HEADING.test(item));
    const mainBase = main.lines.length > 0 ? main.lines : parseMemory(EMPTY_MAIN).lines;
    const put = insertEntry(emptied ? removeLink(mainBase, old.file.topic) : mainBase, line);
    const content = joinLines(remaining);
    const seen = files.map(file => (file === old.file ? { ...file, ...parseMemory(content), content } : file));
    const room = makeRoom(seen, residentLimit, put, line, today);
    mainText = joinLines(room.lines);
    steps = [emptied ? removeStep(old.file.file) : writeStep(old.file.file, content), writeStep(MAIN, mainText), ...room.steps];
  } else {
    const shared = roomInTopic(files, TEAM_SHARED, line.length);
    to = `${shared}.md`;
    const target = files.find(file => file.topic === shared);
    const base = target?.lines.length > 0 ? target.lines : parseMemory(`# ${shared}\n`).lines;
    const left = main.links.includes(shared) ? remaining : addLink(remaining, shared);
    mainText = joinLines(left);
    steps = [writeStep(to, joinLines(insertEntry(base, line))), writeStep(MAIN, mainText)];
  }
  return {
    steps,
    row: { op: 'move', scope: 'team', file: old.file.file, to, actor: 'user', actorName: 'user', after: line, mainChanges: mainChanges(main, mainText) },
  };
}

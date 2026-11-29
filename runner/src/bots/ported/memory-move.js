// Derived from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/src/host/memory.js (addEntryNow, removeEntryNow, memoryMove).
// Copyright 2026 Fei2411 and the DS Bot contributors. SPDX-License-Identifier: Apache-2.0
// Modified for Threadbear: plan the two sides from settled snapshots; no IO,
// journal publication, or authorization here.
import {
  addLink, cleanDay, cleanTopic, EMPTY_MAIN, entryId, formatEntry, HEADING, insertEntry,
  joinLines, MAIN, MEMORY_LIMITS, NO_MATCH, parseMemory, removeLink, squash, TEAM_SHARED,
} from './memory-entries.js';
import { makeRoom, roomInTopic, teamLayerEntryFingerprint } from './memory-layer.js';

const writeStep = (path, text) => ({ action: 'write', path, text });
const USER = { actor: 'user', actorName: 'user' };
const validScope = scope => typeof scope?.id === 'string' && scope.id !== '' &&
  (scope.kind === 'group' || scope.kind === 'team' || (scope.kind === 'bot' && typeof scope.private === 'boolean'));
const isPrivate = scope => scope.kind === 'bot' && scope.private;

function loadSnapshot(snapshot) {
  if (snapshot[0]?.file !== MAIN) throw new Error('Expected MEMORY.md first in the memory move snapshot');
  const seen = new Set();
  return snapshot.map(({ file, content }) => {
    const topic = file === MAIN ? undefined : cleanTopic(file);
    if (seen.has(file) || (file !== MAIN && (topic === undefined || `${topic}.md` !== file))) {
      throw new Error('Invalid or duplicate file in the memory move snapshot');
    }
    seen.add(file);
    return { file, content, topic, ...parseMemory(content) };
  });
}

const rawLine = entry => entry.file.lines[entry.line];
const targetOf = entry => ({ file: entry.file.file, entryId: entryId(entry), fingerprint: teamLayerEntryFingerprint(rawLine(entry)) });

function selectedEntry(files, target) {
  const file = files.find(item => item.file === target.file);
  const matches = file?.entries.filter(entry => entryId(entry) === target.entryId &&
    teamLayerEntryFingerprint(file.lines[entry.line]) === target.fingerprint);
  if (matches?.length !== 1) {
    throw Object.assign(new Error('This entry changed or moved. Reload the memory and try again.'), { code: NO_MATCH });
  }
  return { ...matches[0], file };
}

// An explicit move publishes the selected fact, not its Private conversation
// or heuristic guesses about custom metadata. Refuse without changing the row
// if we cannot carry all its metadata as-is across that boundary.
function publicMetadata(key, value) {
  switch (key) {
    case 'id': return /^(?:[a-f\d]{4}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(value);
    case 'added':
    case 'until': return cleanDay(value) === value;
    case 'pinned': return value === 'yes' || value === 'user';
    case 'source': return value === 'memory panel';
    case 'by': return value === 'user';
    default: return false;
  }
}

// addEntryNow (DS-Bot L606): adopt one exact copy without a destination
// change, or insert the formatted line. Check additional candidates too; an
// exact first match must not hide another entry with the same text or ID.
function planDestination(files, kind, old, id, today, limit) {
  const entries = files.flatMap(file => file.entries.map(entry => ({ ...entry, file })));
  const same = entries.filter(entry => squash(entry.text) === squash(old.text));
  const line = formatEntry(old.text, { id, ...old.meta });
  const written = parseMemory(line).entries[0];
  if (written === undefined || entryId(written) !== id) throw new Error('The selected entry has an invalid id.');
  const [candidate] = same;
  if (same.length > 1 || (candidate !== undefined && (
    formatEntry(candidate.text, { id: candidate.meta.id, ...candidate.meta }) !== line ||
    (kind === 'team' && candidate.file.topic === undefined)
  ))) throw new Error('The destination already has this entry with different details.');
  if (entries.some(entry => entry !== candidate && entryId(entry) === id)) {
    throw new Error('The destination already uses this entry id for another entry.');
  }
  if (candidate !== undefined) return { kind: 'adopt', target: targetOf(candidate), steps: [] };

  const main = files[0];
  const mainLines = main.lines.length > 0 ? main.lines : parseMemory(EMPTY_MAIN).lines;
  if (kind === 'team') {
    // A cross-scope add never makes a Team entry resident. Adding an Index
    // link does not grow the resident body, so it cannot trigger overflow.
    const name = roomInTopic(files, TEAM_SHARED, line.length);
    const target = files.find(file => file.topic === name);
    const base = target?.lines.length > 0 ? target.lines : parseMemory(`# ${name}\n`).lines;
    const file = `${name}.md`;
    const steps = [writeStep(file, joinLines(insertEntry(base, line)))];
    if (!main.links.includes(name)) steps.push(writeStep(MAIN, joinLines(addLink(mainLines, name))));
    return { kind: 'add', steps, row: { op: 'add', file, ...USER, after: line } };
  }

  const room = makeRoom(files, limit, insertEntry(mainLines, line), line, today);
  const steps = [writeStep(MAIN, joinLines(room.lines)), ...room.steps];
  const overflow = room.moved.length === 0 ? {} : { moved: room.moved, movedTo: room.steps.map(step => step.path) };
  return { kind: 'add', steps, row: { op: 'add', file: MAIN, ...USER, after: line, ...overflow } };
}

// removeEntryNow (DS-Bot L687): the remove row gets the actual source line;
// an empty topic and its link go together, but handwritten prose stays.
function planSource(files, old) {
  const before = rawLine(old);
  const lines = old.file.lines.filter((_line, index) => index !== old.line);
  const empty = old.file.topic !== undefined && lines.every(line => line.trim() === '' || HEADING.test(line));
  const steps = [];
  if (empty) {
    steps.push({ action: 'remove', path: old.file.file });
    const main = files[0];
    if (main.links.includes(old.file.topic)) steps.push(writeStep(MAIN, joinLines(removeLink(main.lines, old.file.topic))));
  } else {
    steps.push(writeStep(old.file.file, joinLines(lines)));
  }
  return { steps, row: { op: 'remove', file: old.file.file, ...USER, before, ...(empty ? { removedTopic: true } : {}) } };
}

// memoryMove (DS-Bot L1616): the destination must be durable before the
// source removal. This function only describes each side, without binding it
// to a scope's journal or retaining source provenance in the destination.
export function planMemoryMove(from, to, { target, today, residentLimit = MEMORY_LIMITS[to.scope?.kind] }) {
  if (!validScope(to.scope)) throw new Error('Choose where to move the entry');
  if (!validScope(from.scope)) throw new Error('Choose the memory to move the entry from');
  if (from.scope.kind === to.scope.kind && from.scope.id === to.scope.id) return undefined;
  const source = loadSnapshot(from.files);
  const old = selectedEntry(source, target);
  const id = entryId(old);
  if (from.erasedIds.includes(id) || to.erasedIds.includes(id)) {
    throw Object.assign(new Error('This memory note was permanently erased'), { code: 'memory/erased' });
  }
  if (isPrivate(from.scope) && !isPrivate(to.scope) && !Object.entries(old.meta).every(([key, value]) => publicMetadata(key, value))) {
    throw new Error('This Private entry has source details that cannot be shared.');
  }
  const destination = planDestination(loadSnapshot(to.files), to.scope.kind, old, id, today, residentLimit);
  return { destination, source: planSource(source, old) };
}

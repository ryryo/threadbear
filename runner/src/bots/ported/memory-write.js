// Derived from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a.
// Copyright 2026 Fei2411 and the DS Bot contributors. SPDX-License-Identifier: Apache-2.0
// Modified for Threadbear: plan a single authorized snapshot without IO or a
// journal, refuse selector collisions, and unlink only within the Index.
// ds-bot/src/host/memory.js L507–515, L524–582, L606–708, L1149–1153, L1185–1200;
// ds-bot/src/host/memory-entries.js L165–177 (selection and unlink).
import { createHash } from 'node:crypto';
import {
  addLink, bodySize, cleanDay, cleanEntry, cleanTopic, DENIED, EMPTY_MAIN, entryId, formatEntry, HEADING,
  INDEX, insertEntry, joinLines, looksSecret, MAIN, MEMORY_LIMITS, NO_MATCH, parseMemory, squash, TEAM_SHARED,
} from './memory-entries.js';
import { makeRoom } from './memory-layer.js';

const refused = 'memory/refused';
const failure = (code, message) => Object.assign(new Error(message), { code });
const writeStep = (path, text) => ({ action: 'write', path, text });
const fileName = ({ topic }) => topic === undefined ? MAIN : `topic [[${topic}]]`;
const allEntries = files => files.flatMap(file => file.entries.map(entry => ({ ...entry, file })));
const matchingText = (entry, key) => squash(entry.text) === key;

function loadSnapshot(snapshot) {
  if (snapshot[0]?.file !== MAIN) throw new Error('Expected MEMORY.md first in the memory write snapshot');
  const seen = new Set();
  return snapshot.map(({ file, content }) => {
    const topic = file === MAIN ? undefined : cleanTopic(file);
    if (seen.has(file) || (file !== MAIN && (topic === undefined || `${topic}.md` !== file))) {
      throw new Error('Invalid or duplicate file in the memory write snapshot');
    }
    seen.add(file);
    return { file, content, topic, ...parseMemory(content) };
  });
}

function topicArg(raw) {
  if (raw == null || String(raw).trim() === '') return undefined;
  const topic = cleanTopic(raw);
  if (topic === undefined) {
    throw failure(refused, `"${String(raw).slice(0, 60)}" cannot be a topic name: use a short word or two, such as "travel" or "project-x".`);
  }
  return topic;
}

function checkedText(raw) {
  const text = cleanEntry(raw);
  if (text === '') throw failure('memory/empty', 'Write the entry to save.');
  if (text.length > MEMORY_LIMITS.entry) {
    throw failure(refused, `An entry holds at most ${MEMORY_LIMITS.entry} characters; this one has ${text.length}. Keep one fact per entry, or save the details as several entries in a topic.`);
  }
  if (looksSecret(text) || looksSecret(raw)) {
    throw failure(refused, 'This looks like a key, token, password, or ID number, which memory never keeps.');
  }
  return text;
}

function findOne(files, topic, wanted, label) {
  const pool = topic === undefined ? files : files.filter(file => file.topic === topic);
  if (pool.length === 0) throw failure(NO_MATCH, `${label[0].toUpperCase()}${label.slice(1)} has no topic [[${topic}]].`);
  const key = squash(cleanEntry(wanted));
  const entries = key === '' ? [] : allEntries(pool);
  // Use the entire winning tier. An ID collision cannot silently fall through
  // to text or pick the first file, and neither can an exact-text collision.
  let found = entries.filter(entry => entryId(entry).toLowerCase() === key);
  if (found.length === 0) found = entries.filter(entry => matchingText(entry, key));
  if (found.length === 0) found = entries.filter(entry => squash(entry.text).includes(key));
  const shown = String(wanted ?? '').slice(0, 80);
  if (found.length === 0) {
    throw failure(NO_MATCH, `No entry in ${label}${topic ? ` (topic [[${topic}]])` : ''} matches "${shown}". bot_recall shows what is saved.`);
  }
  if (found.length > 1) {
    const candidates = found.slice(0, 8).map(entry => `- ${entry.text} (${fileName(entry.file)})`).join('\n');
    throw failure(NO_MATCH, `"${shown}" matches ${found.length} entries in ${label}; name the topic or quote more of the one you mean:\n${candidates}`);
  }
  return found[0];
}

function roomInWriteTopic(files, team, topic, length) {
  if (topic === undefined) return undefined;
  const stem = [...topic];
  for (let at = 1; ; at += 1) {
    const suffix = `-${at}`;
    // Keep numbered continuations valid flat topic names in Threadbear, even
    // at the 48-character limit. Hash the whole stem before shortening it
    // so two long names with the same prefix do not share a continuation.
    let name = topic;
    if (at > 1) {
      const tail = stem.length + suffix.length <= 48 ? suffix : `-${createHash('sha256').update(topic).digest('hex').slice(0, 12)}${suffix}`;
      name = `${stem.slice(0, 48 - tail.length).join('')}${tail}`;
    }
    const file = files.find(item => item.topic === name);
    if (file === undefined) return !team && files.length - 1 >= MEMORY_LIMITS.topics ? undefined : name;
    if (file.content.length + length + 1 <= MEMORY_LIMITS.topic) return name;
  }
}

function overflow(room) {
  const movedTo = room.steps.map(step => step.path);
  if (room.moved.length === 0) return { row: {}, message: '' };
  const one = room.moved.length === 1;
  const topics = movedTo.map(file => `[[${file.slice(0, -3)}]]`).join(', ');
  return {
    row: { moved: room.moved, movedTo },
    message: ` MEMORY.md was at its size, so ${one ? 'its oldest entry' : `its ${room.moved.length} oldest entries`} moved to ${topics}, where bot_recall finds ${one ? 'it' : 'them'}.`,
  };
}

function planAdd(files, change, topic, options, text, meta) {
  const { team, label, newId, today, residentLimit } = options;
  const entries = allEntries(files);
  const same = entries.find(entry => matchingText(entry, squash(text)));
  if (same !== undefined) {
    return { changed: false, file: same.file.file, entryId: entryId(same),
      message: `Already in ${label} (${fileName(same.file)}): "${same.text}". Nothing changed.` };
  }
  if (typeof newId !== 'string' || !/^(?:[0-9a-f]{4}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.test(newId) ||
      entries.some(entry => entryId(entry).toLowerCase() === newId)) {
    throw new Error('Expected an unused memory entry ID');
  }
  const line = formatEntry(text, { id: newId, ...meta });
  const main = files[0];
  const mainLines = main.lines.length > 0 ? main.lines : parseMemory(EMPTY_MAIN).lines;
  const preferred = team ? (change.always === true ? undefined : topic ?? TEAM_SHARED) : topic;
  const name = roomInWriteTopic(files, team, preferred, line.length);
  if (name === undefined) {
    const room = makeRoom(files, residentLimit, insertEntry(mainLines, line), line, today);
    const moved = overflow(room);
    const content = joinLines(room.lines);
    return {
      changed: true, file: MAIN, entryId: newId, steps: [writeStep(MAIN, content), ...room.steps],
      row: { op: 'add', file: MAIN, after: line, ...moved.row },
      message: `Saved to ${label}, in ${MAIN} (${MAIN}: ${bodySize(parseMemory(content))} of ${residentLimit} characters).${moved.message}`,
    };
  }
  const target = files.find(file => file.topic === name);
  const file = `${name}.md`;
  const content = joinLines(insertEntry(target?.lines.length > 0 ? target.lines : parseMemory(`# ${name}\n`).lines, line));
  const steps = [writeStep(file, content)];
  // A topic add does not grow the resident body, so there is no overflow here.
  if (!main.links.includes(name)) steps.push(writeStep(MAIN, joinLines(addLink(mainLines, name))));
  const where = target === undefined ? `the new topic [[${name}]], linked from MEMORY.md` : fileName(target);
  return { changed: true, file, entryId: newId, steps, row: { op: 'add', file, after: line },
    message: `Saved to ${label}, in ${where} (${file}: ${content.length} of ${MEMORY_LIMITS.topic} characters).` };
}

function planReplace(files, old, change, { team, residentLimit, today, label }, text, meta) {
  const { file, topic, lines: original } = old.file;
  if (team && topic === undefined && change.always !== true) {
    throw failure(DENIED, 'Changing a team entry that every conversation reads requires always: true.');
  }
  const id = entryId(old);
  const before = original[old.line];
  const after = formatEntry(text, { id, ...meta, ...(old.meta.pinned === undefined ? {} : { pinned: old.meta.pinned }) });
  const lines = [...original];
  lines[old.line] = after;
  const room = topic === undefined ? makeRoom(files, residentLimit, lines, after, today) : { lines, moved: [], steps: [] };
  const moved = overflow(room);
  return {
    changed: true, file, entryId: id, steps: [writeStep(file, joinLines(room.lines)), ...room.steps],
    row: { op: 'replace', file, before, after, ...moved.row },
    message: `Updated in ${label} (${fileName(old.file)}): "${old.text}" is now "${text}".${moved.message}`,
  };
}

function unlinkTopic(lines, topic) {
  let inIndex = false;
  return lines.flatMap(line => {
    if (HEADING.test(line)) inIndex = INDEX.test(line.trim());
    const bullet = inIndex && /^(\s*[-*]\s+)(.*)$/.exec(line);
    if (!bullet) return [line];
    const content = bullet[2].replace(/\[\[([^\]]+)\]\]/g, (link, name) => name.trim() === topic ? '' : link);
    if (content === bullet[2]) return [line];
    return content.trim() === '' ? [] : [bullet[1] + content];
  });
}

function planRemove(main, old, label) {
  const { file, topic, lines: original } = old.file;
  const before = original[old.line];
  const lines = original.filter((_line, index) => index !== old.line);
  const empty = topic !== undefined && lines.every(line => line.trim() === '' || HEADING.test(line));
  const steps = empty ? [{ action: 'remove', path: file }] : [writeStep(file, joinLines(lines))];
  if (empty && main.links.includes(topic)) steps.push(writeStep(MAIN, joinLines(unlinkTopic(main.lines, topic))));
  return {
    changed: true, file, entryId: entryId(old), steps,
    row: { op: 'remove', file, before, ...(empty ? { removedTopic: true } : {}) },
    message: `Removed from ${label} (${fileName(old.file)}): "${old.text}", all of it, so save again with bot_remember any part that is still true. The change log keeps a copy.${empty ? ` The topic [[${topic}]] was empty, so it is gone too.` : ''}`,
  };
}

export function planMemoryWrite(snapshot, change, options) {
  const { label = 'your memory', today, source, by } = options;
  const files = loadSnapshot(snapshot);
  if (change.op === 'remove') return planRemove(files[0], findOne(files, topicArg(change.topic), change.entry, label), label);
  if (change.op !== 'add' && change.op !== 'replace') throw new Error('Unknown memory write');
  const text = checkedText(change.text);
  const topic = topicArg(change.topic);
  const until = cleanDay(change.until);
  const meta = { source, by, added: today, until, ...(change.pin === true ? { pinned: 'user' } : {}) };
  const context = { ...options, label };
  return change.op === 'add' ? planAdd(files, change, topic, context, text, meta)
    : planReplace(files, findOne(files, topic, change.entry, label), change, context, text, meta);
}

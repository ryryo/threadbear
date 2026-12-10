import { entryId, parseMemory } from './ported/memory-entries.js';

function scrub(body, id) {
  if (body == null) return { body, count: 0 };
  if (typeof body !== 'string') throw new Error('A memory snapshot has an unknown format');
  const selected = new Set();
  for (const entry of parseMemory(body).entries) {
    const identity = entryId(entry);
    if (entry.meta.merged && (identity === id || entry.meta.merged.split(/\s+/).includes(id))) {
      throw new Error('This note was merged with another note; its copies cannot be identified separately');
    }
    if (identity === id) selected.add(entry.line);
  }
  if (!selected.size) return { body, count: 0 };
  // parseMemory supplies the line identities. Keep the original bytes on
  // unrelated lines, including snapshots stored before newline normalization.
  const lines = body.match(/[^\r\n]*(?:\r\n|\r|\n|$)/g) ?? [];
  return { body: lines.filter((_, index) => !selected.has(index)).join(''), count: selected.size };
}

function scrubTidy(tidy, id) {
  if (tidy === undefined) return { tidy, affected: false };
  if (!Array.isArray(tidy.files) || !Array.isArray(tidy.retired)) throw new Error('A memory tidy has an unknown format');
  let affected = false;
  const files = tidy.files.map(file => {
    const before = scrub(file.before, id);
    const after = scrub(file.after, id);
    if (!before.count && !after.count) return file;
    if (before.count > 1 || after.count > 1) throw new Error('This identity belongs to multiple notes');
    affected = true;
    return { ...file, before: before.body, after: after.body };
  });
  const retired = tidy.retired.filter(row => {
    const selected = scrub(row.line, id).count > 0;
    if (row.into === id || (selected && row.into !== undefined)) {
      throw new Error('This note was merged with another note; its copies cannot be identified separately');
    }
    if (selected) affected = true;
    return !selected;
  });
  return { tidy: affected ? { ...tidy, files, retired } : tidy, affected };
}

export function eraseMemoryCopies(id, files, history, allowMissing = false) {
  let live = 0;
  let births = 0;
  let known = false;
  const steps = [];
  for (const { file, content } of files) {
    const after = scrub(content, id);
    if (!after.count) continue;
    live += after.count;
    steps.push({ path: file, action: 'write', text: after.body });
  }
  const rows = history.map(row => {
    const before = scrub(row.before, id);
    const after = scrub(row.after, id);
    if (before.count > 1 || after.count > 1 ||
        (row.op === 'replace' && Boolean(before.count) !== Boolean(after.count))) {
      throw new Error('This identity belongs to multiple notes');
    }
    if (after.count && row.op === 'add' && row.restored === undefined && row.backupSource === undefined) births++;
    const receipt = row.transaction?.note?.id === id;
    const { tidy, affected } = scrubTidy(row.tidy, id);
    const copiedReview = row.erasedEntryId === id && row.review?.acceptedText !== undefined;
    if (!before.count && !after.count && !receipt && !affected && !copiedReview) return row;
    known = true;
    const direct = before.count || after.count || receipt || copiedReview;
    return {
      ...row,
      ...(affected && { tidy }),
      ...(before.count && { before: undefined }),
      ...(after.count && { after: undefined }),
      ...(receipt && { transaction: { ...row.transaction, note: undefined } }),
      ...(direct && row.review && { review: { ...row.review, acceptedText: undefined, erased: true } }),
      ...(direct && { erasedEntryId: id }),
    };
  });
  if (live > 1 || births > 1) throw new Error('This identity belongs to multiple notes');
  if (!live && !known && !allowMissing) throw new Error('This note is not in the memory scope or its history');
  return { rows, steps };
}

import { lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { paths } from '../config.ts';
import { atomicWriteFileSync } from '../fsutil.ts';
import { archive, MAX_ENTRIES, MAX_SEALED_BYTES, MAX_UNPACKED_BYTES, safeEntryPath, sha256, unarchive, unpackedSize, type PackEntry } from '../move-pack.ts';
import { isThreadIdShape } from '../thread-id.ts';
import { BOT_ABANDON_FORMAT, BOT_CANCELLED_RESULT_FORMAT, BOT_CREATION_FORMAT, BOT_ERASE_FORMAT, BOT_EXECUTION_SETTINGS_FORMAT, BOT_GROUP_DELEGATION_FORMAT, BOT_GROUP_KEEPER_CHANGE_FORMAT, BOT_GROUP_OPTIONAL_ADMIN_FORMAT, BOT_GROUP_READING_FORMAT, BOT_GROUP_REVIEW_FORMAT, BOT_GROUP_STEP_FORMAT, BOT_MEMORY_MOVE_FORMAT, BOT_MEMORY_WRITE_FORMAT, BOT_REVIEW_FORMAT, BOT_TEAM_LAYER_FORMAT } from './format.ts';
import { verifyMemoryMoveArchive } from './memory-moves.ts';
import { verifyMemoryWriteIndex } from './memory-write-index.ts';
import { readRequestJournal } from './request-state.ts';
import { assertWorkspaceMemoryErased, type RequiredNoteErasure } from './memory-erasure.js';
import { groupBookHasLocalFolder, groupBookNeedsSettingsFormat, readGroupBook, type GroupBook } from './group-store.ts';
import { groupReviewTempId, scrubGroupReviewTemps } from './group-review-temp.ts';
import { rehomeBotWorkspaceState, workspaceTransferConversations, type BotWorkspaceIdentity } from './repository.ts';
import { groupReviewCheckpointName, groupReviewIdFromPath, inspectArchivedGroupReview, inspectReviewCheckpoint } from './review-checkpoints.ts';
import { scrubRetiredWorkspaceNote } from './retired-memory-erasure.ts';
import { readTaskJournal, type SavedTask } from './task-journal.ts';
import { allowedWorkspaceProjectFile, workspaceProjectChoice, workspaceProjectFiles, type WorkspaceProjectChoice } from './workspace-projects.ts';
import { workspaceThreadPlan } from './workspace-threads.ts';

const transferId = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const identity = z.object({ workspaceId: z.string().min(1), ownerRunnerId: z.string().min(1), epoch: z.number().int().positive() });
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
export const workspaceScheduleRevisions = z.array(z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/), updatedAt: z.string().min(1).max(64),
})).max(512);
export type WorkspaceScheduleRevision = z.infer<typeof workspaceScheduleRevisions>[number];
const manifest = z.object({
  format: z.literal([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]), moveId: transferId, target: z.string().min(1), identity,
  files: z.array(z.object({ path: z.string(), bytes: z.number().int().nonnegative(), checksum })),
  schedules: workspaceScheduleRevisions.default([]),
  projects: workspaceProjectChoice.default('detach'),
});
const fence = z.object({
  moveId: transferId, target: z.string(), identity, checksum,
  state: z.enum(['preparing', 'frozen', 'receiving', 'moved', 'cancelled', 'accepted']),
  uploaded: z.literal(true).optional(),
});
type Fence = z.infer<typeof fence>;
type Manifest = z.infer<typeof manifest>;
export type WorkspaceMoveProof = { state: 'claimed' | 'cancelled'; moveId: string; workspaceId: string; ownerRunnerId: string; epoch: number };

function readFile(file: string): Buffer | undefined {
  const path = lstatSync(file, { throwIfNoEntry: false });
  if (!path) return undefined;
  if (!path.isFile()) throw new Error('A Bot workspace transfer needs regular files.');
  return readFileSync(file);
}

const groupBookPath = /^bots\/groups\/([^/]+)\.jsonl$/i;

function assertPortableGroupBook(book: GroupBook): void {
  if (groupBookHasLocalFolder(book)) {
    throw new Error('A workspace with a local Group folder or its history cannot be transferred.');
  }
}

function assertPortableTask(task: SavedTask): void {
  if (task.localGroupFolder) throw new Error('A workspace with a local Group task folder cannot be transferred.');
  if (task.localGroupTask) throw new Error('A workspace cannot transfer a Group task approved only on the owning desktop.');
}

type ExtendedFormat = 5 | 6 | 8 | 9 | 10 | 13 | 15 | 16 | undefined;

function transferFormat(entries: PackEntry[], extendedFormat: ExtendedFormat): Manifest['format'] {
  let erasedMemory = false;
  let teamLayer = false;
  for (const { path, data } of entries) {
    const parts = /^bots\/memory\/([^/]+)\/(journal-erasure\.jsonl|pending\.json|journal\.jsonl)$/i.exec(path);
    const file = parts?.[2]?.toLowerCase();
    if (!file) continue;
    const text = data.toString('utf8');
    const team = parts?.[1]?.toLowerCase().startsWith('team-') === true;
    const pending = file === 'pending.json' ? JSON.parse(text) as { op?: string; steps?: object[] } | null : undefined;
    if (file === 'journal-erasure.jsonl' || pending?.op === 'erase') {
      throw new Error('Finish recovering the memory erasure before moving this workspace.');
    }
    if (team && pending?.op === 'move') throw new Error('Finish recovering the Team memory layer before moving this workspace.');
    if (pending?.steps?.some(step => Object.hasOwn(step, 'previous'))) {
      throw new Error('Finish the pending memory move before transferring the Bot workspace.');
    }
    if (file === 'journal.jsonl') {
      for (const line of text.split('\n')) {
        if (!line) continue;
        const op = (JSON.parse(line) as { op?: string } | null)?.op;
        if (op === 'erase') erasedMemory = true;
        if (team && op === 'move') teamLayer = true;
      }
    }
  }
  const book = entries.find(entry => entry.path === 'bots/state.json');
  const roster = book && JSON.parse(book.data.toString('utf8')) as {
    bots?: { copyOperation?: unknown }[]; conversations?: { attached?: true }[]; creations?: { status?: string }[];
    executionSettingsReceipts?: unknown[];
  };
  if (roster?.creations?.some(row => row.status === 'reserved')) throw new Error('Finish the reserved Bot creations before moving this workspace.');
  if (extendedFormat === 15 || extendedFormat === 16) return extendedFormat;
  const requests = entries.find(entry => entry.path === 'bots/requests.json');
  const rows = requests ? [...readRequestJournal(requests.data.toString('utf8')).values()] : [];
  if (rows.some(row => row.state.status === 'cancelled' && row.state.reply)) return 14;
  if (extendedFormat === 13) return 13;
  if (entries.some(entry => entry.path === 'bots/memory-writes.json')) return 12;
  if (roster?.executionSettingsReceipts?.length) return 11;
  if (extendedFormat === 8 || extendedFormat === 9 || extendedFormat === 10) return extendedFormat;
  if (teamLayer) return 7;
  if (extendedFormat) return extendedFormat;
  if (roster?.creations?.length) return 4;
  if (erasedMemory || roster?.bots?.some(row => row.copyOperation) || roster?.conversations?.some(row => row.attached)) return 3;
  return rows.some(row => row.state.status === 'abandoned') ? 2 : 1;
}

function checkFiles(entries: PackEntry[], transfer: { identity: BotWorkspaceIdentity; moveId: string; target: string; projects: WorkspaceProjectChoice }, sourceHome?: string): ExtendedFormat {
  const keys = new Set<string>();
  const byPath = new Map(entries.map(entry => [entry.path, entry.data]));
  const memoryMoves = byPath.get('bots/memory-moves.json');
  if (memoryMoves) verifyMemoryMoveArchive(memoryMoves.toString('utf8'), transfer.identity);
  const memoryWrites = byPath.get('bots/memory-writes.json');
  if (memoryWrites) verifyMemoryWriteIndex(memoryWrites.toString('utf8'), transfer.identity.workspaceId);
  const destinations = new Set(transfer.projects === 'detach' ? [] : Object.values(transfer.projects.assign).filter((id): id is string => id !== null));
  for (const { path } of entries) {
    const canonical = path.normalize('NFC').toLowerCase();
    if (canonical.startsWith('bots/reviews/') && groupReviewTempId(canonical.slice('bots/reviews/'.length))) {
      throw new Error('Recover the temporary Group review before copying its workspace.');
    }
    if (!safeEntryPath(path) || !/^(bots\/.+|threads\/[a-zA-Z0-9_-]+\/.+|moves\/[a-zA-Z0-9_-]+\/(plan\.json|files\.pack))$/.test(path) || keys.has(canonical)) {
      throw new Error('A Bot workspace transfer contains an unexpected file.');
    }
    if (!allowedWorkspaceProjectFile(path, destinations)) throw new Error('The workspace transfer contains an unassigned Project memory.');
    keys.add(canonical);
  }
  const state = byPath.get('bots/state.json');
  if (!state) throw new Error('The transfer does not contain the Bot workspace.');
  const declared = new Set<string>();
  const verifyConversation = (conversation: { threadId: string; botId: string; id: string; groupId?: string; taskId?: string }) => {
    const label = conversation.taskId ? 'Bot task' : conversation.groupId ? 'Group conversation' : 'Bot conversation';
    const prefix = 'moves/' + conversation.threadId;
    const descriptor = byPath.get(prefix + '/plan.json');
    if (!descriptor || !byPath.has(prefix + '/files.pack')) throw new Error(`The workspace transfer is missing a ${label}.`);
    const { workspaceId, moveId, epoch, link, row, projectIds } = workspaceThreadPlan(descriptor);
    if (workspaceId !== transfer.identity.workspaceId || moveId !== transfer.moveId || epoch !== transfer.identity.epoch ||
        row.from !== transfer.identity.ownerRunnerId || row.to !== transfer.target || row.threadId !== conversation.threadId ||
        link.botId !== conversation.botId || link.conversationId !== conversation.id ||
        link.groupId !== conversation.groupId || link.taskId !== conversation.taskId) {
      throw new Error(`A ${label} in the transfer does not match its saved identity.`);
    }
    if (projectIds.some(id => !destinations.has(id))) throw new Error('A Bot Thread names an unassigned destination Project.');
    declared.add(prefix + '/plan.json');
    declared.add(prefix + '/files.pack');
  };
  const conversations = workspaceTransferConversations(state.toString('utf8'), transfer.identity);
  const byConversation = new Map(conversations.map(row => [row.id, row]));
  for (const conversation of conversations) {
    verifyConversation(conversation);
  }
  let modernReviews = false;
  let modernGroups = false;
  let groupSpeech = false;
  let groupReading = false;
  let groupSettings = false;
  let groupReviews = false;
  let keeperChanges = false;
  for (const { path, data } of entries) {
    if (path.startsWith('bots/reviews/')) {
      const groupId = groupReviewIdFromPath(path);
      if (groupId) {
        inspectArchivedGroupReview(groupId, data.toString('utf8'), byPath.get(`bots/groups/${groupId}.jsonl`)?.toString('utf8'));
        groupReviews = true;
        continue;
      }
      const id = /^bots\/reviews\/([^/]+)\.json$/.exec(path)?.[1];
      const link = id && byConversation.get(id);
      if (!link) throw new Error('A workspace review does not name a transferred Bot conversation.');
      const checkpoints = inspectReviewCheckpoint(link.id, JSON.parse(data.toString('utf8')));
      if (checkpoints.reports.some(row => row.source.botId !== link.botId || row.source.threadId !== link.threadId)) {
        throw new Error('A workspace review does not belong to its Bot and Thread.');
      }
      modernReviews ||= checkpoints.modern;
      continue;
    }
    const groupId = groupBookPath.exec(path)?.[1];
    if (!groupId) continue;
    const book = readGroupBook(groupId, data.toString('utf8'));
    assertPortableGroupBook(book);
    const proof = book.reviewKeeperChange;
    if (proof) {
      const owner = transfer.identity;
      if (proof.owner.workspaceId !== owner.workspaceId || proof.owner.epoch > owner.epoch ||
          (proof.owner.epoch === owner.epoch && proof.owner.ownerRunnerId !== owner.ownerRunnerId)) {
        throw new Error('A saved Group keeper change does not belong to this workspace.');
      }
      keeperChanges = true;
    }
    groupSettings ||= groupBookNeedsSettingsFormat(book);
    const through = book.events.at(-1)?.seq ?? 0;
    groupReading ||= book.seen !== undefined ||
      book.round?.slots.some(slot => slot.reading !== undefined || slot.sourceSeq !== undefined) === true ||
      book.events.some(event => event.kind === 'post-admitted' ||
        (event.kind === 'post' && (typeof event.roundId === 'string' || event.awaitingRound === true)));
    for (const [memberId, seen] of Object.entries(book.seen ?? {})) {
      if (book.threads[memberId]?.threadId !== seen.threadId || !book.group.memberIds.includes(memberId) || seen.through > through) {
        throw new Error('A Group reading receipt does not match its saved member history.');
      }
    }
    if (book.round?.slots.some(slot => slot.reading &&
        (slot.reading.through > through || (slot.reading.after ?? 0) > slot.reading.through))) {
      throw new Error('A Group reading window does not match its saved history.');
    }
    groupSpeech ||= book.stepSpeechUsed === true || Boolean(book.stepSpeech || book.stepOrigins) ||
      book.events.some(event => event.outcome === 'step');
    modernGroups ||= book.extraDelegation === true || new Set(book.batches.map(batch => batch.origin)).size !== book.batches.length;
    for (const [botId, link] of Object.entries(book.threads)) {
      verifyConversation({ ...link, botId, groupId });
    }
  }
  const tasks = byPath.get('bots/tasks.json');
  if (tasks) {
    for (const task of readTaskJournal(tasks.toString('utf8')).values()) {
      assertPortableTask(task);
      if (!('outcome' in task.state)) throw new Error('Finish or stop Bot tasks before moving this workspace.');
      if (!isThreadIdShape(task.threadId)) throw new Error('The saved Bot task has an invalid Thread identity.');
      // A reservation can be stopped before it gets an input or a Thread.
      // At the source, still require its history if native placement began.
      const materialized = byPath.has('moves/' + task.threadId + '/plan.json') ||
        (sourceHome && lstatSync(paths.thread(sourceHome, task.threadId), { throwIfNoEntry: false }));
      if (materialized || task.state.status !== 'stopped' || task.revision !== 2) {
        verifyConversation({ threadId: task.threadId, botId: task.botId, id: task.id, taskId: task.id });
      }
    }
  }
  if (entries.some(entry => entry.path.startsWith('moves/') && !declared.has(entry.path))) {
    throw new Error('The workspace transfer contains an undeclared Bot Thread.');
  }
  return keeperChanges ? 16 : groupReviews ? 15 : groupSettings ? 13 : memoryMoves ? 10 : groupReading ? 9 : groupSpeech ? 8 : modernGroups ? 6 : modernReviews ? 5 : undefined;
}

function filesOf(entries: PackEntry[]): Manifest['files'] {
  return entries.map(entry => ({ path: entry.path, bytes: entry.data.length, checksum: sha256(entry.data) }));
}

function decode(packed: Buffer, expected: string): { manifest: Manifest; entries: PackEntry[] } {
  if (packed.length > MAX_SEALED_BYTES || !checksum.safeParse(expected).success || sha256(packed) !== expected) {
    throw new Error('The Bot workspace transfer checksum does not match.');
  }
  const [first, ...entries] = unarchive(packed);
  if (first?.path !== 'manifest.json') throw new Error('The Bot workspace transfer is missing its manifest.');
  const description = manifest.parse(JSON.parse(first.data.toString('utf8')));
  const extendedFormat = checkFiles(entries, description);
  if (description.format !== transferFormat(entries, extendedFormat)) throw new Error('The transfer does not declare its required Bot workspace format.');
  if (JSON.stringify(filesOf(entries)) !== JSON.stringify(description.files)) throw new Error('The transfer files do not match its manifest.');
  return { manifest: description, entries };
}

// The primary Runner holds its normal data lock for these operations. A
// source keeps its fence until the authority reports cancellation or a
// claim. A target retains the received bundle until it can recover a claim.
export class BotWorkspaceTransfer {
  private readonly marker: string;
  private readonly home: string;
  private readonly runnerId: string;
  private readonly protect: (format?: number) => void;

  constructor(home: string, runnerId: string, protect: (format?: number) => void) {
    this.home = home;
    this.runnerId = runnerId;
    this.protect = protect;
    this.marker = join(home, 'bots-transfer.json');
  }

  progress(): Fence | undefined {
    const body = readFile(this.marker);
    return body === undefined ? undefined : fence.parse(JSON.parse(body.toString('utf8')));
  }

  blocked(): boolean {
    const current = this.progress();
    return current?.state === 'preparing' || current?.state === 'frozen' || current?.state === 'moved' || current?.state === 'receiving';
  }

  private save(next: Fence): void {
    this.protect();
    atomicWriteFileSync(this.marker, JSON.stringify(next) + '\n', 0o600);
  }

  private frozenSource(moveId: string): Fence | undefined {
    const current = this.progress();
    if (current?.moveId === moveId && current.state === 'frozen' && current.identity.ownerRunnerId === this.runnerId) return current;
    return undefined;
  }

  async sealed(moveId: string, create: () => Promise<Buffer>): Promise<Buffer> {
    if (!this.frozenSource(moveId)) throw new Error('Only the frozen source can seal this Bot workspace.');
    const name = this.bundle(moveId) + '.sealed';
    const saved = readFile(name);
    if (saved) return saved;
    const encoded = await create();
    if (!this.frozenSource(moveId)) throw new Error('The Bot workspace stopped being the frozen source.');
    const existing = readFile(name);
    if (existing) return existing;
    if (encoded.length > MAX_SEALED_BYTES) throw new Error('The sealed Bot workspace is too large.');
    atomicWriteFileSync(name, encoded, 0o600);
    return encoded;
  }

  markUploaded(moveId: string): void {
    const current = this.frozenSource(moveId);
    if (current && !current.uploaded) this.save({ ...current, uploaded: true });
  }

  private bundle(moveId: string): string {
    return join(this.home, `bots-transfer-${transferId.parse(moveId)}.pack`);
  }

  private assertPortableLocalGroups(recoverOrphans = false): void {
    // The sidecar stays outside the pack, but the execution Thread also has
    // the local cwd. Reject before packing any Thread, without altering a Group book.
    const tasks = readFile(join(this.home, 'bots', 'tasks.json'));
    if (tasks) for (const task of readTaskJournal(tasks.toString('utf8')).values()) assertPortableTask(task);
    const reviews = join(this.home, 'bots', 'reviews');
    const reviewDir = lstatSync(reviews, { throwIfNoEntry: false });
    if (reviewDir && !reviewDir.isDirectory()) {
      throw new Error('Recover the temporary Group review before copying its workspace.');
    }
    if (reviewDir) {
      const orphans = new Set(readdirSync(reviews).map(groupReviewTempId).filter(id => id !== undefined));
      if (orphans.size && !recoverOrphans) throw new Error('Recover the temporary Group review before copying its workspace.');
      for (const id of orphans) scrubGroupReviewTemps(reviews, id, () => this.protect(BOT_GROUP_REVIEW_FORMAT));
    }
    const root = join(this.home, 'bots', 'groups');
    const entry = lstatSync(root, { throwIfNoEntry: false });
    if (!entry) return;
    if (!entry.isDirectory()) throw new Error('A Bot workspace transfer needs a regular Groups directory.');
    for (const file of readdirSync(root)) {
      const id = groupBookPath.exec(`bots/groups/${file}`)?.[1];
      if (!id) continue;
      const body = readFile(join(root, file));
      if (!body) throw new Error('A Group book disappeared during workspace transfer.');
      assertPortableGroupBook(readGroupBook(id, body.toString('utf8')));
      const review = readFile(join(reviews, groupReviewCheckpointName(id)));
      if (review) inspectArchivedGroupReview(id, review.toString('utf8'), body.toString('utf8'));
    }
  }

  prepare(input: { moveId: string; identity: BotWorkspaceIdentity; target: string; idle: () => boolean }): void {
    const current = this.progress();
    const { moveId, target, identity: owner } = input;
    if (owner.ownerRunnerId !== this.runnerId || target === this.runnerId) throw new Error('This Runner does not own a move to that target.');
    this.assertPortableLocalGroups(true);
    if (current?.state === 'preparing' && current.moveId === moveId && current.target === target &&
        current.identity.workspaceId === owner.workspaceId && current.identity.epoch === owner.epoch) return;
    if (this.blocked() || current?.moveId === moveId) throw new Error('This Runner already has a workspace transfer.');
    if (!input.idle()) throw new Error('The Bot workspace still has active work.');
    this.save({ moveId, target, identity: owner, checksum: '0'.repeat(64), state: 'preparing' });
  }

  abandonPreparation(moveId: string): void {
    const current = this.progress();
    if (!current || current.state !== 'preparing' || current.moveId !== moveId || current.identity.ownerRunnerId !== this.runnerId) {
      throw new Error('Only a move that has not been offered can resume locally.');
    }
    this.save({ ...current, state: 'cancelled' });
    this.removePacks(moveId);
  }

  freeze(input: { moveId: string; identity: BotWorkspaceIdentity; target: string; idle: () => boolean; threadFiles: PackEntry[]; schedules?: WorkspaceScheduleRevision[]; projects?: WorkspaceProjectChoice; noteErasures?: RequiredNoteErasure[] }) {
    const { target, moveId } = input;
    const owner = input.identity;
    if (owner.ownerRunnerId !== this.runnerId || target === this.runnerId) throw new Error('This Runner does not own a move to that target.');
    const current = this.progress();
    if (current?.moveId === moveId && current.state === 'frozen' && current.target === target &&
        current.identity.workspaceId === owner.workspaceId && current.identity.epoch === owner.epoch) {
      this.assertPortableLocalGroups();
      const packed = readFile(this.bundle(moveId));
      if (!packed) throw new Error('The frozen Bot workspace pack is missing.');
      const { entries } = decode(packed, current.checksum);
      assertWorkspaceMemoryErased(entries, input.noteErasures ?? []);
      return { packed, checksum: current.checksum };
    }
    for (const { path, data } of input.threadFiles) {
      const id = groupBookPath.exec(path)?.[1];
      if (id) assertPortableGroupBook(readGroupBook(id, data.toString('utf8')));
    }
    this.prepare(input);
    const projects = workspaceProjectChoice.parse(input.projects ?? 'detach');
    const entries = [...workspaceProjectFiles(join(this.home, 'bots'), projects), ...input.threadFiles];
    const extendedFormat = checkFiles(entries, { ...input, projects }, this.home);
    assertWorkspaceMemoryErased(entries, input.noteErasures ?? []);
    const schedules = [...(input.schedules ?? [])].sort((a, b) => a.id.localeCompare(b.id));
    const description = manifest.parse({ format: transferFormat(entries, extendedFormat), moveId, target, identity: owner, files: filesOf(entries), schedules, projects });
    const files = [{ path: 'manifest.json', data: Buffer.from(JSON.stringify(description)) }, ...entries];
    if (files.length > MAX_ENTRIES || unpackedSize(files) > MAX_UNPACKED_BYTES) throw new Error('The Bot workspace is too large to move.');
    const packed = archive(files);
    if (packed.length > MAX_SEALED_BYTES) throw new Error('The Bot workspace is too large to move.');
    const digest = sha256(packed);
    this.protect(description.format === 16 ? BOT_GROUP_KEEPER_CHANGE_FORMAT : description.format === 15 ? BOT_GROUP_REVIEW_FORMAT : description.format === 14 ? BOT_CANCELLED_RESULT_FORMAT : description.format === 13 ? BOT_GROUP_OPTIONAL_ADMIN_FORMAT : description.format === 12 ? BOT_MEMORY_WRITE_FORMAT : description.format === 11 ? BOT_EXECUTION_SETTINGS_FORMAT : description.format === 10 ? BOT_MEMORY_MOVE_FORMAT : description.format === 9 ? BOT_GROUP_READING_FORMAT :
      description.format === 8 ? BOT_GROUP_STEP_FORMAT : description.format === 7 ? BOT_TEAM_LAYER_FORMAT :
      extendedFormat === 6 ? BOT_GROUP_DELEGATION_FORMAT : extendedFormat === 5 ? BOT_REVIEW_FORMAT : undefined);
    atomicWriteFileSync(this.bundle(moveId), packed, 0o600);
    this.save({ moveId, target, identity: owner, checksum: digest, state: 'frozen' });
    return { packed, checksum: digest };
  }

  stage(input: { moveId: string; checksum: string; packed: Buffer; noteErasures?: RequiredNoteErasure[]; check?: (manifest: Manifest) => void }): Manifest {
    const opened = decode(input.packed, input.checksum);
    assertWorkspaceMemoryErased(opened.entries, input.noteErasures ?? []);
    const { target, moveId, identity: owner } = opened.manifest;
    if (target !== this.runnerId || moveId !== input.moveId || owner.ownerRunnerId === target) {
      throw new Error('The Bot workspace transfer names a different Runner or move.');
    }
    this.assertPortableLocalGroups();
    const current = this.progress();
    if (current?.moveId === moveId && current.checksum === input.checksum &&
        (current.state === 'receiving' || current.state === 'accepted')) return opened.manifest;
    if (this.blocked() || current?.moveId === moveId) throw new Error('This Runner already has a workspace transfer.');
    input.check?.(opened.manifest);
    this.preflight(this.destinationFiles(opened.entries, owner));
    const format = { 1: undefined, 2: BOT_ABANDON_FORMAT, 3: BOT_ERASE_FORMAT, 4: BOT_CREATION_FORMAT,
      5: BOT_REVIEW_FORMAT, 6: BOT_GROUP_DELEGATION_FORMAT, 7: BOT_TEAM_LAYER_FORMAT, 8: BOT_GROUP_STEP_FORMAT,
      9: BOT_GROUP_READING_FORMAT, 10: BOT_MEMORY_MOVE_FORMAT, 11: BOT_EXECUTION_SETTINGS_FORMAT, 12: BOT_MEMORY_WRITE_FORMAT,
      13: BOT_GROUP_OPTIONAL_ADMIN_FORMAT, 14: BOT_CANCELLED_RESULT_FORMAT, 15: BOT_GROUP_REVIEW_FORMAT,
      16: BOT_GROUP_KEEPER_CHANGE_FORMAT }[opened.manifest.format];
    this.protect(format);
    atomicWriteFileSync(this.bundle(moveId), input.packed, 0o600);
    this.save({ moveId, target, identity: owner, checksum: input.checksum, state: 'receiving' });
    return opened.manifest;
  }

  private preflight(entries: PackEntry[]) {
    for (const entry of entries) {
      const parts = entry.path.split('/');
      let prefix = this.home;
      for (const part of parts.slice(0, -1)) {
        prefix = join(prefix, part);
        const stat = lstatSync(prefix, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) throw new Error('A Bot workspace transfer cannot replace a directory or link.');
      }
      const existing = readFile(join(this.home, entry.path));
      if (existing && !existing.equals(entry.data)) {
        if (entry.path === 'bots/state.json') throw new Error('The target stores another workspace.');
        throw new Error('The target already stores a different Bot file or Thread.');
      }
    }
  }

  private destinationFiles(entries: PackEntry[], source: BotWorkspaceIdentity): PackEntry[] {
    const record = entries.find(entry => entry.path === 'bots/state.json')!;
    const changed = rehomeBotWorkspaceState(record.data.toString('utf8'), source, this.runnerId);
    return [...entries.filter(entry => entry.path !== record.path && !entry.path.startsWith('moves/')),
      { ...record, data: Buffer.from(changed) }];
  }

  offer(moveId: string): { threadIds: string[]; schedules: WorkspaceScheduleRevision[] } {
    const current = this.progress();
    if (!current || current.state !== 'frozen' || current.moveId !== moveId) throw new Error('The Bot workspace is not frozen.');
    const packed = readFile(this.bundle(moveId));
    if (!packed) throw new Error('The frozen Bot workspace pack is missing.');
    const { entries, manifest } = decode(packed, current.checksum);
    const threadIds = entries.filter(entry => entry.path.startsWith('moves/') && entry.path.endsWith('/plan.json')).map(entry => entry.path.split('/')[1]);
    return { threadIds, schedules: manifest.schedules };
  }

  pendingThreads(moveId: string): PackEntry[] {
    return this.pending(moveId).entries.filter(entry => entry.path.startsWith('moves/'));
  }

  pending(moveId: string) {
    const current = this.progress();
    if (!current || current.state !== 'receiving' || current.moveId !== moveId || current.target !== this.runnerId) {
      throw new Error('The Bot workspace is not staged on this Runner.');
    }
    const packed = readFile(this.bundle(moveId));
    if (!packed) throw new Error('The verified Bot workspace pack is missing.');
    return decode(packed, current.checksum);
  }

  accept(claim: WorkspaceMoveProof, moveId: string): BotWorkspaceIdentity {
    const current = this.progress();
    if (!current || current.moveId !== moveId || claim.moveId !== moveId || claim.workspaceId !== current.identity.workspaceId ||
        current.target !== this.runnerId || claim.state !== 'claimed' ||
        claim.ownerRunnerId !== this.runnerId || claim.epoch !== current.identity.epoch + 1 ||
        (current.state !== 'receiving' && current.state !== 'accepted')) throw new Error('This Runner has no saved claim for that Bot workspace.');
    const next = { workspaceId: current.identity.workspaceId, ownerRunnerId: this.runnerId, epoch: claim.epoch };
    if (current.state === 'accepted') {
      this.removePacks(moveId);
      return next;
    }
    const packed = readFile(this.bundle(moveId));
    if (!packed) throw new Error('The verified Bot workspace pack is missing.');
    const { manifest, entries } = decode(packed, current.checksum);
    if (manifest.format === 16) this.protect(BOT_GROUP_KEEPER_CHANGE_FORMAT);
    else if (manifest.format === 15) this.protect(BOT_GROUP_REVIEW_FORMAT);
    else if (manifest.format === 14) this.protect(BOT_CANCELLED_RESULT_FORMAT);
    // Apply state last. A stopped target can repeat the copy from the same
    // bundle, but cannot replace an unrelated workspace or Thread.
    const recovered = this.destinationFiles(entries, current.identity);
    this.preflight(recovered);
    for (const entry of recovered) atomicWriteFileSync(join(this.home, entry.path), entry.data, 0o600);
    this.save({ ...current, state: 'accepted' });
    this.removePacks(moveId);
    return next;
  }

  checkSourceReceipt(claim: WorkspaceMoveProof, moveId: string): Fence {
    const current = this.progress();
    if (!current || current.moveId !== moveId || claim.moveId !== moveId || claim.workspaceId !== current.identity.workspaceId ||
        current.identity.ownerRunnerId !== this.runnerId ||
        (current.state !== 'frozen' && current.state !== 'moved' && current.state !== 'cancelled')) {
      throw new Error('This Runner has no saved source transfer.');
    }
    if (claim.state === 'cancelled') {
      if (current.state === 'moved') throw new Error('The Bot workspace already moved.');
      if (claim.ownerRunnerId !== this.runnerId || claim.epoch !== current.identity.epoch) throw new Error('The saved claim does not match this source.');
      return current;
    }
    if (current.state === 'cancelled' || claim.ownerRunnerId !== current.target || claim.epoch !== current.identity.epoch + 1) {
      throw new Error('The saved claim does not match the moving Bot workspace.');
    }
    return current;
  }

  closeSource(claim: WorkspaceMoveProof, moveId: string): void {
    const current = this.checkSourceReceipt(claim, moveId);
    const state = claim.state === 'claimed' ? 'moved' : 'cancelled';
    if (current.state !== state) this.save({ ...current, state });
    this.removePacks(moveId);
  }

  eraseRetiredNote(expected: { workspaceId: string; moveId: string; epoch: number }, note: RequiredNoteErasure): void {
    const current = this.progress();
    if (current?.state !== 'moved' || current.moveId !== expected.moveId ||
        current.identity.workspaceId !== expected.workspaceId || current.identity.epoch !== expected.epoch ||
        current.identity.ownerRunnerId !== this.runnerId) throw new Error('The local retired Bot workspace identity does not match.');
    scrubRetiredWorkspaceNote(this.home, current.identity, note, () => this.protect(BOT_ERASE_FORMAT),
      () => this.protect(BOT_GROUP_REVIEW_FORMAT));
    // A previous settlement deliberately kept going if unlink failed. A
    // verified erasure must still remove any old local transfer bundles.
    const bundle = this.bundle(current.moveId);
    rmSync(bundle, { force: true });
    rmSync(bundle + '.sealed', { force: true });
  }

  async discardTarget(proof: WorkspaceMoveProof, moveId: string, discard: () => Promise<void>): Promise<void> {
    const current = this.progress();
    if (!current || current.state !== 'receiving' || current.target !== this.runnerId || current.moveId !== moveId ||
        proof.state !== 'cancelled' || proof.moveId !== moveId || proof.workspaceId !== current.identity.workspaceId ||
        proof.ownerRunnerId !== current.identity.ownerRunnerId || proof.epoch !== current.identity.epoch) {
      throw new Error('The saved cancellation does not match this Bot workspace.');
    }
    await discard();
    this.save({ ...current, state: 'cancelled' });
    this.removePacks(moveId);
  }

  private removePacks(moveId: string): void {
    for (const file of [this.bundle(moveId), this.bundle(moveId) + '.sealed']) {
      try { rmSync(file, { force: true }); }
      catch { /* The retained owner-only pack can be reclaimed after the settled receipt. */ }
    }
  }
}

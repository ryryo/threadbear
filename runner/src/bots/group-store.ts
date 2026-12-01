import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { atomicWriteFileSync } from '../fsutil.ts';
import { PERMISSION_MODES } from '../protocol.ts';
import { bookFile, parseBook } from './group-ledger.ts';
import { callIn, type GroupRound } from './group-round.ts';
import { groupMentions } from './group-mentions.ts';
import type { Bot, BotRepository, RosterFlags } from './repository.ts';

const id = z.uuid();
const date = z.iso.datetime();
export const groupFolder = z.string().trim().min(1).max(4096);
export const groupDraft = z.object({
  title: z.string().trim().min(1).max(120),
  teamId: id,
  memberIds: z.array(id).min(1).max(12),
  adminId: id,
  mode: z.enum(['admin', 'everyone']).default('admin'),
  ceiling: z.enum(PERMISSION_MODES).default('ask'),
  notice: z.string().trim().max(2000).optional(),
  workFolder: groupFolder.optional(),
  autoMemory: z.boolean().optional(),
});
const revision = z.int().positive();
const chiefGroupDraft = z.strictObject({
  ...groupDraft.omit({ notice: true, workFolder: true, autoMemory: true }).shape,
  memberIds: z.array(id).min(2).max(12), mode: z.literal('admin'), ceiling: z.enum(['ask', 'plan']),
});
const chiefCreationProof = z.strictObject({
  receiptId: id, fingerprint: z.hash('sha256'), workspaceId: id, ownerRunnerId: z.string().min(1), epoch: revision,
  teamId: z.string().min(1), chiefId: z.string().min(1), conversationId: z.string().min(1), threadId: z.string().min(1),
  turnId: z.string().min(1), inputSeq: revision,
});
export type ChiefGroupCreation = z.infer<typeof chiefCreationProof>;
const chiefCreationReceipt = chiefCreationProof.extend({ groupId: id, groupRevision: z.literal(1), draft: chiefGroupDraft });
export type ChiefGroupCreationReceipt = z.infer<typeof chiefCreationReceipt>;
type ChiefGroupCreationResult = Pick<ChiefGroupCreationReceipt, 'receiptId' | 'groupId' | 'groupRevision'>;

const group = groupDraft.extend({ id, revision, adminId: id.nullable(), archivedAt: date.optional(), pinned: z.boolean().optional(), hidden: z.boolean().optional() });
const entry = z.looseObject({ seq: z.int().positive(), id: z.string(), kind: z.string(), at: date });
const schedule = z.object({ id, ceiling: z.enum(PERMISSION_MODES), settingsRevision: z.int().positive() });
export type GroupSchedule = z.infer<typeof schedule>;
const todoItem = z.object({ id, text: z.string().min(1).max(200), done: z.boolean(), createdBy: id, createdAt: date });
const todos = z.array(todoItem).max(100);
export const groupTodoCommand = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('add'), text: z.string().transform(text => text.replace(/\s+/g, ' ').trim()).pipe(todoItem.shape.text) }),
  z.object({ action: z.literal('check'), id: z.string().min(1).max(36), done: z.boolean().optional() }),
  z.object({ action: z.literal('remove'), id: z.string().min(1).max(36) }),
  z.object({ action: z.literal('clear') }),
]);
export type GroupTodoCommand = z.input<typeof groupTodoCommand>;
const post = z.object({
  schedule: schedule.optional(),
  eventId: id, seq: z.int().positive(), operationId: z.string().min(1).max(128),
  text: z.string().min(1).max(30_000), calleeIds: z.array(id), ordered: z.boolean(),
  mentions: z.array(z.object({ start: z.int().nonnegative(), end: z.int().positive(), botIds: z.array(id) })).default([]),
});
const call = z.object({
  id, callId: id, name: z.string(), status: z.enum(['waiting', 'speaking', 'done', 'failed', 'stopped']),
  note: z.string().optional(), by: id.optional(), batch: z.int().optional(), batchKey: id.optional(),
  ordered: z.boolean().optional(), summary: z.boolean().optional(), threadId: id.optional(), turnId: z.string().optional(),
});
const roundSchema = z.object({
  id, roomId: id, schedule: schedule.optional(), sourceSeq: z.int().positive(), status: z.enum(['running', 'finalizing', 'done', 'stopped']),
  batches: z.int().nonnegative(), slots: z.array(call),
});
const batch = z.object({
  key: id, by: id, origin: id, operationId: z.string().min(1).max(128), note: z.string(),
  pending: z.array(id), doneIds: z.array(id), results: z.array(z.int().positive()),
  summary: id.optional(),
});
const snapshot = z.object({
  group, creation: z.object({ id: z.string().min(1).max(128), fingerprint: z.string() }).optional(), frozen: z.boolean(), round: roundSchema.optional(), posts: z.array(post), batches: z.array(batch), idleRelays: z.int().nonnegative().default(0),
  threads: z.record(id, z.object({ id, threadId: id, sessionId: id })),
});
export type Group = z.infer<typeof group>;
export type GroupDraft = z.input<typeof groupDraft>;
export type GroupChanges = Partial<Omit<GroupDraft, 'teamId' | 'adminId'> & { adminId: string | null }>;
export type GroupPost = z.infer<typeof post>;
export type GroupEvent = z.infer<typeof entry>;
export type GroupBatch = z.infer<typeof batch>;
export type GroupBook = z.infer<typeof snapshot> & { events: GroupEvent[] };
type Write = (file: string, body: string, mode: number) => void;

// Runner-only historical proof, not a grant to replay or to open a Group.
export function readChiefGroupCreation(book: GroupBook): ChiefGroupCreationReceipt | undefined {
  const rows = book.events.filter(row => row.chiefCreation !== undefined || (row.kind === 'group-created' && row.origin === 'chief'));
  if (!rows.length) return;
  const [row] = rows;
  const parsed = chiefCreationReceipt.safeParse(row.chiefCreation);
  if (rows.length !== 1 || book.events[0] !== row || row.seq !== 1 || row.kind !== 'group-created' || row.origin !== 'chief' ||
      book.creation || book.events.slice(1).some(event => event.kind === 'group-created') || !parsed.success) {
    throw new Error('Invalid saved Chief creation provenance.');
  }
  const saved = parsed.data;
  const { group } = book;
  const { draft } = saved;
  if (saved.groupId !== group.id || saved.teamId !== draft.teamId || saved.teamId !== group.teamId ||
      saved.chiefId !== draft.adminId || !draft.memberIds.includes(draft.adminId) ||
      new Set(draft.memberIds).size !== draft.memberIds.length ||
      (group.revision === saved.groupRevision && !isDeepStrictEqual(groupDraft.parse(group), draft))) {
    throw new Error('The Chief creation provenance does not match the saved Group.');
  }
  return saved;
}

export function readGroupBook(groupId: string, text: string): GroupBook {
  const valid = id.parse(groupId);
  const { rows, torn } = parseBook(text);
  const last = rows.pop();
  if (torn || last?.kind !== 'state' || last.id !== valid) throw new Error('The Group has no complete saved state.');
  const state = snapshot.parse(last.state);
  if (state.group.id !== valid || (state.round && state.round.roomId !== valid)) throw new Error('The Group identity changed on disk.');
  const book = { ...state, events: rows.map(row => entry.parse(row)) };
  readChiefGroupCreation(book);
  return book;
}

export class GroupStore {
  private readonly root: string;
  private readonly repo: BotRepository;
  private readonly protect: (keptDelegation?: true, requiresOptionalAdmin?: true) => void;
  private readonly write: Write;
  private readonly books = new Map<string, GroupBook>();
  private writingChiefGroup = false;

  constructor(root: string, repo: BotRepository, protect: GroupStore['protect'], write: Write = atomicWriteFileSync) {
    this.root = join(root, 'groups');
    this.repo = repo;
    this.protect = protect;
    this.write = write;
  }

  private path(id: string): string {
    return join(this.root, bookFile(id));
  }

  private save(book: GroupBook, keptDelegation?: true): void {
    const { events, ...state } = book;
    const record = { seq: (events.at(-1)?.seq ?? 0) + 1, id: book.group.id, kind: 'state', state };
    this.protect(keptDelegation, book.group.adminId === null ? true : undefined);
    this.write(this.path(book.group.id), [...events, record].map(row => JSON.stringify(row)).join('\n') + '\n', 0o600);
    this.books.set(book.group.id, book);
  }

  get(groupId: string): GroupBook {
    const valid = id.parse(groupId);
    const known = this.books.get(valid);
    if (known) return structuredClone(known);
    const book = this.loadBook(valid);
    this.books.set(valid, book);
    return structuredClone(book);
  }

  private loadBook(groupId: string): GroupBook {
    const file = this.path(id.parse(groupId));
    if (!lstatSync(file).isFile()) throw new Error('The Group book must be a regular file.');
    return readGroupBook(groupId, readFileSync(file, 'utf8'));
  }

  list(): Group[] {
    try {
      return readdirSync(this.root, { withFileTypes: true }).filter(item => item.isFile() && item.name.endsWith('.jsonl'))
        .map(item => this.get(item.name.slice(0, -6)).group);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  member(group: Group, botId: string): Bot | undefined {
    if (!group.memberIds.includes(botId) || this.repo.teamIdForBot(botId) !== group.teamId) return undefined;
    const bot = this.repo.get(botId);
    return bot.archivedAt || bot.privacy ? undefined : bot;
  }

  keeper(group: Group): Bot | undefined {
    const admin = group.adminId === null ? undefined : this.member(group, group.adminId);
    if (admin) return admin;
    for (const id of group.memberIds) {
      const member = this.member(group, id);
      if (member) return member;
    }
    return undefined;
  }

  private validate(group: Group): void {
    if (group.teamId !== this.repo.workspaceId()) this.repo.team(group.teamId);
    if (new Set(group.memberIds).size !== group.memberIds.length ||
        (group.adminId !== null && !group.memberIds.includes(group.adminId))) {
      throw new Error('Choose distinct Group members and an admin from those members.');
    }
    for (const id of group.memberIds) {
      if (!this.member(group, id)) throw new Error('Group members must be active non-Private Bots on its team.');
    }
  }

  teams() {
    return [{ id: this.repo.workspaceId(), title: 'Workspace', memberIds: this.repo.list()
      .filter(bot => this.repo.teamIdForBot(bot.id) === this.repo.workspaceId()).map(bot => bot.id) }, ...this.repo.teams()];
  }

  create(input: GroupDraft, operationId?: string): Group {
    const draft = groupDraft.parse(input);
    const fingerprint = createHash('sha256').update(JSON.stringify(draft)).digest('hex');
    const known = operationId && this.list().map(group => this.get(group.id)).find(book => book.creation?.id === operationId);
    if (known) {
      if (known.creation?.fingerprint !== fingerprint) throw new Error('That operation ID already names a different Group.');
      return known.group;
    }
    const profile = { ...draft, id: randomUUID(), revision: 1 };
    this.validate(profile);
    this.save({ group: profile, ...(operationId && { creation: { id: operationId, fingerprint } }), frozen: false, posts: [], batches: [], idleRelays: 0, threads: {}, events: [] });
    return structuredClone(profile);
  }

  // A fresh scan includes archived Groups and saves whose acknowledgement was
  // lost. Unlike list(), tolerate ENOENT only for the not-yet-created directory.
  private chiefGroupCreations() {
    const receipts = new Map<string, ChiefGroupCreationReceipt>();
    const ownerOperations = new Set<string>();
    let files: string[];
    try { files = readdirSync(this.root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { receipts, ownerOperations };
      throw error;
    }
    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const book = this.loadBook(file.slice(0, -6));
      if (book.creation) ownerOperations.add(book.creation.id.toLowerCase());
      const receipt = readChiefGroupCreation(book);
      if (!receipt) continue;
      const key = receipt.receiptId.toLowerCase();
      if (receipts.has(key)) throw new Error('Duplicate Chief Group creation receipt.');
      receipts.set(key, receipt);
    }
    return { receipts, ownerOperations };
  }

  findChiefGroupCreation(receiptId: string): ChiefGroupCreationReceipt | undefined {
    const key = id.parse(receiptId).toLowerCase();
    return this.chiefGroupCreations().receipts.get(key);
  }

  savedChiefCreations(): ChiefGroupCreationReceipt[] {
    return [...this.chiefGroupCreations().receipts.values()];
  }

  // The caller owns policy, live turn admission and the format fence. Count
  // and commit synchronously on the owning store, never across an await.
  createChiefGroup(input: GroupDraft, proof: ChiefGroupCreation, maxCreated: number, protect: () => void,
    createdAt = new Date().toISOString()): ChiefGroupCreationResult {
    if (this.writingChiefGroup) throw new Error('A Chief Group creation is already in progress.');
    this.writingChiefGroup = true;
    try {
      const { mode = 'admin', ceiling = 'ask', ...rest } = input;
      const draft = chiefGroupDraft.parse({ ...rest, mode, ceiling });
      const origin = chiefCreationProof.parse(proof);
      const limit = revision.parse(maxCreated);
      if (draft.teamId !== origin.teamId || draft.teamId === origin.workspaceId || draft.adminId !== origin.chiefId) {
        throw new Error('A Chief Group must use its own team and the Chief as admin.');
      }
      const assertOwner = () => {
        const { workspaceId, ownerRunnerId, epoch } = this.repo.workspaceIdentity();
        if (workspaceId !== origin.workspaceId || ownerRunnerId !== origin.ownerRunnerId || epoch !== origin.epoch) {
          throw new Error('The Chief Group workspace ownership changed.');
        }
      };
      assertOwner();
      const { receipts, ownerOperations } = this.chiefGroupCreations();
      const { receiptId } = origin;
      const key = receiptId.toLowerCase();
      const known = receipts.get(key);
      if (known) {
        const { groupId, groupRevision, draft: savedDraft, ...savedOrigin } = known;
        if (!isDeepStrictEqual(savedOrigin, origin) || !isDeepStrictEqual(savedDraft, draft)) {
          throw new Error('That operation ID already names a different Chief Group creation.');
        }
        protect();
        assertOwner();
        return { receiptId, groupId, groupRevision };
      }
      if (ownerOperations.has(key)) throw new Error('That operation ID already names an owner Group creation.');
      if ([...receipts.values()].filter(receipt => receipt.teamId === draft.teamId && receipt.chiefId === origin.chiefId).length >= limit) {
        throw new Error('This Chief has reached its Group creation limit for the Team.');
      }
      const profile: Group = { ...draft, id: randomUUID(), revision: 1 };
      const result = { receiptId, groupId: profile.id, groupRevision: 1 as const };
      const book: GroupBook = { group: profile, frozen: false, posts: [], batches: [], idleRelays: 0, threads: {}, events: [] };
      this.append(book, 'group-created', date.parse(createdAt), { origin: 'chief', chiefCreation: { ...origin, ...result, draft } });
      protect();
      assertOwner();
      this.validate(profile);
      this.save(book);
      return result;
    } finally { this.writingChiefGroup = false; }
  }

  change<T>(id: string, write: (book: GroupBook) => T, keptDelegation?: true): T {
    const book = this.get(id);
    const creation = readChiefGroupCreation(book);
    const value = write(book);
    if (!isDeepStrictEqual(creation, readChiefGroupCreation(book))) {
      throw new Error('The saved Chief creation cannot be changed.');
    }
    this.save(book, keptDelegation);
    return structuredClone(value);
  }

  update(id: string, expectedRevision: number, changes: GroupChanges): Group {
    return this.change(id, book => {
      if (book.group.revision !== expectedRevision || book.group.archivedAt) throw new Error('The Group changed.');
      const members = changes.memberIds ?? book.group.memberIds;
      const previousAdmin = book.group.adminId;
      const adminId = changes.adminId === undefined
        ? (previousAdmin !== null && members.includes(previousAdmin) ? previousAdmin : null)
        : changes.adminId;
      const next = group.parse({ ...book.group, ...changes, adminId, revision: book.group.revision + 1 });
      this.validate(next);
      book.group = next;
      for (const slot of book.round?.slots ?? []) {
        if (!next.memberIds.includes(slot.id) && (slot.status === 'waiting' || slot.status === 'speaking')) slot.status = 'stopped';
      }
      return next;
    });
  }

  setRosterFlags(id: string, expectedRevision: number, flags: RosterFlags, protect?: () => void): Group {
    return this.change(id, book => {
      if (book.group.revision !== expectedRevision || book.group.archivedAt) throw new Error('The Group changed.');
      protect?.();
      book.group = { ...book.group, ...flags, revision: book.group.revision + 1 };
      return book.group;
    });
  }

  append(book: GroupBook, kind: string, at: string, fields: Record<string, unknown>): GroupEvent {
    const row = { ...fields, id: randomUUID(), seq: (book.events.at(-1)?.seq ?? 0) + 1, at, kind };
    book.events.push(row);
    return row;
  }

  todos(id: string) {
    return todos.parse(this.get(id).events.findLast(row => row.kind === 'group-todo')?.todos ?? []);
  }

  changeTodos(id: string, command: Exclude<GroupTodoCommand, { action: 'list' }>, by: string, at: string) {
    const items = this.todos(id);
    switch (command.action) {
      case 'add':
        if (items.length >= 100) throw new Error('The shared to-do list is full. Remove an item or clear completed items.');
        items.push({ id: randomUUID(), text: command.text, done: false, createdBy: by, createdAt: at });
        break;
      case 'clear':
        return this.saveTodos(id, items.filter(item => !item.done), at);
      case 'check':
      case 'remove': {
        const matches = items.filter(item => item.id.startsWith(command.id));
        if (matches.length !== 1) throw new Error('Choose one to-do by ID.');
        const [item] = matches;
        if (command.action === 'remove') return this.saveTodos(id, items.filter(other => other !== item), at);
        item.done = command.done ?? true;
        break;
      }
    }
    return this.saveTodos(id, items, at);
  }

  private saveTodos(id: string, items: z.infer<typeof todos>, at: string) {
    return this.change(id, book => {
      if (book.group.archivedAt) throw new Error('This Group is archived.');
      const checked = todos.parse(items);
      const saved = book.events.findLast(row => row.kind === 'group-todo');
      if (saved) saved.todos = checked;
      else this.append(book, 'group-todo', at, { todos: checked });
      return items;
    });
  }

  post(id: string, operationId: string, text: string, at: string, scheduled?: GroupSchedule, author?: Pick<Bot, 'id' | 'name'>): GroupPost {
    const book = this.get(id);
    if (book.group.archivedAt) throw new Error('This Group is archived.');
    const previous = book.events.find(event => event.kind === 'post' && event.operationId === operationId);
    if (previous) {
      if (previous.text !== text || previous.memberId !== author?.id ||
          (previous.schedule as GroupSchedule | undefined)?.id !== scheduled?.id) throw new Error('That operation ID already names a different post.');
      return post.parse({ ...previous, eventId: previous.id });
    }
    const members = book.group.memberIds.filter(id => id !== author?.id).flatMap(id => this.member(book.group, id) ?? []);
    const mentioned = groupMentions(text, members);
    const mentions = mentioned.map(span => ({
      start: span.start, end: span.end, botIds: 'bot' in span ? [span.bot.id] : members.map(bot => bot.id),
    }));
    const calleeIds = [...new Set(mentions.flatMap(span => span.botIds))];
    const ordered = !calleeIds.length && (book.group.mode === 'everyone' || book.group.adminId === null || book.group.adminId === author?.id);
    const admin = members.find(bot => bot.id === book.group.adminId);
    const fallback = [
      ...(admin ? [admin.id] : []),
      ...(ordered ? members.filter(bot => bot.id !== book.group.adminId).map(bot => bot.id) : []),
    ];
    const fields = {
      operationId, text, ...(scheduled && { schedule: scheduled }), ...(author && { memberId: author.id, authorName: author.name }),
      calleeIds: calleeIds.length ? calleeIds : fallback, mentions, ordered,
    };
    const event = this.append(book, 'post', at, fields);
    const ready = post.parse({ ...event, eventId: event.id });
    book.posts.push(ready);
    book.idleRelays = 0;
    this.save(book);
    return structuredClone(ready);
  }

  startNext(id: string): GroupRound | undefined {
    const book = this.get(id);
    if (book.frozen || book.group.archivedAt || !book.posts.length || book.round?.status === 'running' || book.round?.status === 'finalizing') return undefined;
    const post = book.posts.shift()!;
    const peers = post.calleeIds.flatMap(id => this.member(book.group, id) ?? []);
    const round: GroupRound = {
      id: randomUUID(), roomId: id, sourceSeq: post.seq, status: 'running', batches: 0, slots: [],
      ...(post.schedule && { schedule: post.schedule }),
    };
    callIn(round, peers, post.text, undefined, { ordered: post.ordered });
    book.round = round;
    book.batches = [];
    this.save(book);
    return structuredClone(round);
  }

  freeze(id: string, at: string, archiveRevision?: number): GroupBook {
    return this.change(id, book => {
      if (archiveRevision !== undefined) {
        if (book.group.revision !== archiveRevision || book.group.archivedAt) throw new Error('The Group changed.');
        book.group = { ...book.group, archivedAt: at, revision: archiveRevision + 1 };
      }
      book.frozen = true;
      if (book.round && book.round.status !== 'done') {
        book.round.status = 'stopped';
        for (const slot of book.round.slots) if (slot.status === 'waiting' || slot.status === 'speaking') slot.status = 'stopped';
      }
      this.append(book, 'stopped', at, { roundId: book.round?.id });
      return book;
    });
  }
}

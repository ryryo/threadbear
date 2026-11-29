import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { atomicWriteFileSync } from '../fsutil.ts';
import { PERMISSION_MODES } from '../protocol.ts';
import { absoluteGroupFolder, checkGroupFolderRoots, groupFolderBinding, identifyGroupFolder, requireGroupFolder, sameGroupWorkspaceOwner } from './group-folder.ts';
import { bookFile, parseBook } from './group-ledger.ts';
import { lastUserPostAtMs } from './group-list-activity.ts';
import { callIn, type GroupRound } from './group-round.ts';
import { groupMentions } from './group-mentions.ts';
import { groupPost as post, groupSchedule as schedule, readGroupPost, type GroupPost, type GroupReviewLanguage, type GroupSchedule } from './group-post.ts';
import type { GroupHistoryWriteFence } from './group-history-write-fence.ts';
import { readPairedGroupPage, type PairedGroupCursor, type PairedPageBook } from './paired-group-page.ts';
import { botOperationId, type Bot, type BotRepository, type BotWorkspaceIdentity } from './repository.ts';

export { readGroupPost, type GroupPost, type GroupReviewLanguage, type GroupSchedule } from './group-post.ts';

const id = z.uuid();
const date = z.iso.datetime();
const revision = z.int().positive();
export const groupDraft = z.object({
  title: z.string().trim().min(1).max(120),
  teamId: id,
  memberIds: z.array(id).min(1).max(12),
  adminId: id,
  mode: z.enum(['admin', 'everyone']).default('admin'),
  ceiling: z.enum(PERMISSION_MODES).default('ask'),
});
// Missing or malformed saved IDs are not an explicit unset.
const savedAdminId = id.nullable();
const notice = z.string().trim().max(2000, 'A Group notice can hold at most 2000 characters.');
const group = groupDraft.extend({
  adminId: savedAdminId, id, revision, archivedAt: date.optional(),
  // Old titles were always explicit. Only a cleared name needs a marker.
  named: z.literal(false).optional(), notice: notice.optional(), pinned: z.boolean().optional(), hidden: z.boolean().optional(),
});
const groupUpdate = groupDraft.pick({ title: true, memberIds: true }).extend({
  adminId: savedAdminId,
  mode: groupDraft.shape.mode.removeDefault(),
  ceiling: groupDraft.shape.ceiling.removeDefault(),
}).partial();

// Match DS-Bot's cleanRoomName (d104d9ca, roster.js and text.js): unquote,
// collapse whitespace and cap an explicit name, not an automatic one.
function clipTitle(value: string, limit: number): string {
  // A UTF-16 cap must not split an emoji into an invalid JSON string for GPUI.
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
}
function cleanSettingsName(value: string): string {
  return clipTitle(value.trim().replace(/^["'“”「『《]+|["'“”」』》]+$/g, '').trim().replace(/\s+/g, ' '), 60);
}
export const groupSettingsCommand = z.strictObject({
  expectedRevision: revision, operationId: botOperationId,
  changes: z.union([
    z.strictObject({ name: z.string() }), z.strictObject({ notice }), z.strictObject({ mode: groupUpdate.shape.mode.unwrap() }),
    z.strictObject({ admin: savedAdminId }), z.strictObject({ pinned: z.boolean() }), z.strictObject({ hidden: z.boolean() }),
  ]),
});
const settingsReceipt = z.object({
  workspaceId: id, ownerRunnerId: z.string().min(1), epoch: revision,
  operationId: botOperationId, expectedRevision: revision, revision, fingerprint: z.hash('sha256'),
});
export type GroupSettingsCommand = z.input<typeof groupSettingsCommand>;
export type GroupSettingsBinding = {
  owner: BotWorkspaceIdentity;
  // Trusted Runner callback bound to this lease, connection and Group ID. It
  // must check current authority synchronously and return true only if current.
  assertCurrent: (groupId: string) => true;
};
export const groupFolderCommand = z.strictObject({
  expectedRevision: revision, operationId: botOperationId, folder: absoluteGroupFolder.nullable(),
});
export type GroupFolderCommand = z.input<typeof groupFolderCommand>;
export type GroupFolderSettingsBinding = GroupSettingsBinding & {
  // Verify the live native owner connection and exact selection (or clear) for
  // this Group. A browser settings lease is not sufficient.
  assertNativeFolder: (groupId: string, selectedPath: string | null) => true;
  // Trusted, current CLI data roots; GroupStore also checks Runner home and Private Bots.
  protectedRoots: () => readonly string[];
  assertWritable?: () => void;
};
type GroupSettingsResult = { status: 'conflict'; group: Group } |
  { status: 'saved'; group: Group; committedRevision: number; replayed: boolean };
const entry = z.looseObject({ seq: z.int().positive(), id: z.string(), kind: z.string(), at: date });
const call = z.object({
  id, callId: id, name: z.string(), status: z.enum(['waiting', 'speaking', 'done', 'failed', 'stopped']),
  note: z.string().optional(), by: id.optional(), batch: z.int().optional(), batchKey: id.optional(),
  ordered: z.boolean().optional(), summary: z.boolean().optional(), threadId: id.optional(), turnId: z.string().optional(),
  sourceSeq: z.int().positive().optional(),
  reading: z.object({ through: z.int().nonnegative(), after: z.int().nonnegative().optional() }).optional(),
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
// These are ThreadStore sequence references, not a second copy of the words.
// Receipts live with the call until settlement, including while a line is held.
const speech = z.object({
  through: z.int().positive(), seen: z.array(z.string()), held: z.array(z.int().positive()),
  called: z.array(id), posted: z.array(z.int().positive()),
  candidate: z.int().positive().optional(), lastLine: z.int().positive().optional(),
  lastPosted: z.array(z.int().positive()).optional(), lastAt: z.int().optional(),
  worked: z.boolean(),
});
export type GroupSpeech = z.infer<typeof speech>;
const reviewKeeperChange = z.strictObject({
  owner: z.strictObject({ workspaceId: id, ownerRunnerId: z.string().min(1), epoch: revision }),
  groupId: id, fromRevision: revision, revision, previousKeeperId: id, keeperId: id,
  oldWindowHash: z.hash('sha256'), replacementWindowHash: z.hash('sha256'),
}).refine(change => change.revision === change.fromRevision + 1 && change.previousKeeperId !== change.keeperId &&
  change.oldWindowHash !== change.replacementWindowHash, 'Invalid Group review keeper change.');
const snapshot = z.object({
  group, creation: z.object({ id: z.string().min(1).max(128), fingerprint: z.string() }).optional(), frozen: z.boolean(), round: roundSchema.optional(), posts: z.array(post), batches: z.array(batch), idleRelays: z.int().nonnegative().default(0),
  settingsReceipts: z.array(settingsReceipt).optional(),
  reviewKeeperChange: reviewKeeperChange.optional(),
  // Not on the public Group profile. Clearing the binding must not erase the fence.
  workFolderBinding: groupFolderBinding.optional(),
  localFolderUsed: z.literal(true).optional(),
  extraDelegation: z.literal(true).optional(),
  stepSpeechUsed: z.literal(true).optional(),
  stepSpeech: z.record(id, speech).optional(),
  stepOrigins: z.record(id, id).optional(),
  seen: z.record(id, z.object({ threadId: id, sessionId: z.string().min(1), through: z.int().nonnegative() })).optional(),
  threads: z.record(id, z.object({ id, threadId: id, sessionId: id })),
});
export type Group = z.infer<typeof group>;
export type GroupDraft = z.input<typeof groupDraft>;
export type GroupUpdate = z.input<typeof groupUpdate>;
export type GroupEvent = z.infer<typeof entry>;

export function isOwnerGroupPost(row: GroupEvent | undefined): boolean {
  // GroupStore.post is shared by authenticated owner/device submission and
  // scheduled delivery. Member replies never pass through this writer.
  return row?.schedule === undefined && readGroupPost(row) !== undefined;
}
export type GroupBatch = z.infer<typeof batch>;
export type GroupBook = z.infer<typeof snapshot> & { events: GroupEvent[] };
export type GroupReviewKeeperChange = z.infer<typeof reviewKeeperChange>;
type ReviewWindowHashes = Pick<GroupReviewKeeperChange, 'oldWindowHash' | 'replacementWindowHash'>;
export type GroupReviewKeeperChangeOptions = {
  // Trusted, synchronous proof over the verified old book and proposed update.
  prove: (previous: GroupBook, next: GroupBook, owner: BotWorkspaceIdentity) => ReviewWindowHashes | undefined;
  protect: () => true;
};
type Write = (file: string, body: string, mode: number) => void;

export function groupBookNeedsSettingsFormat({ group, settingsReceipts }: Pick<GroupBook, 'group' | 'settingsReceipts'>): boolean {
  return group.adminId === null || group.named !== undefined || group.notice !== undefined ||
    group.pinned !== undefined || group.hidden !== undefined || settingsReceipts !== undefined;
}

export function groupBookHasLocalFolder(book: Pick<GroupBook, 'workFolderBinding' | 'localFolderUsed'>): boolean {
  return book.workFolderBinding !== undefined || book.localFolderUsed === true;
}

export function groupBookHasReviewKeeperChange(book: Pick<GroupBook, 'reviewKeeperChange'>): boolean {
  return book.reviewKeeperChange !== undefined;
}

function reviewKeeperChangeFitsGroup(change: GroupReviewKeeperChange, group: Group): boolean {
  return change.groupId === group.id && (change.revision < group.revision || (change.revision === group.revision &&
    !group.memberIds.includes(change.previousKeeperId) && group.memberIds.includes(change.keeperId)));
}

export function readGroupBook(groupId: string, text: string): GroupBook {
  const valid = id.parse(groupId);
  const { rows, torn } = parseBook(text);
  const last = rows.pop();
  if (torn || last?.kind !== 'state' || last.id !== valid) throw new Error('The Group has no complete saved state.');
  const state = snapshot.parse(last.state);
  if (state.group.id !== valid || (state.round && state.round.roomId !== valid)) throw new Error('The Group identity changed on disk.');
  if (state.reviewKeeperChange && !reviewKeeperChangeFitsGroup(state.reviewKeeperChange, state.group)) {
    throw new Error('The Group review keeper change does not match the saved Group.');
  }
  return { ...state, events: rows.map(row => entry.parse(row)) };
}

export class GroupStore {
  private readonly root: string;
  private readonly repo: BotRepository;
  private readonly protect: (keptDelegation?: true) => void;
  private readonly protectOptionalAdmin?: (keptDelegation?: true) => true;
  private readonly protectWorkFolder?: (keptDelegation?: true) => true;
  private readonly reviewKeeperChanges?: GroupReviewKeeperChangeOptions;
  private readonly historyWrites?: GroupHistoryWriteFence;
  private readonly write: Write;
  private readonly books = new Map<string, GroupBook>();

  // The trusted caller must synchronously verify ownership, supervisor support
  // and the durable format marker before returning true. No legacy caller opts in.
  constructor(root: string, repo: BotRepository, protect: (keptDelegation?: true) => void, write: Write = atomicWriteFileSync,
    protectOptionalAdmin?: (keptDelegation?: true) => true, protectWorkFolder?: (keptDelegation?: true) => true,
    reviewKeeperChanges?: GroupReviewKeeperChangeOptions, historyWrites?: GroupHistoryWriteFence) {
    this.root = join(root, 'groups');
    this.repo = repo;
    this.protect = protect;
    this.write = write;
    this.protectOptionalAdmin = protectOptionalAdmin;
    this.protectWorkFolder = protectWorkFolder;
    this.reviewKeeperChanges = reviewKeeperChanges;
    this.historyWrites = historyWrites;
  }

  private path(id: string): string {
    return join(this.root, bookFile(id));
  }

  async writeAfterHistoryRevoked<T>(save: () => T): Promise<T> {
    return this.historyWrites ? this.historyWrites.write(save) : save();
  }

  private save(book: GroupBook, keptDelegation?: true, authorize?: () => void, verifyFolderWrite?: () => void,
    reviewKeeperOwner?: BotWorkspaceIdentity): void {
    const previous = this.books.get(book.group.id);
    if (!verifyFolderWrite && (book.localFolderUsed !== previous?.localFolderUsed ||
        !isDeepStrictEqual(book.workFolderBinding, previous?.workFolderBinding))) {
      throw new Error('Change the Group folder only through the trusted native operation.');
    }
    if (!isDeepStrictEqual(book.reviewKeeperChange, previous?.reviewKeeperChange)) {
      throw new Error('Record a Group review keeper change only through a verified owner update.');
    }
    savedAdminId.parse(book.group.adminId);
    authorize?.();
    verifyFolderWrite?.();
    this.protect(keptDelegation);
    const keeperChange = previous && reviewKeeperOwner && this.proveReviewKeeperChange(previous, book, reviewKeeperOwner);
    if (keeperChange) book.reviewKeeperChange = keeperChange;
    if (book.reviewKeeperChange && !reviewKeeperChangeFitsGroup(book.reviewKeeperChange, book.group)) {
      throw new Error('The Group review keeper change does not match the Group.');
    }
    const { events, ...state } = book;
    // Keep a bounded title in the legacy title slot even for long generated
    // names. Reads derive the full current title from eligible members.
    if (state.group.named === false) state.group = { ...state.group, title: clipTitle(state.group.title, 120) };
    const record = { seq: (events.at(-1)?.seq ?? 0) + 1, id: book.group.id, kind: 'state', state };
    // The whole book is rewritten for posts, rounds and archival too. Guard
    // those rewrites (and reassignments) here, not just the settings entry point.
    if (groupBookHasLocalFolder(book) || (previous && groupBookHasLocalFolder(previous))) {
      if (this.protectWorkFolder?.(keptDelegation) !== true) {
        throw new Error('This Group folder needs an updated Runner supervisor.');
      }
    } else if (groupBookNeedsSettingsFormat(book) || (previous && groupBookNeedsSettingsFormat(previous))) {
      if (this.protectOptionalAdmin?.(keptDelegation) !== true) {
        throw new Error('These Group settings need an updated Runner supervisor.');
      }
    }
    if (groupBookHasReviewKeeperChange(book) && this.reviewKeeperChanges?.protect() !== true) {
      throw new Error('This Group review keeper change needs an updated Runner supervisor.');
    }
    authorize?.();
    verifyFolderWrite?.();
    if (keeperChange && !sameGroupWorkspaceOwner(keeperChange.owner, this.workspaceIdentity())) {
      throw new Error('The Group review keeper workspace ownership changed.');
    }
    if (this.historyWrites && previous && !isDeepStrictEqual(groupHistoryMetadata(previous.group), groupHistoryMetadata(book.group))) {
      this.historyWrites.assertRevoked();
    }
    const text = [...events, record].map(row => JSON.stringify(row)).join('\n') + '\n';
    try {
      this.write(this.path(book.group.id), text, 0o600);
    } catch (error) {
      // The write may have landed. Reload before returning or saving another book.
      this.books.delete(book.group.id);
      throw error;
    }
    this.books.set(book.group.id, book);
  }

  get(groupId: string): GroupBook {
    return this.copyBook(this.committedBook(groupId));
  }

  private committedBook(groupId: string): GroupBook {
    const valid = id.parse(groupId);
    const known = this.books.get(valid);
    if (known) return known;
    const file = this.path(valid);
    if (!lstatSync(file).isFile()) throw new Error('The Group book must be a regular file.');
    const book = readGroupBook(valid, readFileSync(file, 'utf8'));
    this.books.set(valid, book);
    return book;
  }

  readPairedPage(groupId: string, excluded: ReadonlySet<string>, scrub: (text: string) => string, cursor?: PairedGroupCursor) {
    const visible = new Map<string, Bot>();
    let source: PairedPageBook;
    try {
      const book = this.committedBook(groupId);
      if (book.group.id !== groupId) return;
      const group = book.group.named === false ? { ...book.group, title: this.autoTitle(book.group) } : book.group;
      for (const id of group.memberIds) {
        const member = !excluded.has(id) && this.member(group, id);
        if (member) visible.set(id, member);
      }
      source = { group, events: book.events, frozen: book.frozen,
        round: book.round && { status: book.round.status }, posts: { length: book.posts.length } };
    } catch {
      // A lagging discovery snapshot can still name a missing or unreadable book.
      return undefined;
    }
    return readPairedGroupPage(source, visible, scrub, cursor);
  }

  private autoTitle(group: Group): string {
    return ['You', ...group.memberIds.flatMap(id => this.member(group, id)?.name ?? [])].join(', ');
  }

  private copyBook(book: GroupBook): GroupBook {
    const copy = structuredClone(book);
    if (copy.group.named === false) copy.group.title = this.autoTitle(copy.group);
    return copy;
  }

  list(withActivity = false): (Group & { activityAtMs?: number })[] {
    try {
      return readdirSync(this.root, { withFileTypes: true }).filter(item => item.isFile() && item.name.endsWith('.jsonl'))
        .map(item => {
          const book = this.get(item.name.slice(0, -6));
          if (!withActivity) return book.group;
          const created = book.events[0]?.kind === 'group-created' ? Date.parse(book.events[0].at) : NaN;
          const posted = lastUserPostAtMs(book.events);
          const activityAtMs = Number.isFinite(created) ? Math.max(created, posted ?? created) : posted;
          return activityAtMs === undefined ? book.group : { ...book.group, activityAtMs };
        });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  workspaceIdentity(): BotWorkspaceIdentity {
    return this.repo.workspaceIdentity();
  }

  member(group: Group, botId: string | null): Bot | undefined {
    if (botId === null || !group.memberIds.includes(botId) || this.repo.teamIdForBot(botId) !== group.teamId) return undefined;
    try {
      const bot = this.repo.get(botId);
      return bot.archivedAt || bot.privacy ? undefined : bot;
    } catch (error) {
      if (error instanceof Error && error.message === 'Unknown Bot') return undefined;
      throw error;
    }
  }

  effectiveAdmin(group: Group): Bot | undefined {
    return this.member(group, group.adminId);
  }

  reviewKeeper(group: Group): Bot | undefined {
    const admin = this.effectiveAdmin(group);
    if (admin) return admin;
    for (const id of group.memberIds) {
      const member = this.member(group, id);
      if (member) return member;
    }
    return undefined;
  }

  // Historical evidence is retained on disk for the format fence, not reused
  // after another settings revision, a keeper change or a change of ownership.
  currentReviewKeeperChange(book: GroupBook, owner: BotWorkspaceIdentity): GroupReviewKeeperChange | undefined {
    const saved = this.books.get(book.group.id);
    if (!saved || saved.group.revision !== book.group.revision || !isDeepStrictEqual(saved.reviewKeeperChange, book.reviewKeeperChange)) {
      return undefined;
    }
    const { group, reviewKeeperChange: change } = saved;
    if (change && !group.archivedAt && change.revision === group.revision && reviewKeeperChangeFitsGroup(change, group) &&
        sameGroupWorkspaceOwner(change.owner, owner) && sameGroupWorkspaceOwner(owner, this.workspaceIdentity()) &&
        this.reviewKeeper(group)?.id === change.keeperId) return structuredClone(change);
    return undefined;
  }

  private proveReviewKeeperChange(previous: GroupBook, next: GroupBook, owner: BotWorkspaceIdentity): GroupReviewKeeperChange | undefined {
    const options = this.reviewKeeperChanges;
    if (!options) return undefined;
    const previousKeeperId = this.reviewKeeper(previous.group)?.id;
    if (!previousKeeperId || next.group.memberIds.includes(previousKeeperId)) return undefined;
    const keeperId = this.reviewKeeper(next.group)?.id;
    if (!keeperId) return undefined;

    const hashes = options.prove(this.copyBook(previous), this.copyBook(next), { ...owner });
    if (!hashes || hashes.oldWindowHash === hashes.replacementWindowHash) return undefined;
    return reviewKeeperChange.parse({ owner, groupId: next.group.id, fromRevision: previous.group.revision,
      revision: next.group.revision, previousKeeperId, keeperId,
      oldWindowHash: hashes.oldWindowHash, replacementWindowHash: hashes.replacementWindowHash });
  }

  private validate(group: Group, previous?: Group, appointingAdmin = false): void {
    if (group.teamId !== this.repo.workspaceId()) this.repo.team(group.teamId);
    if (new Set(group.memberIds).size !== group.memberIds.length || (group.adminId !== null && !group.memberIds.includes(group.adminId))) {
      throw new Error('Choose distinct Group members and an admin from those members.');
    }
    for (const id of group.memberIds) {
      // A settings edit doesn't re-add retained members who became ineligible.
      if (previous?.memberIds.includes(id) && !(appointingAdmin && id === group.adminId)) continue;
      if (!this.member(group, id)) throw new Error('Group members must be active non-Private Bots on its team.');
    }
  }

  teams() {
    return [{ id: this.repo.workspaceId(), title: 'Workspace', memberIds: this.repo.list()
      .filter(bot => this.repo.teamIdForBot(bot.id) === this.repo.workspaceId()).map(bot => bot.id) }, ...this.repo.teams()];
  }

  create(input: GroupDraft, operationId?: string, createdAt?: string, didSave?: (id: string) => void): Group {
    const draft = groupDraft.parse(input);
    const fingerprint = createHash('sha256').update(JSON.stringify(draft)).digest('hex');
    const known = operationId && this.list().map(group => this.get(group.id)).find(book => book.creation?.id === operationId);
    if (known) {
      if (known.creation?.fingerprint !== fingerprint) throw new Error('That operation ID already names a different Group.');
      return known.group;
    }
    const profile = { ...draft, id: randomUUID(), revision: 1 };
    this.validate(profile);
    const book: GroupBook = { group: profile, ...(operationId && { creation: { id: operationId, fingerprint } }),
      frozen: false, posts: [], batches: [], idleRelays: 0, threads: {}, events: [] };
    if (createdAt) this.append(book, 'group-created', createdAt, {});
    this.save(book);
    didSave?.(profile.id);
    return structuredClone(profile);
  }

  change<T>(id: string, write: (book: GroupBook) => T, keptDelegation?: true): T {
    const book = this.get(id);
    const value = write(book);
    // The callback can retain the draft or supply objects it will reuse later.
    this.save(structuredClone(book), keptDelegation);
    return structuredClone(value);
  }

  update(id: string, expectedRevision: number, changes: GroupUpdate): Group {
    const book = this.get(id);
    if (book.group.revision !== expectedRevision || book.group.archivedAt) throw new Error('The Group changed.');
    const next = this.applyUpdate(book, groupUpdate.parse(changes));
    this.save(book, undefined, undefined, undefined, this.workspaceIdentity());
    return structuredClone(next);
  }

  updateSettings(id: string, command: GroupSettingsCommand, binding: GroupSettingsBinding): GroupSettingsResult {
    const { changes: requested, ...request } = groupSettingsCommand.parse(command);
    const changes = 'name' in requested ? { name: cleanSettingsName(requested.name) } : requested;
    return this.commitSettings(id, request, changes, binding, book => {
      const current = book.group;
      if ('name' in changes && changes.name && (current.named === false || changes.name !== current.title) &&
          this.list().some(peer => peer.id !== id && !peer.archivedAt && peer.teamId === current.teamId &&
            peer.title.toLowerCase() === changes.name.toLowerCase())) {
        throw new Error('Another Group on this team already has that name.');
      }
      const next = this.applyUpdate(book, 'name' in changes && changes.name ? { title: changes.name } :
        'mode' in changes ? { mode: changes.mode } : 'admin' in changes ? { adminId: changes.admin } : {});
      if ('name' in changes && !changes.name) {
        next.named = false;
        next.title = this.autoTitle(next);
      }
      if ('notice' in changes) next.notice = changes.notice;
      if ('pinned' in changes) next.pinned = changes.pinned;
      if ('hidden' in changes) next.hidden = changes.hidden;
    });
  }

  setWorkFolder(id: string, command: GroupFolderCommand, binding: GroupFolderSettingsBinding): GroupSettingsResult {
    const { folder, ...request } = groupFolderCommand.parse(command);
    const owner = { ...binding.owner };
    let selected: GroupBook['workFolderBinding'];
    return this.commitSettings(id, request, { folder }, binding, book => {
      selected = folder === null ? undefined : identifyGroupFolder(folder, owner);
      this.applyUpdate(book, {});
      if (selected) book.workFolderBinding = selected;
      else delete book.workFolderBinding;
      book.localFolderUsed = true;
    }, {
      authorize: () => {
        if (binding.assertNativeFolder?.(id, folder) !== true) throw new Error('A current native Group folder selection is required.');
      },
      verify: () => {
        binding.assertWritable?.();
        if (!selected || folder === null) return;
        const protectedRoots = [dirname(dirname(resolve(this.root))), ...binding.protectedRoots(),
          ...this.repo.list().flatMap(bot => bot.privacy ? [bot.privacy.folder] : [])];
        const canonical = requireGroupFolder(selected, owner, folder);
        checkGroupFolderRoots(canonical, protectedRoots);
        if (folder !== canonical) checkGroupFolderRoots(folder, protectedRoots);
      },
    });
  }

  private commitSettings(id: string, { expectedRevision, operationId }: Pick<GroupSettingsCommand, 'expectedRevision' | 'operationId'>,
    changes: object, binding: GroupSettingsBinding, apply: (book: GroupBook) => void,
    native?: { authorize: () => void; verify: () => void }): GroupSettingsResult {
    const owner = { ...binding.owner };
    const authorize = () => {
      if (binding.assertCurrent(id) !== true) throw new Error('The Group settings lease is no longer current.');
      native?.authorize();
      if (!sameGroupWorkspaceOwner(owner, this.repo.workspaceIdentity())) throw new Error('The Group settings workspace ownership changed.');
    };
    authorize();
    const book = this.get(id);
    const current = book.group;
    if (current.archivedAt) throw new Error('This Group is archived.');
    const fingerprint = createHash('sha256').update(JSON.stringify({ expectedRevision, changes })).digest('hex');
    const known = book.settingsReceipts?.find(receipt => receipt.operationId === operationId && sameGroupWorkspaceOwner(receipt, owner));
    if (known) {
      authorize();
      if (known.fingerprint !== fingerprint || known.expectedRevision !== expectedRevision) {
        throw new Error('That operation ID already names a different Group settings change.');
      }
      return { status: 'saved', group: current, committedRevision: known.revision, replayed: true };
    }
    if (current.revision !== expectedRevision) {
      authorize();
      return { status: 'conflict', group: current };
    }

    apply(book);
    const next = book.group;
    (book.settingsReceipts ??= []).push({ workspaceId: owner.workspaceId, ownerRunnerId: owner.ownerRunnerId, epoch: owner.epoch,
      operationId, expectedRevision, revision: next.revision, fingerprint });
    this.save(book, undefined, authorize, native?.verify, native ? undefined : owner);
    return { status: 'saved', group: structuredClone(next), committedRevision: next.revision, replayed: false };
  }

  private applyUpdate(book: GroupBook, patch: GroupUpdate): Group {
    const current = book.group;
    if (patch.adminId === undefined && current.adminId !== null && !current.memberIds.includes(current.adminId)) {
      throw new Error('The saved Group admin is not a member. Unset it or choose an admin from those members.');
    }
    const memberIds = patch.memberIds ?? current.memberIds;
    // Removing the saved admin clears the role unless a successor was named.
    const removingAdmin = current.adminId !== null && !memberIds.includes(current.adminId);
    const next: Group = {
      ...current, memberIds, revision: current.revision + 1,
      adminId: patch.adminId !== undefined ? patch.adminId : removingAdmin ? null : current.adminId,
      title: patch.title ?? current.title, mode: patch.mode ?? current.mode, ceiling: patch.ceiling ?? current.ceiling,
    };
    this.validate(next, current, patch.adminId !== undefined);
    if (patch.title !== undefined) delete next.named;
    else if (next.named === false) next.title = this.autoTitle(next);
    book.group = next;
    if (book.seen) for (const id of Object.keys(book.seen)) {
      if (!next.memberIds.includes(id)) delete book.seen[id];
    }
    for (const slot of book.round?.slots ?? []) {
      if (!next.memberIds.includes(slot.id) && (slot.status === 'waiting' || slot.status === 'speaking')) {
        slot.status = 'stopped';
        delete book.stepSpeech?.[slot.callId];
      }
    }
    return next;
  }

  append(book: GroupBook, kind: string, at: string, fields: Record<string, unknown>): GroupEvent {
    const row = { ...fields, id: randomUUID(), seq: (book.events.at(-1)?.seq ?? 0) + 1, at, kind };
    book.events.push(row);
    return row;
  }

  post(id: string, operationId: string, text: string, at: string, scheduled?: GroupSchedule, protectJoin?: () => void,
    didSave?: () => void, reviewLanguage?: GroupReviewLanguage): GroupPost {
    const book = this.get(id);
    if (book.group.archivedAt) throw new Error('This Group is archived.');
    const previous = book.events.find(event => event.kind === 'post' && event.operationId === operationId);
    if (previous) {
      if (previous.text !== text || (previous.schedule as GroupSchedule | undefined)?.id !== scheduled?.id) throw new Error('That operation ID already names a different post.');
      return post.parse({ ...previous, eventId: previous.id });
    }
    const members = book.group.memberIds.flatMap(id => this.member(book.group, id) ?? []);
    const mentioned = groupMentions(text, members);
    const mentions = mentioned.map(span => ({
      start: span.start, end: span.end, botIds: 'bot' in span ? [span.bot.id] : members.map(bot => bot.id),
    }));
    const calleeIds = [...new Set(mentions.flatMap(span => span.botIds))];
    const admin = this.effectiveAdmin(book.group);
    // Everyone in saved order when the admin is absent; this isn't a promotion.
    const ordered = !calleeIds.length && (!admin || book.group.mode === 'everyone');
    const fallback = admin ? [admin.id, ...(ordered ? members.filter(bot => bot.id !== admin.id).map(bot => bot.id) : [])]
      : members.map(bot => bot.id);
    const round = !scheduled && !book.frozen && book.round?.status === 'running' && protectJoin ? book.round : undefined;
    protectJoin?.();
    const fields = { operationId, text, ...(scheduled && { schedule: { ...scheduled } }),
      ...(!scheduled && reviewLanguage !== undefined && { reviewLanguage }),
      ...(round ? { roundId: round.id } : protectJoin ? { awaitingRound: true } : {}),
      calleeIds: calleeIds.length ? calleeIds : fallback, mentions, ordered };
    const event = this.append(book, 'post', at, fields);
    const ready = post.parse({ ...event, eventId: event.id });
    if (round) {
      const peers = ready.calleeIds.flatMap(id => this.member(book.group, id) ?? []);
      for (const slot of callIn(round, peers, ready.text, undefined, { ordered })) slot.sourceSeq = ready.seq;
    } else book.posts.push(ready);
    book.idleRelays = 0;
    this.save(book);
    didSave?.();
    return structuredClone(ready);
  }

  startNext(id: string, protectReading?: () => void): GroupRound | undefined {
    const book = this.get(id);
    if (book.frozen || book.group.archivedAt || !book.posts.length || book.round?.status === 'running' || book.round?.status === 'finalizing') return undefined;
    const post = book.posts.shift()!;
    const peers = post.calleeIds.flatMap(id => this.member(book.group, id) ?? []);
    const round: GroupRound = {
      id: randomUUID(), roomId: id, sourceSeq: post.seq, status: 'running', batches: 0, slots: [],
      ...(post.schedule && { schedule: post.schedule }),
    };
    if (protectReading) {
      protectReading();
      this.append(book, 'post-admitted', book.events.at(-1)?.at ?? '', { roundId: round.id, postSeq: post.seq });
    }
    callIn(round, peers, post.text, undefined, { ordered: post.ordered });
    book.round = round;
    book.batches = [];
    delete book.stepSpeech;
    delete book.stepOrigins;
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
      delete book.stepSpeech;
      if (book.round && book.round.status !== 'done') {
        book.round.status = 'stopped';
        for (const slot of book.round.slots) if (slot.status === 'waiting' || slot.status === 'speaking') slot.status = 'stopped';
      }
      this.append(book, 'stopped', at, { roundId: book.round?.id });
      return book;
    });
  }
}

function groupHistoryMetadata(group: Group) {
  return [group.teamId, group.named === false ? null : group.title, group.memberIds, group.adminId,
    group.mode, group.notice ?? '', group.archivedAt];
}

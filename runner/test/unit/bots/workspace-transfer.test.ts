import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BOT_ABANDON_FORMAT, BOT_CREATION_FORMAT, BOT_GROUP_DELEGATION_FORMAT, BOT_GROUP_READING_FORMAT, BOT_GROUP_STEP_FORMAT, BOT_REVIEW_FORMAT, BOT_TEAM_LAYER_FORMAT } from '../../../src/bots/format.ts';
import { RequestStateStore } from '../../../src/bots/request-state.ts';
import { MemoryWriteIndex } from '../../../src/bots/memory-write-index.ts';
import { archive, sha256, unarchive } from '../../../src/move-pack.ts';
import { PersonalMemory } from '../../../src/bots/ported/personal-memory.js';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import { TaskJournal } from '../../../src/bots/task-journal.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { ReviewCheckpoints } from '../../../src/bots/review-checkpoints.ts';
import { packWorkspaceThread, workspaceThreadFiles } from '../../../src/bots/workspace-threads.ts';
import { BotWorkspaceTransfer } from '../../../src/bots/workspace-transfer.ts';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';

const moveId = 'move-1';
const source = 'source-mac';
const target = 'target-mac';

test('an owning-desktop-only Group task prevents a freeze before its local data can travel', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const owner = new BotRepository(root, source).workspaceIdentity();
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'tasks.json'), JSON.stringify([{
    id: randomUUID(), threadId: randomUUID(), revision: 3,
    state: { status: 'completed', outcome: { summary: 'Complete' } }, localGroupTask: true,
  }]));
  const from = new BotWorkspaceTransfer(home, source, () => assert.fail('not portable'));
  assert.throws(() => from.prepare({ moveId, identity: owner, target, idle: () => true }), /approved only on the owning desktop/);
  assert.equal(from.progress(), undefined);
});

test('an explicit Group without an admin rejects both an old receiver and a downgraded envelope', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const bot = repo.create({ name: 'Editor' });
  const groups = new GroupStore(root, repo, () => {}, atomicWriteFileSync, () => true);
  const group = groups.create({ title: 'Desk', teamId: repo.workspaceId(), memberIds: [bot.id], adminId: bot.id });
  groups.update(group.id, group.revision, { adminId: null });
  const identity = repo.workspaceIdentity();
  const guarded: (number | undefined)[] = [];
  const from = new BotWorkspaceTransfer(home, source, version => guarded.push(version));
  const pack = from.freeze({ moveId, identity, target, idle: () => true, threadFiles: [] });
  const [header, ...entries] = unarchive(pack.packed);
  const description = JSON.parse(header.data.toString('utf8')) as { format: number };
  assert.equal(description.format, 13);
  assert.deepEqual(guarded.filter(version => version !== undefined), [22]);

  const dest = tmpDir();
  const old = new BotWorkspaceTransfer(dest, target, format => {
    if (format === 22) throw new Error('Old supervisor');
  });
  assert.throws(() => old.stage({ moveId, ...pack }), /Old supervisor/);
  assert.equal(old.progress(), undefined);
  const downgraded = archive([{ ...header, data: Buffer.from(JSON.stringify({ ...description, format: 12 })) }, ...entries]);
  assert.throws(() => old.stage({ moveId, packed: downgraded, checksum: sha256(downgraded) }), /required Bot workspace format/);
  const incoming: (number | undefined)[] = [];
  const receiver = new BotWorkspaceTransfer(dest, target, format => incoming.push(format));
  assert.equal(receiver.stage({ moveId, ...pack }).format, 13);
  assert.deepEqual(incoming.filter(version => version !== undefined), [22]);
  receiver.accept({ state: 'claimed', workspaceId: identity.workspaceId, ownerRunnerId: target, epoch: identity.epoch + 1, moveId }, moveId);
  const restoredRoot = join(dest, 'bots');
  const restored = new GroupStore(restoredRoot, new BotRepository(restoredRoot, target), () => {});
  assert.equal(restored.get(group.id).group.adminId, null);
  assert.equal(restored.get(group.id).group.mode, 'admin');
});

test('a Group review moves with its exact ledger and requires envelope 15 before staging', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const bot = repo.create({ name: 'Keeper' });
  const groups = new GroupStore(root, repo, () => {});
  const group = groups.create({ title: 'Desk', teamId: repo.workspaceId(), memberIds: [bot.id], adminId: bot.id });
  const at = '2026-11-29T00:00:00.000Z';
  const post = groups.post(group.id, 'owner-post', 'Remember the release name.', at);
  groups.startNext(group.id);
  groups.change(group.id, book => { book.round!.status = 'done'; });
  const groupId = group.id;
  const identity = repo.workspaceIdentity();
  const review = new ReviewCheckpoints(join(root, 'reviews'));
  const evidence = {
    purpose: 'group-memory-review' as const, groupId, groupName: group.title, scope: { kind: 'group' as const, id: groupId },
    groupRevision: group.revision, keeperId: bot.id, configRevision: bot.revision, scopeRevision: 'empty', provider: 'claude' as const,
    model: 'fixture-model', accountId: 'fixture-account', language: 'ja' as const, since: post.seq - 1, first: post.seq,
    through: post.seq, settledThrough: post.seq, more: false, post: { id: post.eventId, seq: post.seq }, inputHash: 'a'.repeat(64),
  };
  review.recordGroup(groupId, 0, evidence, { rejected: 0, changes: [{ op: 'add', text: 'The release name is Desk.' }] },
    { batchId: 'fixture-review', applyThrough: post.seq }, { verify: () => ({ evidence, notes: [] }), protect: () => true });
  const fromGuards: (number | undefined)[] = [];
  const from = new BotWorkspaceTransfer(home, source, version => fromGuards.push(version));
  assert.throws(() => from.prepare({ moveId, target, identity, idle: () => true }), /finish the automatic Group review/i);
  assert.equal(from.progress(), undefined);
  review.applyGroupBatch(groupId, 'fixture-review', {
    authorize: () => 'current', revision: () => 'empty', hasReceipt: () => false,
    protect: () => true, apply: () => ({ outcome: 'changed', revision: 'saved' }),
  });
  const tempName = `.group-${groupId}.json.2147483647.1234abcd.tmp`;
  const pending = join(root, 'reviews', tempName);
  const live = join(root, 'reviews', `.group-${groupId}.json.${process.pid}.1234abcd.tmp`);
  writeFileSync(live, 'another Runner may still be saving');
  assert.throws(() => from.prepare({ moveId, target, identity, idle: () => true }), /writer that is still running/);
  assert.equal(from.progress(), undefined);
  unlinkSync(live);
  writeFileSync(pending, 'candidate text left by an interrupted save');
  const pack = from.freeze({ moveId, target, identity, idle: () => true, threadFiles: [] });
  assert.ok(!existsSync(pending), 'a dead writer cannot permanently block an otherwise ready move');
  assert.deepEqual(fromGuards.filter(version => version !== undefined), [25, 25]);
  const [header, ...entries] = unarchive(pack.packed);
  const manifest = JSON.parse(header.data.toString('utf8'));
  assert.equal(manifest.format, 15);
  const dest = tmpDir();
  const old = new BotWorkspaceTransfer(dest, target, version => { assert.equal(version, 25); throw new Error('old supervisor'); });
  assert.throws(() => old.stage({ moveId, ...pack }), /old supervisor/);
  assert.equal(old.progress(), undefined);
  const guarded: (number | undefined)[] = [];
  const receiver = new BotWorkspaceTransfer(dest, target, version => guarded.push(version));
  const tempEntry = { path: 'bots/reviews/' + tempName, data: Buffer.from('unexpected candidate text') };
  const withTemp = archive([{ ...header, data: Buffer.from(JSON.stringify({ ...manifest,
    files: [...manifest.files, { path: tempEntry.path, bytes: tempEntry.data.length, checksum: sha256(tempEntry.data) }],
  })) }, ...entries, tempEntry]);
  assert.throws(() => receiver.stage({ moveId, packed: withTemp, checksum: sha256(withTemp) }), /temporary Group review/);
  assert.equal(receiver.progress(), undefined);
  const downgrade = archive([{ ...header, data: Buffer.from(JSON.stringify({ ...manifest, format: 14 })) }, ...entries]);
  assert.throws(() => receiver.stage({ moveId, packed: downgrade, checksum: sha256(downgrade) }), /required Bot workspace format/);
  const changed = entries.map(entry => {
    if (entry.path !== `bots/reviews/group-${groupId}.json`) return entry;
    const checkpoint = JSON.parse(entry.data.toString('utf8'));
    checkpoint.batches[0].source.post.id = randomUUID();
    return { ...entry, data: Buffer.from(JSON.stringify(checkpoint)) };
  });
  const forged = archive([{ ...header, data: Buffer.from(JSON.stringify({ ...manifest,
    files: changed.map(({ path, data }) => ({ path, bytes: data.length, checksum: sha256(data) })),
  })) }, ...changed]);
  assert.throws(() => receiver.stage({ moveId, packed: forged, checksum: sha256(forged) }), /Group review.*ledger/);
  assert.equal(receiver.stage({ moveId, ...pack }).format, 15);
  receiver.accept({ state: 'claimed', moveId, workspaceId: identity.workspaceId, ownerRunnerId: target, epoch: identity.epoch + 1 }, moveId);
  assert.deepEqual(guarded.filter(version => version !== undefined), [25, 25]);
  assert.deepEqual(new ReviewCheckpoints(join(dest, 'bots', 'reviews')).groupCheckpoint(groupId), review.groupCheckpoint(groupId));
});

test('a historical Group keeper proof is protected in the bundle and cannot authorize the destination owner', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const a = repo.create({ name: 'Old keeper' });
  const b = repo.create({ name: 'New keeper' });
  const noLegacyWrite = () => true as const;
  const options = { protect: noLegacyWrite, prove: () => ({ oldWindowHash: 'a'.repeat(64), replacementWindowHash: 'b'.repeat(64) }) };
  const groups = new GroupStore(root, repo, () => {}, atomicWriteFileSync, noLegacyWrite, undefined, options);
  const group = groups.create({ title: 'Desk', adminId: a.id, memberIds: [a.id, b.id], teamId: repo.workspaceId() });
  groups.update(group.id, group.revision, { adminId: b.id, memberIds: [b.id] });
  const identity = repo.workspaceIdentity();
  const from = new BotWorkspaceTransfer(home, source, () => {});
  const pack = from.freeze({ moveId, target, identity, idle: () => true, threadFiles: [] });
  const [header, ...entries] = unarchive(pack.packed);
  const manifest = JSON.parse(header.data.toString('utf8'));
  assert.equal(manifest.format, 16);
  const dest = tmpDir();
  const refused = new BotWorkspaceTransfer(dest, target, format => { assert.equal(format, 27); throw new Error('old supervisor'); });
  assert.throws(() => refused.stage({ moveId, ...pack }), /old supervisor/);
  assert.equal(refused.progress(), undefined);
  const writes: (number | undefined)[] = [];
  const receiver = new BotWorkspaceTransfer(dest, target, format => writes.push(format));
  const downgraded = archive([{ ...header, data: Buffer.from(JSON.stringify({ ...manifest, format: 15 })) }, ...entries]);
  assert.throws(() => receiver.stage({ moveId, packed: downgraded, checksum: sha256(downgraded) }), /required Bot workspace format/);
  receiver.stage({ moveId, ...pack });
  const next = receiver.accept({ state: 'claimed', moveId, workspaceId: identity.workspaceId, ownerRunnerId: target, epoch: identity.epoch + 1 }, moveId);
  assert.deepEqual(writes.filter(format => format !== undefined), [27, 27]);
  const restoredRoot = join(dest, 'bots');
  const restored = new GroupStore(restoredRoot, new BotRepository(restoredRoot, target), () => {});
  const copy = restored.get(group.id);
  assert.equal(copy.reviewKeeperChange?.owner.ownerRunnerId, source);
  assert.equal(restored.currentReviewKeeperChange(copy, next), undefined);
});

test('a Group erasure scrubs linked review copies on disk and in an archived workspace', async () => {
  const { assertWorkspaceMemoryErased } = await import('../../../src/bots/memory-erasure.js');
  const { scrubRetiredWorkspaceNote } = await import('../../../src/bots/retired-memory-erasure.ts');
  const { readTree } = await import('../../../src/move-pack.ts');
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const bot = repo.create({ name: 'Keeper' });
  const groups = new GroupStore(root, repo, () => {});
  const group = groups.create({ title: 'Desk', teamId: repo.workspaceId(), memberIds: [bot.id], adminId: bot.id });
  const other = groups.create({ title: 'Other', teamId: repo.workspaceId(), memberIds: [bot.id], adminId: bot.id });
  const at = '2026-11-29T00:00:00.000Z';
  const memory = new PersonalMemory(join(root, 'memory', 'group-' + group.id), { scope: 'group' });
  const saved = memory.add('Synthetic erased Group review text.', {}, at);
  memory.change({ op: 'pin', entryId: saved.id, pinned: false }, 'unpin-review-fixture', memory.revision(), at);
  const [note] = memory.list(at.slice(0, 10));
  assert.ok(note);
  const store = new ReviewCheckpoints(join(root, 'reviews'));
  for (const row of [group, other]) {
    const post = groups.post(row.id, 'owner-post', 'Decide whether to keep the release name.', at);
    const evidence = {
      purpose: 'group-memory-review' as const, groupId: row.id, groupName: row.title, scope: { kind: 'group' as const, id: row.id },
      groupRevision: row.revision, keeperId: bot.id, configRevision: bot.revision, scopeRevision: memory.revision(), provider: 'claude' as const,
      model: 'fixture-model', accountId: 'fixture-account', language: 'ja' as const, since: post.seq - 1, first: post.seq,
      through: post.seq, settledThrough: post.seq, more: false, post: { id: post.eventId, seq: post.seq }, inputHash: 'a'.repeat(64),
    };
    store.recordGroup(row.id, 0, evidence, { rejected: 0, changes: [{ op: 'remove', id: note.id, before: note.text }] },
      { batchId: 'fixture-review' }, { verify: () => ({ evidence, notes: [note] }), protect: () => true });
  }
  const original = readTree(root, 'bots');
  mkdirSync(join(home, 'bot-backups'));
  const backup = join(home, 'bot-backups', randomUUID() + '.pack');
  writeFileSync(backup, archive(original));
  memory.erase(note.id, 'owner-erased', memory.revision(), at, () => {});
  const requirement = { scope: { kind: 'group' as const, id: group.id }, entryId: note.id };
  assert.throws(() => assertWorkspaceMemoryErased(readTree(root, 'bots'), [requirement]), /copy of an erased memory review/);
  const guards: string[] = [];
  scrubRetiredWorkspaceNote(home, repo.workspaceIdentity(), requirement, () => {}, () => guards.push('25'));
  assert.deepEqual(guards, ['25']);
  const exact = readTree(root, 'bots');
  const archived = unarchive(readFileSync(backup));
  const review = `bots/reviews/group-${group.id}.json`;
  const canary = `bots/reviews/group-${other.id}.json`;
  for (const files of [exact, archived]) {
    assert.doesNotThrow(() => assertWorkspaceMemoryErased(files, [requirement]));
    assert.doesNotMatch(files.find(file => file.path === review)!.data.toString(), /Synthetic erased Group review text/);
    const unchanged = files.find(file => file.path === canary)!;
    const previous = original.find(file => file.path === canary)!;
    assert.deepEqual(unchanged.data, previous.data);
    assert.equal((unchanged.mode ?? 0) & 0o777, (previous.mode ?? 0) & 0o777);
  }
});

test('a bodyless memory write receipt protects the workspace even after rehoming', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repository = new BotRepository(root, source);
  const bot = repository.create({ name: 'Editor' });
  const identity = repository.workspaceIdentity();
  const request = { ...identity, threadId: randomUUID(), turnId: 'fixture-turn', actor: bot.id, operationId: 'memory-fixture',
    scope: { kind: 'bot' as const, id: bot.id }, mutation: { op: 'add' as const, text: 'Synthetic private note' } };
  const index = new MemoryWriteIndex(root, identity.workspaceId);
  index.bind(request, { snapshot: 'a'.repeat(64) }, () => {});
  const pack = new BotWorkspaceTransfer(home, source, () => {}).freeze({ moveId, identity, target, idle: () => true, threadFiles: [] });
  const [first, ...entries] = unarchive(pack.packed);
  const description = JSON.parse(first.data.toString('utf8')) as { format: number };
  assert.equal(description.format, 12);
  const old = archive([{ ...first, data: Buffer.from(JSON.stringify({ ...description, format: 11 })) }, ...entries]);
  const dest = tmpDir();
  const protectedFormats: (number | undefined)[] = [];
  const receiver = new BotWorkspaceTransfer(dest, target, stageFormat => protectedFormats.push(stageFormat));
  assert.throws(() => receiver.stage({ moveId, checksum: sha256(old), packed: old }), /required Bot workspace format/);
  assert.equal(receiver.stage({ moveId, ...pack }).format, 12);
  assert.deepEqual(protectedFormats.filter(value => value !== undefined), [21]);
  const epoch = identity.epoch + 1;
  receiver.accept({ state: 'claimed', workspaceId: identity.workspaceId, moveId, ownerRunnerId: target, epoch }, moveId);
  const reopened = new MemoryWriteIndex(join(dest, 'bots'), identity.workspaceId);
  assert.throws(() => reopened.find({ ...request, epoch }), /different memory write/);
  assert.doesNotMatch(readFileSync(join(dest, 'bots', 'memory-writes.json'), 'utf8'), /Synthetic private note/);
});

test('a saved execution settings receipt needs workspace bundle 11 and a format 20 receiver', () => {
  const home = tmpDir();
  const repository = new BotRepository(join(home, 'bots'), source);
  const bot = repository.create({ name: 'Editor' });
  const identity = repository.workspaceIdentity();
  const operationId = randomUUID();
  repository.setModelBindingWithReceipt({ owner: identity, botId: bot.id, expectedRevision: bot.revision, operationId,
    generation: 'a'.repeat(64), modelRef: 'opaque-model' },
  () => ({ accountId: 'fixture', provider: 'claude', model: 'sonnet', useModelDefaultEffort: true }), () => {});
  const sourceFormats: (number | undefined)[] = [];
  const pack = new BotWorkspaceTransfer(home, source, n => sourceFormats.push(n))
    .freeze({ moveId, identity, target, idle: () => true, threadFiles: [] });
  assert.deepEqual(sourceFormats.filter(n => n !== undefined), [20]);
  const [first, ...entries] = unarchive(pack.packed);
  const description = JSON.parse(first.data.toString('utf8')) as { format: number };
  assert.equal(description.format, 11);
  const old = archive([{ ...first, data: Buffer.from(JSON.stringify({ ...description, format: 10 })) }, ...entries]);
  const dest = tmpDir();
  const formats: (number | undefined)[] = [];
  const receiver = new BotWorkspaceTransfer(dest, target, n => formats.push(n));
  assert.throws(() => receiver.stage({ moveId, checksum: sha256(old), packed: old }), /required Bot workspace format/);
  const unsupported = new BotWorkspaceTransfer(dest, target, () => { throw new Error('format unavailable'); });
  assert.throws(() => unsupported.stage({ moveId, ...pack }), /format unavailable/);
  assert.equal(unsupported.progress(), undefined);
  assert.equal(receiver.stage({ moveId, ...pack }).format, 11);
  assert.deepEqual(formats.filter(n => n !== undefined), [20]);
  receiver.accept({ state: 'claimed', workspaceId: identity.workspaceId, moveId, ownerRunnerId: target, epoch: identity.epoch + 1 }, moveId);
  const reopened = new BotRepository(join(dest, 'bots'), target);
  assert.equal(reopened.get(bot.id).modelBinding?.useModelDefaultEffort, true);
  const state = JSON.parse(readFileSync(join(dest, 'bots', 'state.json'), 'utf8')) as { executionSettingsReceipts: { operationId: string }[] };
  assert.equal(state.executionSettingsReceipts[0].operationId, operationId);
});

test('the source stays frozen across restart, stages the same archive, and cannot reopen after a claim', () => {
  const home = tmpDir();
  const repository = new BotRepository(join(home, 'bots'), source);
  const bot = repository.create({ name: 'Japanese copy desk', instructions: '原稿の見出しを確認してください' });
  const identity = repository.workspaceIdentity();
  assert.throws(() => new BotWorkspaceTransfer(home, source, () => {}).freeze({
    moveId, identity, target, idle: () => false, threadFiles: [],
  }), /active work/);
  assert.equal(new BotWorkspaceTransfer(home, source, () => {}).blocked(), false);
  const original = new BotWorkspaceTransfer(home, source, () => {});
  const threadFiles = [{ path: 'threads/id-fixture/history.jsonl', data: Buffer.from('{"text":"修正済み"}\n') }];
  const pack = original.freeze({ moveId, identity, target, idle: () => true, threadFiles });
  const reopened = new BotWorkspaceTransfer(home, source, () => {});
  assert.equal(reopened.blocked(), true);
  assert.deepEqual(reopened.freeze({ moveId, identity, target, idle: () => false, threadFiles: [] }), pack);
  const otherHome = tmpDir();
  const receiver = new BotWorkspaceTransfer(otherHome, target, () => {});
  assert.throws(() => receiver.stage({ moveId, checksum: '0'.repeat(64), packed: pack.packed }), /checksum/);
  const staged = receiver.stage({ moveId, ...pack });
  assert.equal(staged.identity.workspaceId, identity.workspaceId);
  assert.equal(receiver.blocked(), true);
  assert.equal(existsSync(join(otherHome, 'bots', 'state.json')), false, 'the staged transfer is not the normal workspace');
  assert.throws(() => receiver.accept({ state: 'claimed', workspaceId: identity.workspaceId, moveId, ownerRunnerId: target, epoch: identity.epoch }, moveId), /saved claim/);
  const proof = { state: 'claimed' as const, workspaceId: identity.workspaceId, moveId, ownerRunnerId: target, epoch: identity.epoch + 1 };
  assert.throws(() => receiver.accept({ ...proof, workspaceId: 'other-workspace' }, moveId), /saved claim/);
  const after = receiver.accept(proof, moveId);
  assert.equal(after.workspaceId, identity.workspaceId);
  assert.deepEqual(new BotRepository(join(otherHome, 'bots'), target).get(bot.id), bot);
  assert.equal(readFileSync(join(otherHome, 'threads', 'id-fixture', 'history.jsonl'), 'utf8'), '{"text":"修正済み"}\n');
  assert.deepEqual(new BotWorkspaceTransfer(otherHome, target, () => {}).accept(proof, moveId), after);
  assert.equal(receiver.blocked(), false);
  reopened.closeSource(proof, moveId);
  assert.equal(new BotWorkspaceTransfer(home, source, () => {}).blocked(), true);
  assert.throws(() => reopened.closeSource({ state: 'cancelled', workspaceId: identity.workspaceId, moveId, ownerRunnerId: source, epoch: identity.epoch }, moveId), /already moved/);
});

test('detaching Projects leaves their notes at the source and carries Team notes', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  repo.create({ name: 'Editor' });
  const identity = repo.workspaceIdentity();
  const project = 'memory/project-' + randomUUID();
  const team = 'memory/team-' + identity.workspaceId;
  for (const folder of [project, team]) {
    mkdirSync(join(root, folder), { recursive: true });
    writeFileSync(join(root, folder, 'memory.md'), folder);
  }
  const sourceStore = new BotWorkspaceTransfer(home, source, () => {});
  const pack = sourceStore.freeze({ moveId, identity, target, idle: () => true, threadFiles: [] });
  const dest = tmpDir();
  const receiver = new BotWorkspaceTransfer(dest, target, () => {});
  const staged = receiver.stage({ moveId, ...pack });
  assert.ok(!staged.files.some(entry => entry.path.startsWith('bots/' + project + '/')));
  receiver.accept({ moveId, workspaceId: identity.workspaceId, ownerRunnerId: target, epoch: identity.epoch + 1, state: 'claimed' }, moveId);
  assert.equal(readFileSync(join(dest, 'bots', team, 'memory.md'), 'utf8'), team);
  assert.equal(readFileSync(join(root, project, 'memory.md'), 'utf8'), project);
});

test('an explicit Project assignment carries notes under the chosen ID and requires every source choice', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  repo.create({ name: 'Editor' });
  const identity = repo.workspaceIdentity();
  for (const id of ['p_source', 'p_keep', 'p_skip']) {
    const folder = join(root, 'memory', 'project-' + id);
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'memory.md'), id);
  }
  const transfer = new BotWorkspaceTransfer(home, source, () => {});
  const move = { moveId, identity, target, idle: () => true, threadFiles: [] };
  assert.throws(() => transfer.freeze({ ...move, projects: { assign: { p_source: 'p_target' } } }), /Choose what happens/);
  const projects = { assign: { p_source: 'p_target', p_keep: 'p_keep', p_skip: null } };
  const packed = transfer.freeze({ ...move, projects });
  const dest = tmpDir();
  const receiver = new BotWorkspaceTransfer(dest, target, () => {});
  assert.deepEqual(receiver.stage({ moveId, ...packed }).projects, projects);
  receiver.accept({ moveId, workspaceId: identity.workspaceId, ownerRunnerId: target, epoch: identity.epoch + 1, state: 'claimed' }, moveId);
  const notes = join(dest, 'bots', 'memory');
  assert.equal(readFileSync(join(notes, 'project-p_target', 'memory.md'), 'utf8'), 'p_source');
  assert.equal(readFileSync(join(notes, 'project-p_keep', 'memory.md'), 'utf8'), 'p_keep');
  assert.equal(existsSync(join(notes, 'project-p_skip')), false);
  assert.equal(existsSync(join(notes, 'project-p_source')), false);
});

test('only a verified cancellation can reopen the frozen source and it leaves all local files untouched', () => {
  const home = tmpDir();
  const repo = new BotRepository(join(home, 'bots'), source);
  repo.create({ name: 'Editor' });
  const identity = repo.workspaceIdentity();
  const original = readFileSync(join(home, 'bots', 'state.json'), 'utf8');
  const transfer = new BotWorkspaceTransfer(home, source, () => {});
  transfer.freeze({ moveId, identity, target, idle: () => true, threadFiles: [] });
  assert.throws(() => transfer.closeSource({ state: 'cancelled', workspaceId: identity.workspaceId, moveId, ownerRunnerId: target, epoch: identity.epoch }, moveId), /saved claim/);
  assert.equal(transfer.blocked(), true);
  transfer.closeSource({ state: 'cancelled', workspaceId: identity.workspaceId, moveId, ownerRunnerId: source, epoch: identity.epoch }, moveId);
  assert.equal(transfer.blocked(), false);
  assert.equal(readFileSync(join(home, 'bots', 'state.json'), 'utf8'), original);
});

test('a claim does not overwrite a different local workspace or an existing Thread', () => {
  const home = tmpDir();
  const repo = new BotRepository(join(home, 'bots'), source);
  repo.create({ name: 'Editor' });
  const identity = repo.workspaceIdentity();
  const files = [{ path: 'threads/id-fixture/history.jsonl', data: Buffer.from('new') }];
  const packed = new BotWorkspaceTransfer(home, source, () => {}).freeze({ moveId, identity, target, idle: () => true, threadFiles: files });
  const otherHome = tmpDir();
  const other = new BotWorkspaceTransfer(otherHome, target, () => {});
  other.stage({ moveId, ...packed });
  writeFileSync(join(otherHome, 'conflict'), 'untouched');
  new BotRepository(join(otherHome, 'bots'), target).create({ name: 'Another workspace' });
  assert.throws(() => other.accept({ state: 'claimed', workspaceId: identity.workspaceId, moveId, ownerRunnerId: target, epoch: identity.epoch + 1 }, moveId), /another workspace/);
  assert.equal(readFileSync(join(otherHome, 'conflict'), 'utf8'), 'untouched');
  assert.equal(other.blocked(), true);
});

test('freezing starts before asynchronously gathering CLI files and can be abandoned before any offer', async () => {
  const home = tmpDir();
  const repo = new BotRepository(join(home, 'bots'), source);
  repo.create({ name: 'Editor' });
  const identity = repo.workspaceIdentity();
  const row = { moveId, target, identity, idle: () => true };
  const store = new BotWorkspaceTransfer(home, source, () => {});
  store.prepare(row);
  const reopened = new BotWorkspaceTransfer(home, source, () => {});
  assert.equal(reopened.blocked(), true);
  assert.equal(reopened.progress()?.state, 'preparing');
  reopened.prepare({ ...row, idle: () => false });
  assert.throws(() => reopened.prepare({ ...row, moveId: 'other' }), /already/);
  reopened.abandonPreparation(moveId);
  assert.equal(reopened.blocked(), false);
  assert.equal(new BotRepository(join(home, 'bots'), source).workspaceIdentity().epoch, identity.epoch);
});

test('a workspace with a saved Bot conversation cannot lose it by freezing an incomplete pack', () => {
  const { home, runner } = makeHarness(tmpDir());
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const bot = repo.create({ name: 'Editor' });
  const chat = new BotConversations(runner, repo, root).create(bot.id, 'original');
  const transfer = new BotWorkspaceTransfer(home, source, () => {});
  assert.throws(() => transfer.freeze({
    moveId, identity: repo.workspaceIdentity(), target, idle: () => true, threadFiles: [],
  }), /missing a Bot conversation/);
  assert.equal(transfer.progress()?.state, 'preparing');
  transfer.abandonPreparation(moveId);
  assert.equal(transfer.blocked(), false);
  assert.deepEqual(repo.conversations(bot.id), [chat]);
  assert.equal(runner.store.load(chat.threadId)?.botLink?.conversationId, chat.id);
});

test('a transfer preserves the saved conversation of a Group member', async () => {
  const { home, runner } = makeHarness(tmpDir());
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const bot = repo.create({ name: 'Editor' });
  const groupStore = new GroupStore(root, repo, () => {});
  const group = groupStore.create({ title: 'Desk', teamId: repo.workspaceId(), memberIds: [bot.id], adminId: bot.id });
  const link = { id: randomUUID(), threadId: randomUUID(), sessionId: randomUUID() };
  groupStore.change(group.id, book => { book.threads[bot.id] = link; });
  runner.makeThread({ text: '', title: 'Editorial history', worktree: false }, {
    id: link.threadId, sessionId: link.sessionId,
    botLink: { botId: bot.id, groupId: group.id, conversationId: link.id },
  });
  const identity = repo.workspaceIdentity();
  const transfer = new BotWorkspaceTransfer(home, source, () => {});
  const move = { moveId, identity, target, idle: () => true };
  assert.throws(() => transfer.freeze({ ...move, threadFiles: [] }), /missing a Group conversation/);

  const thread = await packWorkspaceThread(runner, transfer, identity, link.threadId, {
    moveId, target, projects: 'detach',
  }, candidate => candidate.groupId === group.id);
  assert.throws(() => transfer.freeze({
    ...move, threadFiles: workspaceThreadFiles({ ...thread, link: { ...thread.link, groupId: randomUUID() } }),
  }), /Group conversation.*saved identity/);
  const extraId = randomUUID();
  const unlisted = {
    ...thread, row: { ...thread.row, threadId: extraId },
    link: { ...thread.link, conversationId: randomUUID() },
  };
  assert.throws(() => transfer.freeze({
    ...move, threadFiles: [thread, unlisted].flatMap(workspaceThreadFiles),
  }), /undeclared Bot Thread/);
  const pack = transfer.freeze({ ...move, threadFiles: workspaceThreadFiles(thread) });
  const received = new BotWorkspaceTransfer(tmpDir(), target, () => {});
  assert.equal(received.stage({ moveId, ...pack }).files.some(file => file.path === `moves/${link.threadId}/files.pack`), true);
});

test('a Group with additional delegation receipts needs its compatibility guard before transfer staging', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const bot = repo.create({ name: 'Editor' });
  const groups = new GroupStore(root, repo, () => {});
  const group = groups.create({ title: 'Desk', teamId: repo.workspaceId(), memberIds: [bot.id], adminId: bot.id });
  groups.change(group.id, book => { book.extraDelegation = true; });
  const identity = repo.workspaceIdentity();
  const from = new BotWorkspaceTransfer(home, source, () => {});
  const pack = from.freeze({ moveId, identity, target, idle: () => true, threadFiles: [] });
  const destination = tmpDir();
  const old = new BotWorkspaceTransfer(destination, target, version => {
    if (version === BOT_GROUP_DELEGATION_FORMAT) throw new Error('This supervisor cannot preserve additional delegations');
  });
  assert.throws(() => old.stage({ moveId, ...pack }), /cannot preserve additional delegations/);
  assert.equal(old.progress(), undefined);
  const [manifest, ...files] = unarchive(pack.packed);
  const downgraded = archive([{ ...manifest, data: Buffer.from(JSON.stringify({ ...JSON.parse(manifest.data.toString()), format: 5 })) }, ...files]);
  assert.throws(() => old.stage({ moveId, packed: downgraded, checksum: sha256(downgraded) }), /required Bot workspace format/);
  const newer = new BotWorkspaceTransfer(destination, target, () => {});
  assert.equal(newer.stage({ moveId, ...pack }).format, 6);
  newer.accept({ state: 'claimed', workspaceId: identity.workspaceId, moveId, ownerRunnerId: target, epoch: identity.epoch + 1 }, moveId);
  const targetRoot = join(destination, 'bots');
  const restored = new GroupStore(targetRoot, new BotRepository(targetRoot, target), () => {});
  assert.equal(restored.get(group.id).extraDelegation, true);
});

for (const [format, guardedFormat] of [[7, BOT_TEAM_LAYER_FORMAT], [8, BOT_GROUP_STEP_FORMAT], [9, BOT_GROUP_READING_FORMAT]] as const) {
  test(`workspace envelope ${format} rejects unfinished Team moves and refuses a legacy receiver`, () => {
    const home = tmpDir();
    const root = join(home, 'bots');
    const repo = new BotRepository(root, source);
    const bot = repo.create({ name: 'Editor' });
    const identity = repo.workspaceIdentity();
    const scope = join(root, 'memory', 'team-' + identity.workspaceId);
    mkdirSync(scope, { recursive: true });
    const pending = join(scope, 'pending.json');
    writeFileSync(pending, JSON.stringify({ op: 'move' }));
    const from = new BotWorkspaceTransfer(home, source, () => {});
    const move = { moveId, identity, target, idle: () => true, threadFiles: [] };
    assert.throws(() => from.freeze(move), /Finish recovering the Team memory layer/);
    // Use a settled scope for the actual transfer.
    unlinkSync(pending);
    writeFileSync(join(scope, 'journal.jsonl'), JSON.stringify({ op: 'move', scope: 'team', id: randomUUID(),
      file: 'shared.md', to: 'MEMORY.md', after: '- A Team note [id: abcd]', time: '2026-11-28T00:00:00Z' }) + '\n');
    if (format >= 8) {
      const groups = new GroupStore(root, repo, () => {});
      const group = groups.create({ title: 'Desk', teamId: repo.workspaceId(), memberIds: [bot.id], adminId: bot.id });
      groups.change(group.id, book => {
        book.stepSpeechUsed = true;
        if (format === 9) book.seen = {};
      });
    }
    const pack = from.freeze(move);
    const destination = tmpDir();
    const old = new BotWorkspaceTransfer(destination, target, version => {
      if (version === guardedFormat) throw new Error('Old format guard');
    });
    assert.throws(() => old.stage({ moveId, ...pack }), /Old format guard/);
    assert.equal(old.progress(), undefined);
    const [first, ...files] = unarchive(pack.packed);
    const modified = archive([{ ...first, data: Buffer.from(JSON.stringify({ ...JSON.parse(first.data.toString()), format: format - 1 })) }, ...files]);
    assert.throws(() => old.stage({ moveId, packed: modified, checksum: sha256(modified) }), /required Bot workspace format/);
    const updated = new BotWorkspaceTransfer(destination, target, () => {});
    assert.equal(updated.stage({ moveId, ...pack }).format, format);
  });
}

test('workspace moves preserve materialized task Threads and leave stopped reservations as history only', async () => {
  const { home, runner } = makeHarness(tmpDir());
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const bot = repo.create({ name: 'Editor' });
  const tasks = new TaskJournal(root, atomicWriteFileSync, () => {});
  const now = runner.isoNow();
  const init = {
    botId: bot.id, sourceThreadId: randomUUID(), sourceConversationId: randomUUID(),
    title: 'Check a heading', brief: 'Use a short heading.',
  };
  const stopped = tasks.reserve({ ...init, operationId: 'never-started' }, now);
  tasks.finish(stopped.id, stopped.revision, now, 'stopped', 'Stopped before opening.', undefined, false);
  const active = tasks.reserve({ ...init, operationId: 'review' }, now);
  const identity = repo.workspaceIdentity();
  const transfer = new BotWorkspaceTransfer(home, source, () => {});
  const move = { moveId, identity, target, idle: () => true };
  const pendingMoveId = 'pending-' + moveId;
  assert.throws(() => transfer.freeze({ ...move, moveId: pendingMoveId, threadFiles: [] }), /Finish or stop/);
  transfer.abandonPreparation(pendingMoveId);
  const link = { botId: bot.id, conversationId: active.id, taskId: active.id };
  runner.makeThread({ text: '', title: 'Editorial task', worktree: false }, {
    id: active.threadId, sessionId: active.nativeSessionId, botLink: link,
  });
  const queued = tasks.progress(active.id, active.revision, now, { status: 'queued', turnId: 'work-input' });
  tasks.finish(queued.id, queued.revision, now, 'completed', '確認済み', undefined, false);

  const opened = tasks.reserve({ ...init, operationId: 'opened-before-stop' }, now);
  runner.makeThread({ text: '', title: 'Opened task', worktree: false }, {
    id: opened.threadId, sessionId: opened.nativeSessionId,
    botLink: { botId: bot.id, conversationId: opened.id, taskId: opened.id },
  });
  tasks.finish(opened.id, opened.revision, now, 'stopped', 'Stopped before the first input.', undefined, false);

  assert.throws(() => transfer.freeze({ ...move, threadFiles: [] }), /missing a Bot task/);
  const collect = (task: typeof active) => packWorkspaceThread(runner, transfer, identity, task.threadId,
    { moveId, target, projects: 'detach' }, candidate => candidate.taskId === task.id);
  const thread = await collect(active);
  assert.throws(() => transfer.freeze({
    ...move, threadFiles: workspaceThreadFiles({ ...thread, link: { ...thread.link, taskId: stopped.id } }),
  }), /Bot task.*saved identity/);
  assert.throws(() => transfer.freeze({ ...move, threadFiles: workspaceThreadFiles(thread) }), /missing a Bot task/);
  const pack = transfer.freeze({ ...move, threadFiles: [thread, await collect(opened)].flatMap(workspaceThreadFiles) });
  const dest = tmpDir();
  const received = new BotWorkspaceTransfer(dest, target, () => {});
  assert.equal(received.stage({ moveId, ...pack }).files.some(file => file.path === `moves/${active.threadId}/files.pack`), true);
  const proof = { moveId, workspaceId: identity.workspaceId, ownerRunnerId: target, epoch: identity.epoch + 1, state: 'claimed' as const };
  received.accept(proof, moveId);
  const recovered = new TaskJournal(join(dest, 'bots'), atomicWriteFileSync, () => {});
  const persisted = new TaskJournal(root, atomicWriteFileSync, () => {});
  assert.deepEqual(recovered.get(active.id), persisted.get(active.id));
  assert.deepEqual(recovered.get(opened.id), persisted.get(opened.id));
  assert.deepEqual(recovered.get(stopped.id), persisted.get(stopped.id));
});

test('an abandoned request upgrades the transfer before claiming and cannot be disguised as an old envelope', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const [chief, editor, reader] = ['Chief', 'Editor', 'Reader'].map(name => repo.create({ name }));
  const identity = repo.workspaceIdentity();
  const requests = new RequestStateStore(root, () => {});
  const parent = requests.admit({
    id: 'root', when: 'queue', acceptedAt: new Date(0).toISOString(),
    sourceBotId: chief.id, sourceThreadId: 'chief-thread', sourceConversationId: 'chief-conversation',
    targetBotId: editor.id, targetThreadId: 'editor-thread', targetConversationId: 'editor-conversation',
  });
  const child = requests.admit({
    id: 'child', parentRequestId: parent.id, when: 'queue', acceptedAt: parent.acceptedAt,
    sourceBotId: editor.id, sourceThreadId: parent.targetThreadId, sourceConversationId: parent.targetConversationId,
    targetBotId: reader.id, targetThreadId: 'reader-thread', targetConversationId: 'reader-conversation',
  });
  requests.advance(child.id, child.revision, { status: 'abandoned', notice: 'pending', text: 'No reply came back.' });
  assert.throws(() => requests.admit({
    id: 'grandchild', parentRequestId: child.id, when: 'queue', acceptedAt: parent.acceptedAt,
    sourceBotId: reader.id, sourceThreadId: child.targetThreadId, sourceConversationId: child.targetConversationId,
    targetBotId: 'tester', targetThreadId: 'tester-thread', targetConversationId: 'tester-conversation',
  }), /cannot delegate/);
  const pack = new BotWorkspaceTransfer(home, source, () => {}).freeze({
    moveId, identity, target, idle: () => true, threadFiles: [],
  });
  const dest = tmpDir();
  const oldSupervisor = new BotWorkspaceTransfer(dest, target, format => {
    if (format === BOT_ABANDON_FORMAT) throw new Error('This supervisor cannot stage abandoned requests.');
  });
  assert.throws(() => oldSupervisor.stage({ moveId, ...pack }), /cannot stage/);
  assert.equal(oldSupervisor.progress(), undefined);
  assert.equal(existsSync(join(dest, 'bots', 'requests.json')), false);
  const [first, ...files] = unarchive(pack.packed);
  const packed = archive([{ ...first, data: Buffer.from(JSON.stringify({ ...JSON.parse(first.data.toString()), format: 1 })) }, ...files]);
  const protections: (number | undefined)[] = [];
  const receiver = new BotWorkspaceTransfer(dest, target, format => { protections.push(format); });
  assert.throws(() => receiver.stage({ moveId, packed, checksum: sha256(packed) }), /does not declare/);
  assert.equal(receiver.stage({ moveId, ...pack }).format, 2);
  assert.equal(protections[0], BOT_ABANDON_FORMAT);
  receiver.accept({ moveId, workspaceId: identity.workspaceId, ownerRunnerId: target, epoch: identity.epoch + 1, state: 'claimed' }, moveId);
  assert.deepEqual(new RequestStateStore(join(dest, 'bots'), () => {}).get(child.id), requests.get(child.id));
});

test('an erased note travels with its retry marker and requires the newer supervisor before staging', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const bot = repo.create({ name: 'Editor' });
  const identity = repo.workspaceIdentity();
  const scope = 'bot-' + bot.id;
  const memory = new PersonalMemory(join(root, 'memory', scope));
  const time = '2026-11-27T00:00:00Z';
  const saved = memory.change({ op: 'add', text: '転送先に残してはいけない合成覚書' }, 'first-operation', 'empty', time);
  assert.ok(saved.note);
  memory.erase(saved.note.id, 'owner-erasure', saved.revision, time, () => {});
  const pack = new BotWorkspaceTransfer(home, source, () => {}).freeze({
    moveId, identity, target, idle: () => true, threadFiles: [],
  });
  const dest = tmpDir();
  const old = new BotWorkspaceTransfer(dest, target, format => {
    if (format === 11) throw new Error('This supervisor cannot stage erasure markers.');
  });
  assert.throws(() => old.stage({ moveId, ...pack }), /cannot stage erasure/);
  assert.equal(old.progress(), undefined);
  assert.equal(existsSync(join(dest, 'bots-transfer-' + moveId + '.pack')), false);
  const [first, ...files] = unarchive(pack.packed);
  assert.ok(files.every(file => !file.data.includes('転送先に残してはいけない合成覚書')));
  const disguised = archive([{ ...first, data: Buffer.from(JSON.stringify({ ...JSON.parse(first.data.toString()), format: 2 })) }, ...files]);
  const receiver = new BotWorkspaceTransfer(dest, target, () => {});
  assert.throws(() => receiver.stage({ moveId, packed: disguised, checksum: sha256(disguised) }), /does not declare/);
  assert.equal(receiver.stage({ moveId, ...pack }).format, 3);
  receiver.accept({ moveId, workspaceId: identity.workspaceId, ownerRunnerId: target, epoch: identity.epoch + 1, state: 'claimed' }, moveId);
  const moved = new PersonalMemory(join(dest, 'bots', 'memory', scope));
  assert.deepEqual(moved.change({ op: 'add', text: '転送先に残してはいけない合成覚書' }, 'first-operation', 'empty', time), { revision: saved.revision });
  assert.deepEqual(moved.list('2026-11-27'), []);
});

test('a workspace cannot pack an unfinished memory journal rewrite', () => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const bot = repo.create({ name: 'Editor' });
  const identity = repo.workspaceIdentity();
  const scope = join(root, 'memory', 'bot-' + bot.id);
  mkdirSync(scope, { recursive: true });
  writeFileSync(join(scope, 'journal-erasure.jsonl'), '');
  const transfer = new BotWorkspaceTransfer(home, source, () => {});
  assert.throws(() => transfer.freeze({ moveId, identity, target, idle: () => true, threadFiles: [] }), /memory erasure/);
  assert.equal(existsSync(join(home, 'bots-transfer-' + moveId + '.pack')), false);
});

test('validation rejects old backup files and mixed snapshots while preserving other scopes and old operation receipts', async () => {
  const { assertWorkspaceMemoryErased } = await import('../../../src/bots/memory-erasure.js');
  const { readTree } = await import('../../../src/move-pack.ts');
  const home = tmpDir();
  const root = join(home, 'bots');
  const repository = new BotRepository(root, source);
  const bot = repository.create({ name: 'Editor' });
  const scope = { kind: 'bot', id: bot.id };
  const memory = new PersonalMemory(join(root, 'memory', bot.id));
  const teammate = new PersonalMemory(join(root, 'memory', 'team-' + repository.workspaceIdentity().workspaceId), { scope: 'team' });
  const time = '2026-11-27T00:00:00Z';
  const input = { op: 'add' as const, text: '古いバックアップから復活させない覚書' };
  const sent = memory.change(input, 'original-write', 'empty', time);
  assert.ok(sent.note);
  teammate.add(sent.note.text, {}, time);
  const erased = [{ scope: { ...scope, kind: 'bot' as const }, entryId: sent.note.id }];
  const reserved = repository.reserveConversation(bot.id, 'review-conversation');
  const link = repository.confirmConversation('review-conversation', reserved.threadId);
  const reviews = new ReviewCheckpoints(join(root, 'reviews'));
  reviews.record({ purpose: 'bot-memory-review', botId: bot.id, conversationId: link.id, threadId: link.threadId,
    configRevision: 1, scopeRevision: sent.revision, first: 1, through: 2, provider: 'claude', model: 'test', accountId: 'fixture' },
    0, { rejected: 0, changes: [{ op: 'remove', id: sent.note.id, before: sent.note.text }] });
  const old = readTree(root, 'bots');
  memory.erase(sent.note.id, 'owner-erased', sent.revision, time, () => {});
  reviews.eraseMemoryCopies(bot.id, repository.conversations(bot.id), memory.history());
  const current = readTree(root, 'bots');
  assert.throws(() => assertWorkspaceMemoryErased(old, erased), /required memory erasure/);
  assert.doesNotThrow(() => assertWorkspaceMemoryErased(current, erased));
  const name = 'bots/memory/' + bot.id + '/MEMORY.md';
  const mixed = current.map(file => file.path === name ? old.find(item => item.path === name)! : file);
  assert.throws(() => assertWorkspaceMemoryErased(mixed, erased), /copy of an erased memory note/);
  const reviewName = 'bots/reviews/' + link.id + '.json';
  const oldReview = current.map(file => file.path === reviewName ? old.find(item => item.path === reviewName)! : file);
  assert.throws(() => assertWorkspaceMemoryErased(oldReview, erased), /copy of an erased memory review/);
  for (const linkField of ['matchedEntryId', 'retainedEntryId']) {
    const staleReview = current.map(file => {
      if (file.path !== reviewName) return file;
      const saved = JSON.parse(file.data.toString('utf8'));
      saved.reports[0].changes[0] = { op: 'add', text: sent.note!.text, [linkField]: sent.note!.id };
      return { ...file, data: Buffer.from(JSON.stringify(saved)) };
    });
    assert.throws(() => assertWorkspaceMemoryErased(staleReview, erased), /copy of an erased memory review/);
  }
  const interrupted = [...current, { path: 'bots/memory/' + bot.id + '/pending.json', data: Buffer.from('{}') }];
  assert.throws(() => assertWorkspaceMemoryErased(interrupted, erased), /Recover the memory journal/);
  assert.deepEqual(memory.change(input, 'original-write', 'empty', time), { revision: sent.revision });
  assert.equal(teammate.list('2026-11-27')[0]?.text, sent.note.text);
});

test('a retired Team erasure scrubs its historical workspace pack without touching a Bot with the same note ID', async () => {
  const { assertWorkspaceMemoryErased } = await import('../../../src/bots/memory-erasure.js');
  const { scrubRetiredWorkspaceNote } = await import('../../../src/bots/retired-memory-erasure.ts');
  const { readTree } = await import('../../../src/move-pack.ts');
  const home = tmpDir();
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const bot = repo.create({ name: 'Editor' });
  const identity = repo.workspaceIdentity();
  const team = new PersonalMemory(join(root, 'memory', 'team-' + identity.workspaceId), { scope: 'team' });
  const personal = new PersonalMemory(join(root, 'memory', bot.id));
  const at = '2026-11-27T00:00:00Z';
  const note = team.add('Team only', {}, at);
  personal.add('Bot only', {}, at);
  writeFileSync(join(root, 'memory', bot.id, 'MEMORY.md'), `# Memory\n\n- Bot only [id: ${note.id}]\n`);
  const requirement = { scope: { kind: 'team' as const, id: identity.workspaceId }, entryId: note.id };
  const files = readTree(root, 'bots');
  assert.throws(() => assertWorkspaceMemoryErased(files, [requirement]), /required memory erasure/);
  const artifacts = join(home, 'bot-backups');
  mkdirSync(artifacts);
  const backup = join(artifacts, randomUUID() + '.pack');
  writeFileSync(backup, archive(files));
  scrubRetiredWorkspaceNote(home, identity, requirement, () => {});
  const exact = readTree(root, 'bots');
  const scrubbed = unarchive(readFileSync(backup));
  assert.doesNotThrow(() => assertWorkspaceMemoryErased(exact, [requirement]));
  assert.doesNotThrow(() => assertWorkspaceMemoryErased(scrubbed, [requirement]));
  const botPath = `bots/memory/${bot.id}/MEMORY.md`;
  for (const kept of [exact, scrubbed]) {
    assert.equal(kept.find(row => row.path === botPath)?.data.toString(), files.find(row => row.path === botPath)?.data.toString());
  }
});

test('a workspace with a saved Bot copy requires format 11 on receiving even without memory erasures', async () => {
  const h = makeHarness(tmpDir());
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, source);
  const original = repo.create({ name: 'Writer' });
  const copies = new BotConversations(h.runner, repo, root);
  await copies.duplicate(original.id, original.revision, 'copy-for-move');
  const identity = repo.workspaceIdentity();
  const offer = new BotWorkspaceTransfer(h.home, source, () => {}).freeze({
    moveId, target, identity, idle: () => true, threadFiles: [],
  });
  const destination = tmpDir();
  const old = new BotWorkspaceTransfer(destination, target, format => {
    if (format === 11) throw new Error('This supervisor cannot stage copy receipts.');
  });
  assert.throws(() => old.stage({ moveId, ...offer }), /cannot stage copy receipts/);
  assert.equal(old.progress(), undefined);
  const receiver = new BotWorkspaceTransfer(destination, target, () => {});
  assert.equal(receiver.stage({ moveId, ...offer }).format, 3);
});

test('workspace transfer refuses a pending creation and protects committed creation receipts', async () => {
  const { home, runner } = makeHarness(tmpDir());
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const service = new BotConversations(runner, repo, root);
  const digest = 'a'.repeat(64);
  repo.reserveCreation('new', digest, { name: 'Writer' }, () => {});
  const identity = repo.workspaceIdentity();
  const sender = new BotWorkspaceTransfer(home, source, () => {});
  const move = { moveId, identity, target, idle: () => true };
  assert.throws(() => sender.freeze({ ...move, threadFiles: [] }), /Finish the reserved Bot/);
  const result = service.createWithConversation('new', digest, () => assert.fail('retry must use the reservation'));
  const thread = await packWorkspaceThread(runner, sender, identity, result.thread.id, {
    moveId, target, projects: 'detach',
  }, candidate => candidate.conversationId === result.conversation.id);
  const offer = sender.freeze({ ...move, threadFiles: workspaceThreadFiles(thread) });
  const destination = tmpDir();
  const formats: number[] = [];
  const receiver = new BotWorkspaceTransfer(destination, target, format => { if (format !== undefined) formats.push(format); });
  assert.equal(receiver.stage({ moveId, ...offer }).format, 4);
  assert.deepEqual(formats, [BOT_CREATION_FORMAT]);
  receiver.accept({ state: 'claimed', workspaceId: identity.workspaceId, moveId, ownerRunnerId: target, epoch: identity.epoch + 1 }, moveId);
  const saved = new BotRepository(join(destination, 'bots'), target);
  assert.deepEqual(saved.creation('new', digest), repo.creation('new', digest));
});

test('a review checkpoint moves with its exact conversation and requires the new format before staging', async () => {
  const { home, runner } = makeHarness(tmpDir());
  const root = join(home, 'bots');
  const repo = new BotRepository(root, source);
  const service = new BotConversations(runner, repo, root);
  const bot = repo.create({ name: 'Editor' });
  const link = service.create(bot.id, 'review-chat');
  const sourceReview = { purpose: 'bot-memory-review' as const, botId: bot.id, conversationId: link.id, threadId: link.threadId,
    configRevision: bot.revision, scopeRevision: 'current', inputHash: 'b'.repeat(64), first: 3, through: 5,
    provider: 'claude' as const, model: 'fixture-model', accountId: 'fixture-account' };
  const reviews = new ReviewCheckpoints(join(root, 'reviews'));
  const reports = { rejected: 0, changes: [{ op: 'add' as const, text: '合成の作業ルール' }] };
  const saved = reviews.record(sourceReview, 0, reports, { batchId: randomUUID(), pass: 0, maxRereads: 5 });
  const identity = repo.workspaceIdentity();
  const sender = new BotWorkspaceTransfer(home, source, () => {});
  sender.prepare({ moveId, identity, target, idle: () => true });
  const thread = await packWorkspaceThread(runner, sender, identity, link.threadId, { moveId, target, projects: 'detach' },
    candidate => candidate.conversationId === link.id);
  const offer = sender.freeze({ moveId, identity, target, idle: () => true, threadFiles: workspaceThreadFiles(thread) });
  const destination = tmpDir();
  const old = new BotWorkspaceTransfer(destination, target, format => {
    if (format === BOT_REVIEW_FORMAT) throw new Error('This supervisor does not understand review batches');
  });
  assert.throws(() => old.stage({ moveId, ...offer }), /does not understand review batches/);
  assert.equal(old.progress(), undefined);
  const [first, ...files] = unarchive(offer.packed);
  const disguised = archive([{ ...first, data: Buffer.from(JSON.stringify({ ...JSON.parse(first.data.toString()), format: 4 })) }, ...files]);
  assert.throws(() => old.stage({ moveId, packed: disguised, checksum: sha256(disguised) }), /required Bot workspace format/);
  const receiver = new BotWorkspaceTransfer(destination, target, () => {});
  assert.equal(receiver.stage({ moveId, ...offer }).format, 5);
  receiver.accept({ state: 'claimed', workspaceId: identity.workspaceId, moveId, ownerRunnerId: target, epoch: identity.epoch + 1 }, moveId);
  assert.deepEqual(new ReviewCheckpoints(join(destination, 'bots', 'reviews')).reports(link.id), [saved]);
});

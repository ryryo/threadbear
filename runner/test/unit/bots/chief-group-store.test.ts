import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { atomicWriteFileSync } from '../../../src/fsutil.ts';
import * as groupStore from '../../../src/bots/group-store.ts';
import { GroupStore, type ChiefGroupCreation, type GroupDraft } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import type { Runner } from '../../../src/runner.ts';

const now = '2026-11-27T00:00:00Z';
const protect = () => {};

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'threadbear-chief-groups-'));
  t.after(() => {
    assert.equal(realpathSync(home), join(realpathSync(tmpdir()), basename(home)));
    rmSync(home, { recursive: true, force: true });
  });
  const root = join(home, 'bots');
  const repo = new BotRepository(root, 'fixture-runner');
  const chief = repo.create({ name: 'Chief' });
  const writer = repo.create({ name: 'Writer' });
  const coder = repo.create({ name: 'Coder' });
  const otherChief = repo.create({ name: 'Other Chief' });
  const otherPeer = repo.create({ name: 'Other Peer' });
  const team = repo.createTeam('Draft Team', [chief.id, writer.id, coder.id], now);
  const otherTeam = repo.createTeam('Other Team', [otherChief.id, otherPeer.id], now);
  const draft = { title: ' Draft Desk ', teamId: team.id, memberIds: [writer.id, chief.id, coder.id], adminId: chief.id } satisfies GroupDraft;
  const proof = (changes: Partial<ChiefGroupCreation> = {}): ChiefGroupCreation => ({
    ...repo.workspaceIdentity(), receiptId: randomUUID(), fingerprint: createHash('sha256').update('fixture command').digest('hex'),
    teamId: team.id, chiefId: chief.id, conversationId: 'fixture-conversation', threadId: 'fixture-thread', turnId: 'fixture-turn', inputSeq: 1,
    ...changes,
  });
  let failure: 'before' | 'after' | undefined;
  const open = () => new GroupStore(root, repo, protect, (file, text, mode) => {
    const next = failure;
    failure = undefined;
    if (next === 'before') throw new Error('write did not land');
    atomicWriteFileSync(file, text, mode);
    if (next === 'after') throw new Error('write response lost');
  });
  return { store: open(), open, root, repo, draft, proof, chief, writer, otherChief, otherPeer, otherTeam,
    failNextWrite: (when: 'before' | 'after') => { failure = when; } };
}

test('Chief creates an empty Group and keeps its creation receipt out of the conversation', t => {
  const { store, open, draft, proof } = setup(t);
  const input = proof();
  const runner = { isoNow: () => now } as unknown as Runner;
  const groups = new BotGroups({ runner, store, owns: () => true });
  const result = groups.createChiefGroup(draft, input, 1, protect);
  assert.deepEqual(result, { receiptId: input.receiptId, groupId: result.groupId, groupRevision: 1 });
  const saved = open().get(result.groupId);
  assert.equal(saved.events.length, 1);
  assert.equal(saved.events[0].kind, 'group-created');
  assert.equal(saved.events[0].at, now);
  assert.equal(saved.creation, undefined);
  assert.deepEqual({ ...draft, title: 'Draft Desk', mode: 'admin', ceiling: 'ask', id: result.groupId, revision: 1 }, saved.group);
  assert.deepEqual(saved.posts, []);
  assert.equal(saved.round, undefined);
  assert.deepEqual(saved.threads, {});
  const receipt = groupStore.readChiefGroupCreation(saved);
  assert.deepEqual(receipt, { ...input, ...result, draft: { ...draft, title: 'Draft Desk', mode: 'admin', ceiling: 'ask' } });
  assert.deepEqual(open().findChiefGroupCreation(input.receiptId), receipt);
  assert.deepEqual(groups.read(result.groupId).events, []);
  assert.deepEqual(groups.createChiefGroup({ ...draft, title: 'Draft Desk' }, { ...input }, 1, protect), result);
});

test('Chief quota is per Chief and Team, includes archived Groups and excludes owner creates', t => {
  const { store, open, draft, proof, writer, otherTeam, otherChief, otherPeer } = setup(t);
  const ownerId = randomUUID();
  const ownerDraft = { ...draft, title: 'Owner', memberIds: [writer.id], adminId: writer.id, mode: 'everyone' as const, ceiling: 'full' as const };
  const ownerGroup = store.create(ownerDraft, ownerId);
  assert.deepEqual(store.create(ownerDraft, ownerId), ownerGroup);
  assert.equal(groupStore.readChiefGroupCreation(store.get(ownerGroup.id)), undefined);
  const input = proof();
  const result = store.createChiefGroup(draft, input, 1, protect);
  store.update(result.groupId, 1, { title: 'Changed by owner' });
  store.freeze(result.groupId, now, 2);
  const reopened = open();
  assert.equal(reopened.get(result.groupId).group.revision, 3);
  assert.deepEqual(reopened.createChiefGroup(draft, input, 1, protect), result);
  assert.throws(() => reopened.createChiefGroup(draft, proof({ turnId: 'later' }), 1, protect), /limit/i);
  assert.equal(reopened.createChiefGroup({ ...draft, adminId: writer.id }, proof({ chiefId: writer.id }), 1, protect).groupRevision, 1);
  assert.throws(() => reopened.createChiefGroup(draft, proof({ receiptId: ownerId }), 2, protect), /operation ID/i);
  assert.throws(() => reopened.createChiefGroup(draft, { ...input, turnId: 'later' }, 2, protect), /operation ID/i);
  assert.throws(() => reopened.createChiefGroup({ ...draft, title: 'Different title' }, input, 2, protect), /operation ID/i);
  assert.equal(reopened.createChiefGroup({ ...draft, teamId: otherTeam.id, memberIds: [otherChief.id, otherPeer.id], adminId: otherChief.id },
    proof({ teamId: otherTeam.id, chiefId: otherChief.id }), 1, protect).groupRevision, 1);
});

test('Chief refuses invalid ownership and widened drafts, and checks protection on replay', t => {
  const { store, draft, proof, repo, writer, otherTeam } = setup(t);
  const input = proof();
  for (const changed of [{ workspaceId: randomUUID() }, { ownerRunnerId: 'other' }, { epoch: 2 }, { teamId: otherTeam.id }]) {
    assert.throws(() => store.createChiefGroup(draft, { ...input, ...changed }, 1, protect), /identity|team/i);
  }
  for (const changed of [{ adminId: writer.id }, { mode: 'everyone' as const }, { ceiling: 'auto' as const },
    { folder: '/not-a-group-folder' }, { title: ' ' }, { memberIds: [draft.adminId] }, { memberIds: [draft.adminId, draft.adminId] }]) {
    assert.throws(() => store.createChiefGroup({ ...draft, ...changed }, input, 1, protect));
  }
  assert.throws(() => store.createChiefGroup(draft, input, 1, () => { throw new Error('not authorized'); }), /not authorized/);
  assert.deepEqual(store.list(), []);
  const result = store.createChiefGroup(draft, input, 1, protect);
  assert.throws(() => store.createChiefGroup(draft, input, 1, () => { throw new Error('expired'); }), /expired/);
  repo.setPrivate(writer.id, writer.revision, '/private-fixture', 'private', [], protect);
  assert.throws(() => store.createChiefGroup(draft, proof(), 2, protect), /non-Private/);
  assert.deepEqual(store.list().map(group => group.id), [result.groupId]);
});

test('a pre-write failure leaves quota free; a landed write error is recovered from disk without a duplicate', t => {
  const { store, open, draft, proof, failNextWrite } = setup(t);
  const input = proof();
  failNextWrite('before');
  assert.throws(() => store.createChiefGroup(draft, input, 1, protect), /did not land/);
  assert.equal(store.findChiefGroupCreation(input.receiptId), undefined);
  failNextWrite('after');
  assert.throws(() => store.createChiefGroup(draft, input, 1, protect), /response lost/);
  const receipt = store.findChiefGroupCreation(input.receiptId);
  assert.ok(receipt);
  assert.deepEqual(open().findChiefGroupCreation(input.receiptId), receipt);
  assert.deepEqual(store.createChiefGroup(draft, input, 1, protect), { receiptId: input.receiptId, groupId: receipt.groupId, groupRevision: 1 });
  assert.throws(() => store.createChiefGroup(draft, proof(), 1, protect), /limit/i);
  assert.equal(open().list().length, 1);
});

test('unreadable or inconsistent books fail closed even with a warm cache; rewrites cannot erase Chief provenance', t => {
  const { store, root, draft, proof } = setup(t);
  const result = store.createChiefGroup(draft, proof(), 2, protect);
  assert.throws(() => store.change(result.groupId, book => { book.events.shift(); }), /Chief creation/i);
  const file = join(root, 'groups', `${result.groupId}.jsonl`);
  const saved = readFileSync(file, 'utf8');
  const newline = saved.indexOf('\n');
  const first = JSON.parse(saved.slice(0, newline)) as Record<string, unknown>;
  delete first.chiefCreation;
  writeFileSync(file, JSON.stringify(first) + saved.slice(newline));
  assert.throws(() => store.createChiefGroup(draft, proof(), 2, protect), /Chief creation/i);
  writeFileSync(file, 'unreadable');
  assert.throws(() => store.createChiefGroup(draft, proof(), 2, protect), /Group/);
});

test('two calls for one quota slot cannot both commit', async t => {
  const { store, open, draft, proof } = setup(t);
  const attempts = await Promise.allSettled([proof(), proof()].map(input => Promise.resolve().then(() =>
    store.createChiefGroup(draft, input, 1, protect))));
  assert.equal(attempts.filter(attempt => attempt.status === 'fulfilled').length, 1);
  assert.equal(attempts.filter(attempt => attempt.status === 'rejected').length, 1);
  assert.equal(open().list().length, 1);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { BOT_ERASE_FORMAT } from '../../../src/bots/format.ts';
import type { ScopeRef } from '../../../src/bots/scoped-memory.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { Scrubber } from '../../../src/scrub.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

type Lease = { id: string; url: string };
type View = {
  summary: { text: string; at: number } | null; fresh: boolean; summarizing: boolean;
  error: string | null; fingerprint: string;
  entries: object[];
};
const state = ({ summary, fresh, summarizing, error }: View) => [summary, fresh, summarizing, error];
const failure = 'The summary could not be written.';

function fixture(t: TestContext) {
  const h = makeHarness(tmpDir());
  // Exercise the real format checks against this test home, not a supervisor.
  process.connected ??= false;
  process.send ??= () => false;
  t.mock.property(process, 'connected', true);
  t.mock.property(process, 'send', () => false);
  t.mock.property(process, 'env', { ...process.env, THREADBEAR_SUPERVISED: '1', THREADBEAR_BOT_FORMAT_GUARD: '1',
    THREADBEAR_BOT_FORMAT_HOME: h.home, THREADBEAR_BOT_FORMAT_GUARD_VERSION: String(BOT_ERASE_FORMAT) });
  const repo = new BotRepository(join(h.home, 'bots'), 'fixture-owner');
  const writer = repo.create({ name: 'Fixture Writer' });
  repo.setModelBinding(writer.id, writer.revision, { provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const scrubber = new Scrubber({ env: {}, folders: false });
  const calls: { prompt: string; reply: PromiseWithResolvers<{ ok: true; text: string }> }[] = [];
  let connected = true;
  let owns = true;
  const runtime = new BotRuntime({ home: h.home, runner: () => h.runner, owner: () => 'fixture-owner',
    enabled: () => true, guarded: () => true, owns: () => owns, canChangePrivacy: () => true,
    readyForNoteErasure: () => true, eraseNoteFromMirror: async () => ({ done: true }) });
  const startReviews = () => runtime.startReviews({ clock: h.clock, redact: scrubber.strict,
    onError: () => assert.fail('no automatic review should run in this fixture'), askers: { claude: ({ prompt }) => {
      const reply = Promise.withResolvers<{ ok: true; text: string }>();
      calls.push({ prompt, reply });
      return reply.promise;
    } } });
  startReviews();
  const panel = runtime.profilePanelControl();
  const leases: Lease[] = [];
  t.after(async () => {
    for (const lease of leases) panel.close({ id: lease.id });
    runtime.stopReviews();
    for (const call of calls) call.reply.resolve({ ok: true, text: 'Fixture closed.' });
    await h.runner.shutdown();
  });
  const open = async (target: Record<string, unknown> = { botId: writer.id }) => {
    const lease = await panel.open(target, () => connected, () => {});
    leases.push(lease);
    return lease;
  };
  const raw = (lease: Lease, body: object = {}, origin = new URL(lease.url).origin) => fetch(new URL('/api/memory-view', lease.url), {
    method: 'POST', headers: { Origin: origin, 'X-Threadbear-Profile': lease.id, 'Content-Type': 'application/json' },
    body: JSON.stringify({ language: 'en', ...body }),
  });
  const read = async (lease: Lease, body: object = {}): Promise<View> => {
    const response = await raw(lease, body);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return await response.json() as View;
  };
  const pending = (index: number) => {
    const call = calls[index];
    assert.ok(call, `expected model dispatch ${index + 1}`);
    return call;
  };
  const save = async (lease: Lease, text: string) => {
    const index = calls.length;
    assert.equal((await read(lease, { summarize: true })).summarizing, true);
    pending(index).reply.resolve({ ok: true, text });
    const saved = { text, at: h.clock.now() };
    assert.deepEqual(state(await read(lease)), [saved, true, false, null]);
    return saved;
  };
  const scope = { kind: 'bot', id: writer.id } as const;
  const change = (op: 'add' | 'edit' | 'remove', input: object, expectedRevision: string, selected: ScopeRef = scope) =>
    runtime.methods[`bots.memory.scope.${op}`]({ ...input, expectedRevision, operationId: randomUUID(), scope: selected }) as
      { revision: string; note?: { id: string } };
  return { ...h, runtime, repo, writer, scope, scrubber, calls, open, raw, read, pending, save, change, startReviews,
    setConnected: (value: boolean) => { connected = value; }, setOwns: (value: boolean) => { owns = value; } };
}

test('Bot profile HTTP keeps exact last success after an ordinary add and a failed regenerate, until explicit retry', async t => {
  const f = fixture(t);
  const lease = await f.open();
  assert.deepEqual(state(await f.read(lease, { summarize: true })), [null, true, false, null]);
  assert.equal(f.calls.length, 0);
  const initial = f.change('add', { text: 'Prefers mint tea' }, 'empty');
  const prior = await f.save(lease, '## Overview\nYou prefer mint tea.');
  assert.match(f.pending(0).prompt, /## Fixture Writer's memory\nPrefers mint tea\n\n## Team memory\n\(nothing\)/);

  f.clock.advance(1000);
  f.change('add', { text: 'Keeps a blue notebook' }, initial.revision);
  const stale = await f.read(lease);
  assert.deepEqual(state(stale), [prior, false, false, null]);
  assert.equal(stale.entries.length, 2);
  assert.deepEqual(state(await f.read(lease, { regenerate: true })), [prior, false, true, null]);
  assert.match(f.pending(1).prompt, /Prefers mint tea/);
  assert.match(f.pending(1).prompt, /Keeps a blue notebook/);
  assert.deepEqual(state(await f.read(lease, { regenerate: true })), [prior, false, true, null]);
  assert.equal(f.calls.length, 2);
  f.pending(1).reply.reject(new Error('Synthetic provider detail must stay private.'));
  for (let n = 0; n < 2; n++) {
    assert.deepEqual(state(await f.read(lease, { summarize: true })), [prior, false, false, failure]);
  }
  assert.equal(f.calls.length, 2);
  assert.deepEqual(state(await f.read(lease, { regenerate: true })), [prior, false, true, null]);
  f.clock.advance(500);
  const text = 'Mint tea and a blue notebook.';
  f.pending(2).reply.resolve({ ok: true, text });
  assert.deepEqual(state(await f.read(lease, { summarize: true })), [{ text, at: prior.at + 1500 }, true, false, null]);
  assert.equal(f.calls.length, 3);
});

test('Bot profile drops an edited source and invalidates saved and pending results on a real erasure epoch change', async t => {
  const f = fixture(t);
  const lease = await f.open();
  const removed = f.change('add', { text: 'Has an obsolete violet folder' }, 'empty');
  const current = f.change('add', { text: 'Prefers mint tea' }, removed.revision);
  await f.save(lease, 'Mint tea and a violet folder.');
  const edited = f.change('edit', { entryId: current.note!.id, text: 'Prefers jasmine tea' }, current.revision);
  assert.deepEqual(state(await f.read(lease)), [null, false, false, null]);
  const last = f.change('remove', { entryId: removed.note!.id }, edited.revision);
  const safe = await f.save(lease, 'You prefer jasmine tea.');
  assert.deepEqual(state(await f.read(lease, { regenerate: true })), [safe, true, true, null]);
  const { workspaceId, epoch } = f.repo.workspaceIdentity();
  const status = f.runtime.methods['bots.memory.erasureStatus']({ scope: f.scope });
  assert.deepEqual(status, { workspaceId, epoch, available: true, pending: [] });
  f.runtime.methods['bots.memory.erase']({ workspaceId, epoch, scope: f.scope, entryId: removed.note!.id,
    expectedRevision: last.revision, operationId: randomUUID(), confirmed: true });
  // The erased note was already absent from the prompt. Only the scope's
  // erasure receipt distinguishes this from an otherwise unchanged source set.
  const erased = await f.read(lease);
  assert.deepEqual(state(erased), [null, false, false, null]);
  assert.equal(erased.entries.length, 1);
  f.pending(2).reply.resolve({ ok: true, text: 'Obsolete violet folder.' });
  await tick();
  assert.deepEqual(state(await f.read(lease)), [null, false, false, null]);
  assert.deepEqual(state(await f.read(lease, { summarize: true })), [null, false, true, null]);
  assert.doesNotMatch(f.pending(3).prompt, /violet folder|mint tea/);
  f.pending(3).reply.resolve({ ok: true, text: safe.text });
  assert.deepEqual(state(await f.read(lease)), [safe, true, false, null]);
});

test('Bot profile rechecks current strict redaction, selected Team and lease authority', async t => {
  const f = fixture(t);
  const lease = await f.open();
  const text = 'Prefers a polka dot mug';
  f.change('add', { text }, 'empty');
  const outputOnly = 'synthetic-output-marker';
  await f.save(lease, `You have a polka dot mug. ${outputOnly}`);
  const original = await f.read(lease);
  f.scrubber.known.add(outputOnly);
  const redacted = await f.read(lease);
  assert.equal(redacted.fingerprint, original.fingerprint);
  assert.deepEqual(state(redacted), [null, false, false, null]);

  await f.save(lease, 'You prefer a polka dot mug.');
  const beforeTeam = await f.read(lease, { regenerate: true });
  const swapped = await f.runtime.methods['bots.teams.create']({ title: 'Fixture Team', memberIds: [f.writer.id] }) as { team: { id: string } };
  const afterTeam = await f.read(lease);
  assert.equal(beforeTeam.summarizing, true);
  assert.deepEqual(state(afterTeam), [null, false, false, null]);
  f.pending(2).reply.resolve({ ok: true, text: 'Late reply from the previous Team.' });
  f.change('add', { text: 'Shares a green binder' }, 'empty', { kind: 'team', id: swapped.team.id });
  await f.save(lease, 'A mug and a green binder.');
  assert.match(f.pending(3).prompt, /## Team memory\nShares a green binder/);
  f.scrubber.known.add('polka dot');
  assert.deepEqual(state(await f.read(lease, { summarize: true })), [null, false, true, null]);
  assert.doesNotMatch(f.pending(4).prompt, /polka dot/);
  assert.match(f.pending(4).prompt, /Prefers a \[redacted\] mug/i);
  f.pending(4).reply.resolve({ ok: true, text: 'A mug and a binder.' });
  assert.equal((await f.read(lease)).summary?.text, 'A mug and a binder.');
  f.runtime.stopReviews();
  assert.deepEqual(state(await f.read(lease)), [null, false, false, null]);
  f.startReviews();
  assert.deepEqual(state(await f.read(lease)), [null, false, false, null]);

  assert.equal((await f.raw(lease, {}, 'https://invalid.example')).status, 403);
  assert.equal((await f.raw(lease, { botId: randomUUID() })).status, 400);
  await f.save(lease, 'Current fixture summary.');
  assert.equal((await f.read(lease, { regenerate: true })).summarizing, true);
  f.setOwns(false);
  assert.equal((await f.raw(lease)).status, 403);
  f.setOwns(true);
  const reopened = await f.open();
  assert.equal((await f.raw(lease)).status, 403);
  f.pending(6).reply.resolve({ ok: true, text: 'Late reply from an old lease.' });
  assert.deepEqual(state(await f.read(reopened)), [null, false, false, null]);
  f.setConnected(false);
  assert.equal((await f.raw(reopened)).status, 403);
});

test('a Bot summary cannot survive a return to the default workspace Team between reads', async t => {
  const f = fixture(t);
  const lease = await f.open();
  const originalTeamId = f.repo.teamIdForBot(f.writer.id);
  f.change('add', { text: 'Uses a notebook' }, 'empty', { kind: 'team', id: originalTeamId });
  const saved = await f.save(lease, 'The Team has a notebook.');
  assert.deepEqual(state(await f.read(lease, { regenerate: true })), [saved, true, true, null]);

  const { team } = await f.runtime.methods['bots.teams.create']({ title: 'Separate Team', memberIds: [f.writer.id] }) as { team: { id: string; revision: number } };
  const currentTeam = () => new BotRepository(join(f.home, 'bots'), 'fixture-owner').teamIdForBot(f.writer.id);
  assert.equal(currentTeam(), team.id);
  await f.runtime.methods['bots.teams.update']({ teamId: team.id, expectedRevision: team.revision, memberIds: [] });
  assert.equal(currentTeam(), originalTeamId);

  f.pending(1).reply.resolve({ ok: true, text: 'Reply from the revocable selection.' });
  assert.deepEqual(state(await f.read(lease)), [null, false, false, null]);
  await f.save(lease, 'An authorized new summary.');
});

// This endpoint is already exercised for the default workspace Team. Use two
// actual Team records to prove an old reply cannot revive after A → B → A.
test('a Bot summary cannot survive leaving and rejoining the same named Team between reads', async t => {
  const f = fixture(t);
  const createTeam = (title: string) => f.runtime.methods['bots.teams.create']({ title, memberIds: [f.writer.id] }) as
    { team: { id: string; revision: number } };
  const setMembers = async (teamId: string, expectedRevision: number, memberIds: string[]) =>
    await f.runtime.methods['bots.teams.update']({ teamId, expectedRevision, memberIds }) as { team: { revision: number } };
  const teamNow = () => new BotRepository(join(f.home, 'bots'), 'fixture-owner').teamIdForBot(f.writer.id);
  const { team: first } = await createTeam('校正チーム');
  assert.notEqual(first.id, f.repo.workspaceId());
  assert.equal(teamNow(), first.id);
  f.change('add', { text: 'Shares the blue editorial notebook.' }, 'empty', { kind: 'team', id: first.id });
  const lease = await f.open();
  const original = await f.save(lease, 'The Team shares a blue notebook.');
  assert.deepEqual(state(await f.read(lease, { regenerate: true })), [original, true, true, null]);
  assert.match(f.pending(1).prompt, /Shares the blue editorial notebook/);

  const left = await setMembers(first.id, first.revision, []);
  const { team: second } = await createTeam('翻訳チーム');
  assert.notEqual(second.id, first.id);
  assert.equal(teamNow(), second.id);
  await setMembers(second.id, second.revision, []);
  await setMembers(first.id, left.team.revision, [f.writer.id]);
  assert.equal(teamNow(), first.id);

  f.pending(1).reply.resolve({ ok: true, text: 'Generated before the Team changed.' });
  await tick();
  assert.deepEqual(state(await f.read(lease)), [null, false, false, null]);
  await f.save(lease, 'Current Team summary.');
});

// Appended to the isolated real BotRuntime suite by verify-r05-same-dialog.sh.
type DialogEntry = { id: string; text: string; pinned: boolean; expired: boolean; topic?: string };
type DialogSection = { scope: 'own' | 'team' | 'group'; size: number; limit: number; notes: DialogEntry[] };
type DialogHistory = {
  rows: { id: string; scope: string; text: string; time: string; op: string; restored: boolean }[];
  more: string | null;
  revision: string;
};

async function historyRequest(lease: Lease, options: { pageContext?: string } & Record<string, unknown> = {}) {
  const url = new URL('/api/memory-history', lease.url);
  const headers = { Origin: url.origin, 'Content-Type': 'application/json', 'X-Threadbear-Profile': lease.id };
  const view = options.pageContext === undefined ? await fetch(new URL('/api/memory-view', lease.url), {
    method: 'POST', headers, body: JSON.stringify({ language: 'en' }),
  }).then(async response => await response.json() as { pageContext?: string }) : null;
  return fetch(url, {
    method: 'POST', headers,
    body: JSON.stringify({ language: 'en', pageContext: view?.pageContext, ...options }),
  });
}

test('ordinary profile returns entries and history only for the authorized Bot and its Team', async t => {
  const f = fixture(t);
  const lease = await f.open();
  const unrelated = await f.runtime.methods['bots.teams.create']({ title: 'Independent Team', memberIds: [] }) as { team: { id: string } };
  const team = { kind: 'team', id: f.repo.teamIdForBot(f.writer.id) } as const;
  f.change('add', { text: '編集用の青い付箋' }, 'empty');
  f.change('add', { text: 'チーム共通の校正規則' }, 'empty', team);
  f.change('add', { text: 'Another Team private reminder' }, 'empty', { kind: 'team', id: unrelated.team.id });

  const summary = await f.raw(lease);
  assert.equal(summary.status, 200);
  const plain = await summary.json() as { entries: unknown[]; sections?: DialogSection[] };
  assert.equal(plain.entries.length, 2);
  assert.equal(plain.sections, undefined, 'summaries do not fetch the full entry list');
  const visible = await f.raw(lease, { entries: true });
  assert.equal(visible.status, 200);
  assert.equal(visible.headers.get('cache-control'), 'no-store');
  const { sections } = await visible.json() as { sections: DialogSection[] };
  assert.deepEqual(sections.map(({ scope, notes }) => [scope, notes.map(note => note.text)]), [
    ['own', ['編集用の青い付箋']], ['team', ['チーム共通の校正規則']],
  ]);
  assert.ok(sections.every(section => section.limit > section.size));
  assert.equal((await f.raw(lease, { entries: true, scope: unrelated.team.id })).status, 400);

  const history = await historyRequest(lease);
  assert.equal(history.status, 200);
  assert.equal(history.headers.get('cache-control'), 'no-store');
  const rows = (await history.json() as DialogHistory).rows;
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.filter(row => row.scope === 'own').map(row => row.text), ['編集用の青い付箋']);
  assert.deepEqual(rows.filter(row => row.scope === 'team').map(row => row.text), ['チーム共通の校正規則']);
  assert.equal((await historyRequest(lease, { scope: unrelated.team.id })).status, 400);
  f.setConnected(false);
  assert.equal((await historyRequest(lease)).status, 403);
});

test('history paging cannot revive a previously visible entry after permanent erasure', async t => {
  const f = fixture(t);
  const lease = await f.open();
  let revision = 'empty';
  for (let index = 0; index < 51; index++) {
    revision = f.change('add', { text: `Editorial source ${String(index).padStart(2, '0')}` }, revision).revision;
  }
  const added = f.change('add', { text: '紫色の封筒にある初稿' }, revision);
  const response = await historyRequest(lease);
  assert.equal(response.status, 200);
  const first = await response.json() as DialogHistory;
  assert.equal(first.rows.length, 50);
  assert.ok(first.rows.some(row => row.text === '紫色の封筒にある初稿'));
  assert.ok(first.more);
  const pagination = { before: first.more, revision: first.revision };
  const overflow = await historyRequest(lease, pagination);
  assert.equal(overflow.status, 200);
  const last = await overflow.json() as DialogHistory;
  assert.equal(last.rows.length, 2);
  assert.equal(last.more, null);
  assert.equal(last.revision, first.revision);
  assert.equal(new Set([...first.rows, ...last.rows].map(row => row.id)).size, 52);

  const { workspaceId, epoch } = f.repo.workspaceIdentity();
  f.runtime.methods['bots.memory.erase']({ workspaceId, epoch, scope: f.scope, entryId: added.note!.id,
    expectedRevision: added.revision, operationId: randomUUID(), confirmed: true });
  assert.equal((await historyRequest(lease, pagination)).status, 409);
  const current = await historyRequest(lease);
  assert.equal(current.status, 200);
  const refreshed = await current.json() as DialogHistory;
  assert.doesNotMatch(JSON.stringify(refreshed), /紫色の封筒/);
  const entries = await f.raw(lease, { entries: true });
  assert.equal(entries.status, 200);
  assert.doesNotMatch(JSON.stringify(await entries.json()), /紫色の封筒/);

  assert.ok(refreshed.more);
  const reopened = await f.open();
  const previousPanel = { before: refreshed.more, revision: refreshed.revision };
  assert.equal((await historyRequest(reopened, previousPanel)).status, 409);
});

test('history distinguishes an undo from the change it already undid', async t => {
  const f = fixture(t);
  const lease = await f.open();
  const entry = '編集の確認事項';
  const added = f.change('add', { text: entry }, 'empty');
  const removed = f.change('remove', { entryId: added.note!.id }, added.revision);
  f.runtime.methods['bots.memory.scope.restore']({ scope: f.scope, operationId: randomUUID(),
    changeId: removed.revision, expectedRevision: removed.revision });

  const response = await historyRequest(lease);
  assert.equal(response.status, 200);
  const { rows } = await response.json() as DialogHistory;
  assert.deepEqual(rows.map(({ op, restored, text }) => [op, restored, text]), [
    ['restore', false, entry], ['remove', true, entry], ['add', false, entry],
  ]);
  assert.doesNotMatch(JSON.stringify(rows), /transaction|operationId/);
});

test('history rejects the old page context after leaving and rejoining a Team', async t => {
  const f = fixture(t);
  const { team } = await f.runtime.methods['bots.teams.create']({ title: '校正チーム', memberIds: [f.writer.id] }) as
    { team: { id: string; revision: number } };
  f.change('add', { text: '青い付箋はTeamの覚書' }, 'empty', { kind: 'team', id: team.id });
  const lease = await f.open();
  const response = await f.raw(lease);
  const { pageContext } = await response.json() as { pageContext: string };
  const { team: departed } = await f.runtime.methods['bots.teams.update']({ teamId: team.id,
    expectedRevision: team.revision, memberIds: [] }) as { team: { revision: number } };
  await f.runtime.methods['bots.teams.update']({ teamId: team.id, expectedRevision: departed.revision, memberIds: [f.writer.id] });

  const stale = await historyRequest(lease, { pageContext });
  assert.equal(stale.status, 409);
  assert.doesNotMatch(await stale.text(), /青い付箋/);
  const refreshed = await historyRequest(lease);
  assert.equal(refreshed.status, 200);
  assert.match(await refreshed.text(), /青い付箋/);
});

// Appended after the read and history tests in the isolated BotRuntime suite.
test('the selected memory panel returns the same Remove and Undo receipts after a lost response', async t => {
  const f = fixture(t);
  const lease = await f.open();
  const team = { kind: 'team', id: f.repo.teamIdForBot(f.writer.id) } as const;
  const note = '削除して履歴から戻す覚書';
  const added = f.change('add', { text: note }, 'empty');
  const other = f.change('add', { text: '別の覚書' }, added.revision);
  const shared = f.change('add', { text: '共有用の覚書' }, 'empty', team);
  const view = await f.raw(lease, { entries: true });
  assert.equal(view.status, 200);
  const { pageContext } = await view.json() as { pageContext: string };
  const url = new URL('/api/memory-change', lease.url);
  const post = (data: object) => fetch(url, {
    method: 'POST',
    headers: { Origin: url.origin, 'Content-Type': 'application/json', 'X-Threadbear-Profile': lease.id },
    body: JSON.stringify({ language: 'en', pageContext, ...data }),
  });

  const remove = { scope: 'own', expectedRevision: other.revision, operationId: randomUUID(),
    mutation: { op: 'remove', entryId: added.note!.id } };
  const lostRemove = await post(remove);
  assert.equal(lostRemove.status, 200);
  await lostRemove.arrayBuffer();
  const repeatedRemove = await post(remove);
  assert.equal(repeatedRemove.status, 200);
  const { revision: removed } = await repeatedRemove.json() as { revision: string };
  assert.equal((await post({ ...remove, mutation: { op: 'remove', entryId: other.note!.id } })).status, 409);
  assert.equal((await post({ ...remove, scope: 'team', expectedRevision: shared.revision,
    mutation: { op: 'remove', entryId: shared.note!.id } })).status, 409);
  assert.equal((await post({ ...remove, operationId: randomUUID() })).status, 409);
  assert.equal((await post({ ...remove, pageContext: '0'.repeat(64) })).status, 409);

  const undo = { scope: 'own', expectedRevision: removed, operationId: randomUUID(),
    mutation: { op: 'restore', changeId: removed } };
  const lostUndo = await post(undo);
  assert.equal(lostUndo.status, 200);
  await lostUndo.arrayBuffer();
  const repeatedUndo = await post(undo);
  assert.equal(repeatedUndo.status, 200);
  const { revision: restored } = await repeatedUndo.json() as { revision: string };
  assert.equal((await post({ ...undo, expectedRevision: restored, operationId: randomUUID(),
    mutation: { op: 'restore', changeId: restored } })).status, 409);

  const history = await historyRequest(lease);
  assert.equal(history.status, 200);
  const { rows } = await history.json() as DialogHistory;
  const changes = rows.filter(row => row.text === note);
  assert.deepEqual(changes.map(row => row.op), ['restore', 'remove', 'add']);
  assert.ok(rows.some(row => row.text === '共有用の覚書' && row.op === 'add'));
  f.setConnected(false);
  assert.equal((await post(undo)).status, 403);
});

async function conversationMemoryClient(t: TestContext, f: Pick<ReturnType<typeof fixture>, 'runner' | 'runtime'>) {
  const { RunnerClient } = await import('../../../src/client.ts');
  const { nullLogger } = await import('../../../src/log.ts');
  const { RpcServer } = await import('../../../src/rpc.ts');
  const { CallerGate } = await import('../../../src/rpc-gate.ts');
  const { threadKey } = await import('../../../src/rpc-auth.ts');
  const token = randomUUID();
  const server = new RpcServer({ host: '127.0.0.1', port: 0, token, runner: f.runner, log: nullLogger,
    gate: new CallerGate({ runner: f.runner }), botProfilePanel: f.runtime.profilePanelControl(), methods: f.runtime.methods });
  const clients: InstanceType<typeof RunnerClient>[] = [];
  t.after(async () => {
    clients.forEach(client => client.close());
    await server.close();
  });
  const { port } = await server.listen();
  const connect = async (name = 'threadbear-desktop', threadId?: string) => {
    const client = await RunnerClient.connect(`ws://127.0.0.1:${port}/rpc`,
      threadId ? threadKey(token, threadId) : token, { threadId });
    clients.push(client);
    await client.call('hello', { client: name });
    return client;
  };
  return { desktop: await connect(), connect };
}

test('the active Bot save publishes one update without note text to the local desktop only', async t => {
  let runtime: BotRuntime;
  const f = makeHarness(tmpDir(), {}, { botContext: rec => runtime.context(rec) });
  runtime = new BotRuntime({ home: f.home, runner: () => f.runner, owner: () => 'fixture-owner',
    enabled: () => true, guarded: () => true, owns: () => true });
  t.after(async () => { await f.runner.shutdown(); });
  const { bot } = runtime.methods['bots.create']({ name: 'Fixture writer' }) as { bot: { id: string } };
  const { desktop, connect } = await conversationMemoryClient(t, { runner: f.runner, runtime });
  const ordinary = await connect('threadbear-feature-spec');
  const { conversation } = runtime.methods['bots.conversations.create']({ botId: bot.id, operationId: randomUUID() }) as
    { conversation: { threadId: string } };
  const thread = await connect('threadbear-desktop', conversation.threadId);
  const updates: unknown[] = [];
  const unrelated: unknown[] = [];
  const threadUpdates: unknown[] = [];
  desktop.onNotification((method, data) => {
    if (method === 'bots.memory.updated') updates.push(data);
  });
  ordinary.onNotification((method, data) => {
    if (method === 'bots.memory.updated') unrelated.push(data);
  });
  thread.onNotification((method, data) => {
    if (method === 'bots.memory.updated') threadUpdates.push(data);
  });
  const flush = async () => {
    await Promise.all([desktop.call('auth.whoami', {}), ordinary.call('auth.whoami', {}), thread.call('auth.whoami', {})]);
  };
  runtime.methods['bots.memory.add']({
    botId: bot.id, threadId: conversation.threadId, text: '利用者が自分で残した覚書',
  });
  await flush();
  assert.deepEqual(updates, [], 'an owner edit does not show the Bot memory badge');
  f.runner.send(conversation.threadId, '校正時は見出しを短くしてください。');
  await tick();
  const cli = f.adapter.last;
  cli.init();
  const turn = f.runner.threads.get(conversation.threadId)?.rt.turn;
  assert.ok(turn, 'the isolated Bot has a real active turn');
  const operationId = randomUUID();
  const input = { operationId, text: '見出しは短くする', pin: false };
  const saved = runtime.rememberFromTurn(conversation.threadId, turn.turnId, input);
  assert.ok(saved.note);
  runtime.methods['bots.memory.add']({
    botId: bot.id, threadId: conversation.threadId, text: '再送前に利用者が追加した別の覚書',
  });
  assert.deepEqual(runtime.rememberFromTurn(conversation.threadId, turn.turnId, input), saved);
  assert.throws(() => runtime.rememberFromTurn(conversation.threadId, turn.turnId, { ...input, text: '違う本文' }), /different change/);
  cli.result();
  await tick();
  await flush();
  assert.equal(updates.length, 1, 'a committed Bot save reaches the local desktop exactly once');
  const [notice] = updates;
  assert.ok(notice && typeof notice === 'object');
  assert.deepEqual(Object.keys(notice).sort(), ['at', 'target']);
  assert.deepEqual((notice as { target: object }).target, { kind: 'bot', id: bot.id });
  assert.deepEqual(unrelated, []);
  assert.deepEqual(threadUpdates, []);
});
const memoryRequest = (lease: Lease, path: string, method = 'GET') => {
  const url = new URL(path, lease.url);
  return fetch(url, { method, headers: { 'X-Threadbear-Profile': lease.id, ...(method === 'POST' && { Origin: url.origin }) } });
};

test('the second Bot conversation opens the same MemoryDialog without changing the saved conversations', async t => {
  const f = fixture(t);
  const profile = await f.open();
  const { desktop } = await conversationMemoryClient(t, f);
  const create = () => f.runtime.methods['bots.conversations.create']({ botId: f.writer.id, operationId: randomUUID() }) as
    { conversation: { id: string; threadId: string } };
  const { conversation: first } = create();
  const { conversation: second } = create();
  assert.notEqual(first.threadId, second.threadId);
  const readBot = () => f.runtime.methods['bots.get']({ botId: f.writer.id });
  const before = readBot();
  f.change('add', { text: '個別Botにだけある青い付箋' }, 'empty');
  assert.equal((await f.raw(profile)).status, 200);
  const botMemory = { botId: f.writer.id, conversationId: second.id, threadId: second.threadId };
  await assert.rejects(desktop.call('bots.profilePanel.open', {
    botMemory: { ...botMemory, conversationId: first.id },
  }), /conversation/);
  const lease = await desktop.call<Lease>('bots.profilePanel.open', { botMemory });
  assert.equal(new URL(lease.url).pathname, '/bot-memory');
  assert.match(await (await fetch(lease.url)).text(), /href="\/memory\.css"/);
  const owner = await memoryRequest(lease, '/api/conversation-memory');
  assert.equal(owner.status, 200);
  assert.deepEqual(await owner.json(), { id: f.writer.id, name: f.writer.name });
  assert.equal((await memoryRequest(lease, '/api/profile')).status, 403);
  const entries = await f.raw(lease, { entries: true });
  assert.equal(entries.status, 200);
  assert.match(await entries.text(), /個別Botにだけある青い付箋/);
  assert.equal((await f.raw(profile)).status, 200, 'opening conversation memory keeps the profile lease');
  const closeNotices: unknown[] = [];
  desktop.onNotification((method, data) => {
    if (method === 'bots.profilePanel.memoryClosed') closeNotices.push(data);
  });
  assert.equal((await memoryRequest(lease, '/api/conversation-memory/close', 'POST')).status, 200);
  await desktop.call('bots.status', {});
  assert.deepEqual(closeNotices, [{ id: lease.id }]);
  assert.equal((await f.raw(lease)).status, 403);
  assert.deepEqual(readBot(), before);
});

test('Group conversation memory reads only its own entries and history beside a still-open Bot profile', async t => {
  const f = fixture(t);
  const profile = await f.open();
  const { desktop, connect } = await conversationMemoryClient(t, f);
  const unrelated = await connect();
  const makeGroup = (title: string) => f.runtime.groups().create({
    title, teamId: f.repo.teamIdForBot(f.writer.id), memberIds: [f.writer.id], adminId: f.writer.id,
  });
  const a = makeGroup('編集会議');
  const b = makeGroup('別の会議');
  f.change('add', { text: '個別Botにだけある青い付箋' }, 'empty');
  f.change('add', { text: '編集会議にだけある赤い付箋' }, 'empty', { kind: 'group', id: a.id });
  f.change('add', { text: '別の会議にだけある緑の付箋' }, 'empty', { kind: 'group', id: b.id });
  assert.equal((await f.raw(profile)).status, 200);
  const lease = await desktop.call<Lease>('bots.profilePanel.open', { groupMemory: { groupId: a.id } });
  assert.equal(new URL(lease.url).pathname, '/group-memory');
  assert.deepEqual(await (await memoryRequest(lease, '/api/conversation-memory')).json(),
    { id: a.id, name: a.title, group: true });
  const entries = await f.raw(lease, { entries: true });
  assert.equal(entries.status, 200);
  const { sections } = await entries.json() as {
    sections: { scope: string; notes: { text: string }[] }[];
  };
  assert.deepEqual(sections.map(({ scope, notes }) => [scope, notes.map(note => note.text)]),
    [['group', ['編集会議にだけある赤い付箋']]]);
  const page = await f.raw(lease, { language: 'ja' });
  const { pageContext } = await page.json() as { pageContext: string };
  assert.equal(page.status, 200);
  const url = new URL('/api/memory-history', lease.url);
  const history = await fetch(url, {
    method: 'POST', headers: { Origin: url.origin, 'X-Threadbear-Profile': lease.id, 'Content-Type': 'application/json' },
    body: JSON.stringify({ language: 'ja', pageContext }),
  });
  assert.equal(history.status, 200);
  const { rows } = await history.json() as { rows: { scope: string; text: string }[] };
  assert.deepEqual(rows.map(({ scope, text }) => [scope, text]), [['group', '編集会議にだけある赤い付箋']]);
  const summary = await f.read(lease, { language: 'ja', summarize: true });
  assert.equal(summary.summarizing, true);
  const { prompt, reply } = f.pending(0);
  assert.match(prompt, /編集会議にだけある赤い付箋/);
  assert.doesNotMatch(prompt, /個別Botにだけある|別の会議にだけある/);
  reply.resolve({ ok: true, text: '## 覚書\n編集会議の赤い付箋。' });
  await tick();
  assert.equal((await f.read(lease, { language: 'ja' })).summary?.text, '## 覚書\n編集会議の赤い付箋。');
  await unrelated.call('bots.profilePanel.close', { id: lease.id });
  assert.equal((await f.raw(lease)).status, 200);
  await desktop.call('bots.profilePanel.close', { id: lease.id });
  assert.equal((await f.raw(lease)).status, 403);
  assert.equal((await f.raw(profile)).status, 200);

  const outsider = f.repo.create({ name: 'Not a member' });
  await assert.rejects(desktop.call('bots.profilePanel.open', {
    groupMemory: { groupId: a.id, memberBotId: outsider.id },
  }));
  const member = await desktop.call<Lease>('bots.profilePanel.open', {
    groupMemory: { groupId: a.id, memberBotId: f.writer.id },
  });
  const memberEntries = await f.raw(member, { entries: true });
  assert.equal(memberEntries.status, 200);
  const memberText = await memberEntries.text();
  assert.match(memberText, /個別Botにだけある青い付箋/);
  assert.doesNotMatch(memberText, /会議にだけある/);
  f.runtime.groups().archive(a.id, a.revision);
  assert.equal((await f.raw(member)).status, 403, 'an archived Group can no longer open a member’s memory');
});

test('a failed conversation opening leaves the previous pane usable until a replacement is ready', async t => {
  const { ProfilePanelServer } = await import('../../../src/bots/profile-panel.ts');
  const server = new ProfilePanelServer({ read: () => undefined, countMemory: () => 0,
    update: () => assert.fail('conversation memory does not edit profiles') });
  t.after(() => server.dispose());
  const notices: { id: string }[] = [];
  const connection = { owner: Symbol(), closed: (notice: { id: string }) => notices.push(notice) };
  const describe = () => ({ id: 'first', name: 'Saved memory' });
  const unused = () => assert.fail('the test only loads the Memory owner');
  const owner = (lease: Lease) => fetch(new URL('/api/conversation-memory', lease.url), {
    headers: { 'X-Threadbear-Profile': lease.id },
  });
  const first = await server.openConversationMemory('/bot-memory', connection, () => true, describe, unused);
  let lookups = 0;
  const goneByResponse = () => (++lookups === 1 ? { id: 'gone', name: 'Unavailable' } : undefined);
  await assert.rejects(server.openConversationMemory('/bot-memory', connection, () => true, goneByResponse, unused),
    /cannot be opened/);
  assert.equal(lookups, 2);
  assert.deepEqual(await (await owner(first)).json(), describe());
  assert.deepEqual(notices, []);
  const next = await server.openConversationMemory('/group-memory', connection, () => true,
    () => ({ id: 'second', name: 'New memory', group: true }), unused);
  assert.equal((await owner(first)).status, 403);
  assert.deepEqual(notices, [{ id: first.id }]);
  assert.equal((await owner(next)).status, 200);
});

test('a Group without a keeper still serves its entries and reports that questions are unavailable', async t => {
  const f = fixture(t);
  const session = await conversationMemoryClient(t, f);
  const group = f.runtime.groups().create({ title: '編集会議', teamId: f.repo.teamIdForBot(f.writer.id),
    adminId: f.writer.id, memberIds: [f.writer.id] });
  f.change('add', { text: '残っている覚書' }, 'empty', { kind: 'group', id: group.id });
  const { revision } = f.repo.get(f.writer.id);
  f.runtime.methods['bots.archive']({ botId: f.writer.id, expectedRevision: revision });
  const lease = await session.desktop.call<Lease>('bots.profilePanel.open', { groupMemory: { groupId: group.id } });
  const entries = await f.raw(lease, { entries: true, summarize: true });
  assert.equal(entries.status, 200);
  const view = await entries.json() as { entries: unknown[]; canSummarize: boolean; summary: unknown; summarizing: boolean };
  assert.equal(view.entries.length, 1);
  assert.deepEqual([view.canSummarize, view.summary, view.summarizing], [false, null, false]);
  const url = new URL('/api/memory-question', lease.url);
  const reply = await fetch(url, { method: 'POST',
    headers: { Origin: url.origin, 'X-Threadbear-Profile': lease.id, 'Content-Type': 'application/json' },
    body: JSON.stringify({ language: 'ja', text: '覚書の内容は？', operationId: randomUUID() }) });
  assert.equal(reply.status, 409);
  assert.match(await reply.text(), /unavailable/);
  assert.equal(f.calls.length, 0);
});

test('a newly archived Group revokes its conversation lease and closes the owner view once', async t => {
  const f = fixture(t);
  const { desktop, connect } = await conversationMemoryClient(t, f);
  const other = await connect();
  const group = f.runtime.groups().create({
    title: 'Editorial', teamId: f.repo.teamIdForBot(f.writer.id), memberIds: [f.writer.id], adminId: f.writer.id,
  });
  const lease = await desktop.call<Lease>('bots.profilePanel.open', { groupMemory: { groupId: group.id } });
  const unrelated = await other.call<Lease>('bots.profilePanel.open', { groupMemory: { groupId: group.id } });
  const notices: unknown[] = [];
  const unrelatedNotices: unknown[] = [];
  desktop.onNotification((method, params) => { if (method === 'bots.profilePanel.memoryClosed') notices.push(params); });
  other.onNotification((method, params) => { if (method === 'bots.profilePanel.memoryClosed') unrelatedNotices.push(params); });
  assert.equal((await f.raw(lease)).status, 200);
  f.runtime.groups().archive(group.id, group.revision);
  assert.equal((await f.raw(lease)).status, 403);
  assert.equal((await f.raw(lease)).status, 403);
  await desktop.call('bots.status', {});
  await other.call('bots.status', {});
  assert.deepEqual(notices, [{ id: lease.id }]);
  assert.deepEqual(unrelatedNotices, []);
  assert.equal((await f.raw(unrelated)).status, 403);
});

test('an expired conversation lease closes its view on revalidation without reading memory', async t => {
  const { ProfilePanelServer } = await import('../../../src/bots/profile-panel.ts');
  let now = Date.now();
  const closed: unknown[] = [];
  const server = new ProfilePanelServer({
    read: () => undefined, countMemory: () => 0, update: () => assert.fail('No profile is open'),
    now: () => now,
  });
  t.after(async () => { await server.dispose(); });
  const lease = await server.openConversationMemory('/bot-memory',
    { owner: Symbol(), closed: payload => closed.push(payload) }, () => true,
    () => ({ id: 'fixture', name: 'Editor' }), () => assert.fail('A metadata request must not read notes'));
  assert.equal((await memoryRequest(lease, '/api/conversation-memory')).status, 200);
  now += 24 * 60 * 60 * 1000;
  assert.equal((await memoryRequest(lease, '/api/conversation-memory')).status, 403);
  assert.equal((await memoryRequest(lease, '/api/conversation-memory')).status, 403);
  assert.deepEqual(closed, [{ id: lease.id }]);
});

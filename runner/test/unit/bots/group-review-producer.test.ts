import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotGroups } from '../../../src/bots/groups.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { ReviewCheckpoints, groupReviewCheckpointName, groupReviewInputHash } from '../../../src/bots/review-checkpoints.ts';
import { BotReviews, type BotReviewOptions } from '../../../src/bots/reviews.ts';
import { ScopedMemory } from '../../../src/bots/scoped-memory.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

for (const manual of [false, true]) test(manual
  ? 'a current owner can replace an unreadable first window without trusting the missing reply'
  : 'Group review opens its exact settled first window before the model and retries that window after restart and new posts', async t => {
  const home = tmpDir();
  const root = join(home, 'bots');
  const checkpoints = new ReviewCheckpoints(join(root, 'reviews'));
  let groups: BotGroups;
  const h = makeHarness(home, {}, {
    botContext: rec => { groups.threads.check(rec); return 'Fixture Group'; },
    botGroupQueue: (id, ref) => groups.queue(id, ref),
  });
  t.after(() => h.runner.shutdown());
  const repo = new BotRepository(root, 'runner');
  const keeper = repo.create({ name: 'Keeper' });
  repo.setModelBinding(keeper.id, keeper.revision, { provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  repo.setAutomation(keeper.id, repo.get(keeper.id).revision, 'reviewEnabled', true, randomUUID());
  const restore = () => new BotGroups({ runner: h.runner, owns: () => true, store: new GroupStore(root, repo, () => {}) });
  groups = restore();
  const group = groups.create({ title: 'Desk', adminId: keeper.id, memberIds: [keeper.id], teamId: repo.workspaceId() });
  const scoped = new ScopedMemory({ root, repo, group: id => {
    const row = groups.store.get(id).group;
    return { id: row.id, name: row.title, memberIds: row.memberIds, archived: Boolean(row.archivedAt) };
  } });
  const post = async (text: string) => {
    const receipt = groups.post(group.id, randomUUID(), text);
    await tick();
    const model = h.adapter.last;
    model.init();
    model.text('answer', `Reply to ${text}`);
    model.result();
    await tick();
    groups.recover();
    assert.equal(groups.read(group.id).round?.status, 'done');
    return receipt;
  };
  await post('背景の投稿');
  await post('一つ目の決定');
  const secondOwner = await post('二つ目の決定');
  const original = await post('三つ目の決定');
  const settled = groups.reviewInput(group.id, undefined, String)!;
  assert.equal(settled.input.fresh.length, 6);
  assert.equal(settled.input.earlier.length, 2);
  const file = join(root, 'reviews', groupReviewCheckpointName(group.id));
  let protectCount = 0;
  const service = (ask: NonNullable<BotReviewOptions['askers']['claude']>) => new BotReviews({ root, repo, runner: h.runner,
    enabled: () => true, redact: String, askers: { claude: ask },
    group: { read: (id, since) => groups.reviewInput(id, since, String), memory: scoped, writable: () => true,
      protect: () => { protectCount++; return true; },
      apply: () => assert.fail('an empty answer must not write a note') } });
  let firstPrompt = '';
  const first = service(async ({ prompt }) => {
    firstPrompt = prompt;
    assert.equal(protectCount, 1, 'the first model sees a protected window');
    const raw = readFileSync(file, 'utf8');
    const saved = checkpoints.groupCheckpoint(group.id);
    assert.equal(saved.cursor, 0, 'the attempt is not a reviewed page yet');
    assert.deepEqual(saved.batches, []);
    assert.deepEqual(saved.firstWindow, {
      since: settled.input.initialSince, first: settled.input.fresh[0].seq, through: settled.input.through,
      settledThrough: settled.settledThrough, more: settled.input.more, post: { id: original.eventId, seq: original.seq },
      inputHash: groupReviewInputHash(settled.input), ownerTextHash: saved.firstWindow?.ownerTextHash,
    });
    assert.match(saved.firstWindow!.ownerTextHash, /^[a-f0-9]{64}$/);
    assert.doesNotMatch(raw, /決定|Desk|Keeper|Reply to/);
    assert.match(prompt, /一つ目の決定/);
    throw new Error('fixture transport failure');
  });
  await assert.rejects(first.reviewGroup(group.id), /fixture transport failure/);
  const pending = readFileSync(file, 'utf8');
  groups = restore();
  for (let i = 1; i <= 4; i++) await post(`新着の投稿 ${i}`);
  assert.ok(groups.reviewInput(group.id, undefined, String)!.input.fresh[0].seq > original.seq);
  let retries = 0;
  const next = service(async ({ prompt }) => {
    retries++;
    assert.equal(prompt, firstPrompt, 'the retry reads the same fitted lines and numbered context');
    assert.equal(readFileSync(file, 'utf8'), pending, 'the newer settled round did not replace the first window');
    if (retries === 1) {
      groups.store.freeze(group.id, h.runner.isoNow());
      groups.resume(group.id);
    }
    return { ok: true, text: '{"changes":[]}' };
  });
  const threadId = groups.read(group.id).threads[keeper.id].threadId;
  const thread = h.runner.threads.get(threadId)!;
  const originalReply = h.events(threadId).find(row => row.type === 'assistant.text' && row.text === 'Reply to 三つ目の決定')!;
  thread.rec.withheldSeqs = [originalReply.seq];
  h.runner.store.save(thread.rec);
  await next.reviewGroup(group.id);
  assert.equal(retries, 0, 'a missing linked reply is not reconstructed from previews or substituted with newer history');
  assert.equal(readFileSync(file, 'utf8'), pending);
  if (manual) {
    const request = checkpoints.groupCheckpoint(group.id).firstWindow!;
    let active = true;
    let asks = 0;
    const replacement = service(async ({ prompt }) => {
      asks++;
      assert.match(prompt, /User: 一つ目の決定/);
      assert.match(prompt, /User: 二つ目の決定/);
      assert.match(prompt, /User: 三つ目の決定/);
      assert.doesNotMatch(prompt, /User: 新着の投稿 1/, 'the explicit retry covers only the previously reserved page');
      assert.doesNotMatch(prompt, /Reply to 三つ目の決定|\[preview\]/);
      if (asks === 1) active = false;
      return { ok: true, text: '{"changes":[]}' };
    });
    const retry = { window: request, revision: group.revision, current: () => active };
    const ledger = join(root, 'groups', group.id + '.jsonl');
    const complete = readFileSync(ledger, 'utf8');
    const withoutPost = complete.split('\n').filter(line => !line || JSON.parse(line).id !== secondOwner.eventId).join('\n');
    assert.notEqual(withoutPost, complete);
    writeFileSync(ledger, withoutPost);
    groups = restore();
    assert.equal(replacement.groupFirstWindowRetry(group.id), undefined, 'a missing ledger row cannot be silently skipped');
    await replacement.reviewGroup(group.id, retry);
    assert.equal(asks, 0);
    writeFileSync(ledger, complete);
    groups = restore();
    await replacement.reviewGroup(group.id, retry);
    assert.equal(asks, 1);
    assert.equal(readFileSync(file, 'utf8'), pending, 'closing the selected lease leaves the original reservation');
    active = true;
    assert.equal(await replacement.reviewGroup(group.id, retry), true, 'retain the newer posts for the queue');
    assert.equal(asks, 2);
    const saved = checkpoints.groupCheckpoint(group.id);
    assert.equal(saved.firstWindow, undefined);
    assert.ok(saved.cursor >= original.seq && saved.cursor <= request.through);
    await replacement.reviewGroup(group.id, retry);
    assert.equal(asks, 2, 'an old retry request cannot run against a settled page');
    return;
  }
  thread.rec.withheldSeqs = [];
  h.runner.store.save(thread.rec);
  await next.reviewGroup(group.id);
  assert.equal(readFileSync(file, 'utf8'), pending, 'even stop followed by resume invalidates the in-flight response');
  assert.equal(protectCount, 1, 'discarding a stale answer does not perform a write');
  assert.equal(await next.reviewGroup(group.id), true, 'settling the pinned page queues posts received after the first attempt');
  assert.equal(retries, 2, 'a later explicit review can retry the same window');
  const saved = checkpoints.groupCheckpoint(group.id);
  assert.equal(saved.firstWindow, undefined);
  assert.equal(saved.cursor, settled.input.through);
  assert.deepEqual(saved.batches[0].source.post, { id: original.eventId, seq: original.seq });
  assert.equal(saved.batches[0].source.settledThrough, settled.settledThrough, 'the receipt identifies the originally settled range');
  assert.equal(protectCount, 3, 'the reserved page, result and completion each have format protection');
  let later = 0;
  const nextPage = service(async ({ prompt }) => {
    later++;
    const fresh = prompt.split('oldest first').at(-1);
    assert.match(fresh!, /新着の投稿 1/);
    assert.doesNotMatch(fresh!, /三つ目の決定/);
    return { ok: true, text: '{"changes":[]}' };
  });
  assert.equal(await nextPage.reviewGroup(group.id), false);
  assert.equal(later, 1, 'the newer posts were reviewed exactly once');
  assert.equal(checkpoints.groupCheckpoint(group.id).cursor, groups.reviewInput(group.id, settled.input.through, String)!.input.through);
});

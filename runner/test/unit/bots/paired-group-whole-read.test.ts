import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotRepository } from '../../../src/bots/repository.ts';
import { BotRuntime } from '../../../src/bots/runtime.ts';
import { Scrubber } from '../../../src/scrub.ts';
import { makeHarness, tick, tmpDir } from '../../helpers/fakes.ts';

test('the local paired reader verifies the exact selected reply, scrubs it, and never labels a cut as whole', async t => {
  const home = realpathSync.native(tmpDir());
  process.connected ??= false;
  process.send ??= () => false;
  t.mock.property(process, 'connected', true);
  t.mock.property(process, 'send', () => false);
  t.mock.property(process, 'env', { ...process.env, THREADBEAR_SUPERVISED: '1', THREADBEAR_BOT_FORMAT_GUARD: '1',
    THREADBEAR_BOT_FORMAT_HOME: home, THREADBEAR_BOT_FORMAT_GUARD_VERSION: '27' });
  const h = makeHarness(home, {}, {
    botContext: rec => runtime.context(rec),
    botGroupQueue: (id, ref) => runtime.groupQueue(id, ref),
    botGroupWorkFolder: rec => runtime.groupWorkFolder(rec),
  });
  let authorized = true;
  const open = () => new BotRuntime({ home, runner: () => h.runner, owner: () => 'owner',
    enabled: () => true, guarded: () => true, owns: () => authorized, canChangePrivacy: () => authorized });
  let runtime = open();
  t.after(() => h.runner.shutdown());
  const repo = new BotRepository(join(home, 'bots'), 'owner');
  const member = repo.create({ name: 'Editor' });
  repo.setModelBinding(member.id, member.revision, { provider: 'claude', accountId: 'claude-3', model: 'claude-sonnet-4-6' });
  const identity = repo.workspaceIdentity();
  const groups = runtime.groups();
  const group = groups.create({ title: 'Desk', teamId: identity.workspaceId, adminId: member.id, memberIds: [member.id] });
  groups.post(group.id, randomUUID(), 'Write the answer');
  await tick();
  const cli = h.adapter.last;
  cli.init();
  const whole = 'DEMOONLY ' + '原文'.repeat(1600) + ' verified ending.';
  cli.text('reply', whole);
  cli.result();
  await tick();
  groups.recover();
  const post = groups.store.get(group.id).events.find(event => event.kind === 'post')!;
  const result = groups.store.get(group.id).events.find(event => event.kind === 'result')!;
  const locator = { ...identity, runnerId: identity.ownerRunnerId, groupId: group.id };
  const scrubber = new Scrubber({ env: {}, folders: false });
  scrubber.known.add('DEMOONLY');
  const scrub = scrubber.stableText();
  assert.ok(scrub);
  const get = (scope = locator, selection = { id: result.id, seq: result.seq }, excluded = new Set<string>(), redact = scrub) =>
    runtime.readPairedGroupReply(scope, selection, redact, excluded);
  assert.equal(typeof result.text === 'string' && !result.text.includes('verified ending.'), true,
    'the saved preview is shorter than the source');
  assert.deepEqual(get(), { text: scrub.text(whole), whole: true });
  assert.doesNotMatch(get()?.text ?? '', /DEMOONLY/);
  assert.equal(get({ ...locator, epoch: locator.epoch + 1 }), undefined);
  assert.equal(get(locator, { id: result.id, seq: post.seq }), undefined);
  assert.equal(get(locator, { id: post.id, seq: post.seq }), undefined);
  assert.equal(get(locator, undefined, new Set([member.id])), undefined);
  assert.equal(get(locator, undefined, undefined, { ...scrub, text: () => '字'.repeat(24_000) }), undefined,
    'an oversized reply must not be silently clipped');
  scrubber.known.add('verified ending.');
  assert.equal(get(), undefined);
  const fresh = scrubber.stableText();
  assert.ok(fresh);
  assert.doesNotMatch(get(locator, undefined, undefined, fresh)?.text ?? whole, /verified ending/);
  // An older saved book may still list a Bot after its Team was changed.
  repo.createTeam('Different Team', [member.id], h.runner.isoNow());
  runtime = open();
  assert.equal(runtime.readPairedGroup(locator, fresh, new Set()), undefined);
  assert.equal(get(locator, undefined, undefined, fresh), undefined, 'a stale member link cannot supply a paired reply');
  authorized = false;
  assert.equal(get(), undefined);
});

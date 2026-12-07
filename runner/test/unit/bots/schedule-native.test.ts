// DS-Bot schedules.test.js owner/target, pause CAS and one-off cases,
// using the native Scheduler and Bot conversation records.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { backendCapabilitiesOf, ForkCapability } from '../../../src/backend-api.ts';
import { BotConversations } from '../../../src/bots/conversations.ts';
import { conversationSchedulePanel } from '../../../src/bots/conversation-schedule-panel.ts';
import { ProfilePanelServer } from '../../../src/bots/profile-panel.ts';
import { GroupStore } from '../../../src/bots/group-store.ts';
import { BotGroups } from '../../../src/bots/groups.ts';
import { BotRepository } from '../../../src/bots/repository.ts';
import { botConversationSchedules, botScheduleMethods } from '../../../src/bots/schedule-rpc.ts';
import { BotScheduleTargets } from '../../../src/bots/schedule-target.ts';
import { scheduleRouter } from '../../../src/handover.ts';
import { nullLogger } from '../../../src/log.ts';
import { scheduleAuthority } from '../../../src/schedule-authority.ts';
import type { Schedule } from '../../../src/protocol.ts';
import { toOwnedScheduleDoc } from '../../../src/sync.ts';
import { Scheduler } from '../../../src/schedules.ts';
import { makeHarness, tick } from '../../helpers/fakes.ts';

function setup(moving?: () => boolean, intervals?: { available: () => boolean; protect: (elapsed?: boolean) => void }) {
  let conversations: BotConversations;
  let groups: BotGroups;
  const h = makeHarness(undefined, {}, {
    botContext: rec => {
      if (rec.botLink?.groupId) { groups.threads.check(rec); return ''; }
      return conversations.context(rec);
    },
    botGroupQueue: (threadId, ref) => groups.queue(threadId, ref),
  });
  const root = join(h.home, 'bots');
  const repo = new BotRepository(root, 'runner');
  conversations = new BotConversations(h.runner, repo, root);
  const chief = repo.create({ name: 'Editor' });
  const writer = repo.create({ name: 'Writer' });
  groups = new BotGroups({ runner: h.runner, owns: () => true, store: new GroupStore(root, repo, () => {}) });
  const targets = new BotScheduleTargets({ runner: h.runner, repo, conversations, groups: () => groups });
  const scheduler = new Scheduler({
    runner: h.runner, home: h.home, clock: h.clock, log: nullLogger, zone: () => 'UTC',
    botSchedules: { targets: () => targets, protect: intervals?.protect ?? (() => {}), supportsIntervals: intervals?.available, moving },
  });
  scheduler.start();
  const future = new Date(h.clock.now() + 60_000).toISOString();
  return { h, chief, writer, repo, conversations, groups, targets, scheduler, future };
}

test('a workspace fence holds due Bot reservations until placement has reopened the workspace', async () => {
  let moving = false;
  const { h, chief, repo, scheduler, future } = setup(() => moving);
  const sc = await scheduler.create({ text: 'レビューをお願い', at: future, botTarget: { kind: 'newConversation', botId: chief.id } });
  assert.throws(() => scheduler.workspaceScheduleRevisions(), /all Bot reservations to sync/);
  moving = true;
  await assert.rejects(scheduler.runNow(sc.id, 'full', true), /workspace is moving/);
  h.clock.advance(120_000);
  await tick();
  assert.equal(scheduler.find(sc.id).lastRun, undefined);
  assert.equal(repo.conversations(chief.id).length, 0);
  moving = false;
  h.clock.advance(120_000);
  await tick();
  assert.equal(scheduler.find(sc.id).runs, 1);
  assert.equal(repo.conversations(chief.id).length, 1);
  h.clock.advance(120_000);
  await tick();
  assert.equal(scheduler.find(sc.id).runs, 1);
});

test('the schedule binds an authorized conversation and reuses the native fire receipt', async () => {
  const { h, chief, writer, repo, conversations, targets, future } = setup();
  const a = conversations.create(chief.id, 'a');
  const b = conversations.create(chief.id, 'b');
  const target = { kind: 'conversation' as const, botId: chief.id, conversationId: a.id, threadId: a.threadId };
  assert.throws(() => targets.verify({ ...target, botId: writer.id }), /does not belong/);
  const schedule = { id: '49bfa2f7-a7ba-40d9-af5b-b5f41a8e1994', botCeiling: 'full' as const };
  const when = Date.parse(future);
  const first = targets.deliver(target, schedule, 'same', '見出しを見直す', when);
  repo.update(chief.id, chief.revision, { role: 'Lead Editor' });
  const retry = targets.deliver(target, schedule, 'same', '見出しを見直す', when);
  assert.deepEqual(first, retry);
  assert.equal(first.threadId, a.threadId);
  assert.equal(h.store.load(b.threadId)?.queue.length, 0);
  await tick();
  assert.equal(h.adapter.sessions.length, 1);
});

test('the same fire uses one new conversation, preserving its model revision and cap', async () => {
  const { h, chief, repo, targets } = setup();
  const target = { kind: 'newConversation' as const, botId: chief.id };
  const schedule = { id: '49bfa2f7-a7ba-40d9-af5b-b5f41a8e1994', botCeiling: 'ask' as const };
  const a = targets.deliver(target, schedule, 'run-one', '下書き', h.clock.now());
  const b = targets.deliver(target, schedule, 'run-one', '下書き', h.clock.now());
  assert.deepEqual(a, b);
  assert.equal(a.settingsRevision, chief.revision);
  assert.equal(h.runner.get(a.threadId!).permissionMode, 'ask');
  await tick();
  repo.archive(chief.id, chief.revision, h.runner.isoNow());
  assert.throws(() => targets.deliver(target, schedule, 'run-two', '次の下書き', h.clock.now()), /unavailable/);
  assert.equal(repo.conversations(chief.id).length, 1);
});

test('a Group pause withdraws only that schedule’s pending post, using the saved revision', async () => {
  const { h, chief, repo, groups, scheduler, future } = setup();
  const group = groups.create({ title: 'Editorial', teamId: repo.workspaceId(), adminId: chief.id, memberIds: [chief.id] });
  await groups.stop(group.id);
  const input = { text: '次の記事を準備', title: 'Draft', cron: '* * * * *', botTarget: { kind: 'group' as const, groupId: group.id } };
  const first = await scheduler.create(input);
  const second = await scheduler.create(input);
  await scheduler.runNow(first.id, 'full', true);
  await scheduler.runNow(second.id, 'full', true);
  assert.equal(groups.read(group.id).queued, 2);
  const revision = scheduler.find(first.id).updatedAt;
  await scheduler.update({ scheduleId: first.id, paused: true, botEdit: { expectedUpdatedAt: revision } });
  assert.equal(groups.read(group.id).queued, 1);
  await assert.rejects(scheduler.update({ scheduleId: first.id, paused: false, botEdit: { expectedUpdatedAt: revision } }), /changed/);
  await scheduler.delete(second.id, undefined, {});
  assert.equal(groups.read(group.id).queued, 0);
  const last = await scheduler.create({ ...input, cron: undefined, at: future, paused: true });
  assert.equal(last.paused, true);
  h.clock.advance(120_000);
  await assert.rejects(scheduler.update({ scheduleId: last.id, paused: false, botEdit: { expectedUpdatedAt: last.updatedAt } }), /future/);
  await assert.rejects(scheduler.runNow(first.id), /Bot schedule/);
});

test('the normal agent Schedule tools cannot list or look up a protected Bot schedule', async () => {
  const { chief, conversations, scheduler, future } = setup();
  const chat = conversations.create(chief.id, 'private-schedule-text');
  const regular = await scheduler.create({ title: 'Ordinary', text: 'Check a normal thread', threadId: chat.threadId, at: future });
  const bot = await scheduler.create({
    title: 'Bot note', text: 'Only my Bot schedule editor needs this', at: future,
    botTarget: { kind: 'conversation', botId: chief.id, conversationId: chat.id, threadId: chat.threadId },
  });
  const control = scheduleRouter(scheduler, () => undefined);
  assert.deepEqual((await control.list()).map(row => row.id), [regular.id]);
  assert.equal((await control.find(regular.id.slice(0, 12))).id, regular.id);
  await assert.rejects(async () => control.find(bot.id), /No schedule/);
  assert.equal(scheduler.botScheduleList()[0]?.id, bot.id);
});

test('a Bot sees and edits only schedules for its own chat when the same Bot has another conversation', async () => {
  const { h, chief, conversations, scheduler, future } = setup();
  const a = conversations.create(chief.id, 'source');
  const b = conversations.create(chief.id, 'other-chat');
  const target = { kind: 'conversation' as const, botId: chief.id, conversationId: a.id, threadId: a.threadId };
  const external = await scheduler.create({ text: 'Unrelated draft', at: future,
    botTarget: { ...target, conversationId: b.id, threadId: b.threadId },
  });
  const control = botConversationSchedules(scheduler, () => ({ target, ceiling: 'ask' }));
  await assert.rejects(control.create({ threadId: b.threadId, text: 'Different conversation', at: future }), /own conversation/);
  const own = await control.create({ threadId: a.threadId, text: 'My reminder', at: future, ceiling: 'full' });
  assert.equal(own.threadId, a.threadId);
  assert.equal(own.botCeiling, 'ask');
  assert.deepEqual((await control.list()).map(row => row.id), [own.id]);
  await assert.rejects(async () => control.find(external.id), /No schedule/);
  await assert.rejects(control.delete(external.id), /No schedule/);
  const authority = scheduleAuthority(own, h.runner.get(a.threadId).permissionMode);
  const paused = await control.update({ scheduleId: own.id, paused: true, expectedAuthority: authority, botEdit: { expectedUpdatedAt: own.updatedAt } });
  assert.equal(paused.paused, true);
  await assert.rejects(control.delete(own.id, authority), /changed/);
  await assert.rejects(control.update({ scheduleId: own.id, paused: false, botEdit: { expectedUpdatedAt: own.updatedAt } }), /changed/);
  assert.equal(scheduler.find(external.id).paused, false);
});

test('the owner conversation panel can create, edit and pause a schedule for only the chosen Bot chat or Group', async t => {
  const { h, chief, repo, conversations, groups, scheduler, targets, future } = setup();
  const current = conversations.create(chief.id, 'current');
  const other = conversations.create(chief.id, 'other');
  const group = groups.create({ title: 'Editorial', teamId: repo.workspaceId(), adminId: chief.id, memberIds: [chief.id] });
  const server = new ProfilePanelServer({
    read: () => undefined, countMemory: () => 0, update: () => { throw new Error('Not used'); },
  });
  t.after(() => server.dispose());
  const open = async (target: Exclude<Parameters<typeof conversationSchedulePanel>[1], { kind: 'workspace' }>) => {
    const panel = conversationSchedulePanel(scheduler, target, () => {
      targets.verify(target);
      return { name: targets.label(target) };
    });
    const view = await server.openConversationSchedules({ owner: Symbol(), closed: () => {} }, () => true, panel);
    const page = new URL(view.url);
    assert.match(await (await fetch(page)).text(), /schedule\.css/);
    return async (body: unknown) => {
      const answer = await fetch(new URL('/api/conversation-schedules', page), {
        method: 'POST', headers: { Origin: page.origin, 'X-Threadbear-Profile': view.id, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: answer.status, body: await answer.json() as {
        schedule?: { id: string; title: string; paused: boolean; updatedAt: string; botTarget: object };
        schedules?: { id: string }[];
      } };
    };
  };
  const currentTarget = { kind: 'conversation' as const, botId: chief.id, conversationId: current.id, threadId: current.threadId };
  const currentCall = await open(currentTarget);
  const otherCall = await open({ ...currentTarget, conversationId: other.id, threadId: other.threadId });
  const groupCall = await open({ kind: 'group', groupId: group.id });
  const created = await currentCall({ action: 'create', title: 'Check headlines', text: 'Read the draft', cron: '30 11 * * *', timezone: 'Asia/Tokyo' });
  assert.equal(created.status, 200);
  const row = created.body.schedule!;
  assert.deepEqual(row.botTarget, currentTarget);
  const inGroup = await groupCall({ action: 'create', title: 'Group check', text: 'Review the Group draft', at: future });
  assert.equal(inGroup.status, 200);
  assert.deepEqual((await otherCall({ action: 'list' })).body.schedules, []);
  assert.deepEqual((await groupCall({ action: 'list' })).body.schedules?.map(item => item.id), [inGroup.body.schedule?.id]);
  assert.equal((await otherCall({ action: 'update', scheduleId: row.id, expectedUpdatedAt: row.updatedAt, paused: true })).status, 409);
  h.clock.advance(10);
  const edited = await currentCall({ action: 'update', scheduleId: row.id, expectedUpdatedAt: row.updatedAt, title: 'Revised', paused: true });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.schedule?.title, 'Revised');
  assert.equal(edited.body.schedule?.paused, true);
  assert.equal(scheduler.find(inGroup.body.schedule!.id).paused, false);
});

test('the workspace panel manages only local Bot schedules and creates from its current destinations', async () => {
  const { h, chief, writer, conversations, scheduler, future } = setup();
  const chat = conversations.create(chief.id, 'source');
  const ordinary = await scheduler.create({ title: 'Ordinary', text: 'Check a normal thread', threadId: chat.threadId, at: future });
  const destination = { kind: 'newConversation' as const, botId: chief.id };
  const panel = conversationSchedulePanel(scheduler, { kind: 'workspace' }, () => ({ name: 'Bot schedules' }), {
    catalog: () => ({ bots: [{ id: chief.id, name: chief.name }], rooms: [],
      targets: [{ id: chief.id, name: chief.name, botTarget: destination }] }),
    label: () => chief.name,
  });
  await assert.rejects(panel.run({ action: 'run', scheduleId: ordinary.id }), /No Bot schedule/);
  await assert.rejects(panel.run({ action: 'create', title: 'Other Bot', text: 'Do work', at: future,
    botTarget: { kind: 'newConversation', botId: writer.id } }), /Choose a Bot or Group/);
  const created = await panel.run({ action: 'create', title: 'Check in', text: 'Read the draft', at: future,
    botTarget: destination }) as { schedule: { id: string; updatedAt: string } };
  const view = await panel.run({ action: 'list' }) as { schedules: { id: string }[] };
  assert.deepEqual(view.schedules.map(row => row.id), [created.schedule.id]);
  h.clock.advance(10);
  await panel.run({ action: 'update', scheduleId: created.schedule.id, expectedUpdatedAt: created.schedule.updatedAt, paused: true });
  assert.equal(scheduler.find(created.schedule.id).paused, true);
  await assert.rejects(panel.run({ action: 'delete', scheduleId: ordinary.id, expectedUpdatedAt: ordinary.updatedAt }), /No Bot schedule/);
  assert.equal(scheduler.find(ordinary.id).paused, false);
});

test('the workspace panel opens an initial edit only for the exact conversation schedule', async () => {
  const { chief, conversations, scheduler, future } = setup();
  const chat = conversations.create(chief.id, 'linked');
  const other = conversations.create(chief.id, 'other');
  const target = { kind: 'conversation' as const, botId: chief.id, conversationId: chat.id, threadId: chat.threadId };
  const row = await scheduler.create({ title: 'Linked edit', text: 'Read the draft', at: future, botTarget: target });
  const workspace = {
    catalog: () => ({ bots: [{ id: chief.id, name: chief.name }], rooms: [], targets: [] }),
    label: () => chief.name,
  };
  const subject = () => ({ name: 'Bot schedules' });
  const panel = conversationSchedulePanel(scheduler, { kind: 'workspace', editSchedule: { scheduleId: row.id, ...target } }, subject, workspace);
  const view = await panel.run({ action: 'list' }) as { editSchedule?: { id: string; botTarget: object } | null };
  assert.equal(view.editSchedule?.id, row.id);
  assert.deepEqual(view.editSchedule?.botTarget, target);
  for (const editSchedule of [
    { scheduleId: row.id, ...target, threadId: other.threadId },
    { scheduleId: row.id, ...target, conversationId: other.id },
    { scheduleId: '00000000-0000-4000-8000-000000000000', ...target },
  ]) {
    assert.throws(() => conversationSchedulePanel(scheduler, { kind: 'workspace', editSchedule }, subject, workspace), /No Bot schedule/);
  }
});

test('an elapsed Bot schedule protects storage before writing and preserves its first slot', async () => {
  let supported = false;
  const protectedModes: (boolean | undefined)[] = [];
  const { h, chief, scheduler, repo } = setup(undefined, {
    available: () => supported, protect: elapsed => protectedModes.push(elapsed),
  });
  const when = { kind: 'every' as const, everySeconds: 420 };
  const botTarget = { kind: 'newConversation' as const, botId: chief.id };
  assert.equal(scheduler.elapsedSchedulesAvailable(), false);
  await assert.rejects(scheduler.create({ text: 'Review the draft', botTarget, botTiming: when }), /unavailable/);
  assert.deepEqual(protectedModes, []);
  supported = true;
  h.clock.advance(17_250);
  const beginning = h.clock.now();
  const at = (offset: number) => new Date(beginning + offset).toISOString();
  const row = await scheduler.create({ text: 'Review the draft', botTarget, botTiming: when });
  assert.deepEqual(protectedModes, [true]);
  assert.deepEqual(row.botTiming, { ...when, firstRunAt: at(420_000) });
  assert.equal(row.nextRunAt, at(420_000));
  const stored = JSON.parse(readFileSync(join(h.home, 'schedules.json'), 'utf8')) as { schedules: Schedule[] };
  assert.deepEqual(stored.schedules[0]?.botTiming, row.botTiming);
  assert.equal(stored.schedules[0]?.cron, undefined);
  h.clock.advance(420_000);
  await tick();
  assert.equal(scheduler.find(row.id).runs, 1);
  assert.equal(repo.conversations(chief.id).length, 1);
  assert.equal(scheduler.find(row.id).nextRunAt, at(840_000));
  const update = (fields: Pick<Parameters<Scheduler['update']>[0], 'title' | 'paused' | 'botTiming' | 'cron'>) => scheduler.update({ scheduleId: row.id, ...fields, botEdit: { expectedUpdatedAt: scheduler.find(row.id).updatedAt } });
  assert.equal((await update({ paused: true })).nextRunAt, undefined);
  h.clock.advance(421_000);
  const resumed = await update({ paused: false, title: 'Revised' });
  assert.equal(resumed.nextRunAt, at(1_260_000));
  assert.deepEqual(resumed.botTiming, row.botTiming);
  const edited = await update({ botTiming: { kind: 'every', everySeconds: 660 } });
  assert.equal(edited.nextRunAt, at(1_501_000));
  assert.equal(edited.botTiming?.firstRunAt, edited.nextRunAt);
  const clock = await update({ cron: '30 11 * * *' });
  assert.equal(clock.botTiming, undefined);
  assert.equal(clock.cron, '30 11 * * *');
  await scheduler.delete(row.id, undefined, { expectedUpdatedAt: clock.updatedAt });
  assert.deepEqual(scheduler.botScheduleList(), []);
});

test('the backend projection keeps elapsed timing only when it supports the full rule', async () => {
  const { chief, scheduler } = setup(undefined, { available: () => true, protect: () => {} });
  const row = await scheduler.create({ text: 'Review the draft', botTiming: { kind: 'every', everySeconds: 60 },
    botTarget: { kind: 'newConversation', botId: chief.id } });
  const stored = { ...row, runnerId: 'runner' };
  const targetsOnly = backendCapabilitiesOf({ forkCapabilities: [ForkCapability.botScheduleTargets] });
  const targetsAndIntervals = backendCapabilitiesOf({ forkCapabilities: [ForkCapability.botScheduleTargets, ForkCapability.botScheduleIntervals] });
  assert.throws(() => toOwnedScheduleDoc(stored, 135), /cannot store Bot schedule targets/);
  assert.throws(() => toOwnedScheduleDoc(stored, targetsOnly), /cannot store elapsed/);
  assert.deepEqual(toOwnedScheduleDoc(stored, targetsAndIntervals).botTiming, row.botTiming);
});

test('refusing to protect the data leaves elapsed reservations unsaved', async () => {
  const { chief, scheduler } = setup(undefined, { available: () => true, protect: () => { throw new Error('wait for ownership'); } });
  await assert.rejects(scheduler.create({ text: 'Review the draft', botTiming: { kind: 'every', everySeconds: 420 },
    botTarget: { kind: 'newConversation', botId: chief.id } }), /wait for ownership/);
  assert.deepEqual(scheduler.botScheduleList(), []);
});

test('a desktop editor that only knows clock times cannot accidentally replace an interval', async () => {
  const { chief, scheduler, targets, future } = setup(undefined, { available: () => true, protect: () => {} });
  const row = await scheduler.create({ text: 'Review the draft', botTiming: { kind: 'every', everySeconds: 420 },
    botTarget: { kind: 'newConversation', botId: chief.id } });
  const update = botScheduleMethods(scheduler, () => true, () => targets)['bots.schedules.update']!;
  const request = { scheduleId: row.id, expectedUpdatedAt: row.updatedAt };
  await assert.rejects(async () => update({ ...request, at: future }), /Open the Bot schedule panel/);
  assert.deepEqual(scheduler.find(row.id).botTiming, row.botTiming);
  await update({ ...request, paused: true });
  assert.equal(scheduler.find(row.id).paused, true);
});

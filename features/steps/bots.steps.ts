import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Given, Then, When } from '@cucumber/cucumber';
import { GpuiDriver } from '../support/gpui.ts';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';
import { BOT_CHIEF_FIXTURE_REPLY, BOT_CHIEF_FIXTURE_REQUEST, BOT_CHIEF_GROUP_ACTIONS, BOT_CHIEF_GROUP_POST, BOT_CHIEF_GROUP_TODO, BOT_FIXTURE_REPLY, BOT_GROUP_FIXTURE_NOTE, BOT_GROUP_FIXTURE_UPDATE, BOT_GROUP_TASK_FIXTURE_BRIEF, BOT_GROUP_TASK_FIXTURE_TITLE } from '../../runner/test/helpers/managed-runner.ts';
import type { Team } from '../../runner/src/bots/team-state.ts';
import type { PersistedEvent } from '../../runner/src/protocol.ts';
import { tempFolder } from '../support/temp.ts';

type BotWorld = ThreadbearWorld & { firstBotThread?: string; secondBotThread?: string; requestSource?: string; attachment?: string; attachmentEvents?: unknown[]; profileUrl?: string; libraryPhoto?: string; quietBot?: string; heldQuiet?: Awaited<ReturnType<GpuiDriver['holdManagedBotReply']>> };
type ExecutionWorld = BotWorld & { workFolder?: string };
type CreationWorld = BotWorld & {
  createdBot?: { botId: string; threadId: string; conversationId: string };
  recordedAvatar?: { name: string; color?: string; avatar?: { shape?: string; image?: string } };
};
type WorkspaceWorld = BotWorld & { chiefThread?: string; writerThread?: string; soloThread?: string; chiefDraft?: string };
type ChiefWorld = WorkspaceWorld & { chiefRequestThread?: string; chiefTurn?: string };

async function chiefBots(driver: GpuiDriver) {
  const { bots } = await driver.withManagedRunner(client => client.call<{ bots: { id: string; name: string }[] }>('bots.list', {}));
  return bots;
}


When('I open a quiet Bot conversation', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const ready = await this.app.withManagedRunner(async client => {
    const { bot } = await client.call<{ bot: { id: string } }>('bots.create', { name: 'Quiet editor' });
    const { conversation } = await client.call<{ conversation: { threadId: string } }>('bots.conversations.create', { botId: bot.id, operationId: 'quiet-sidebar' });
    return { botId: bot.id, threadId: conversation.threadId };
  });
  this.quietBot = ready.botId;
  this.firstBotThread = ready.threadId;
});

When('the quiet Bot conversation starts a held reply', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.firstBotThread);
  this.heldQuiet = await this.app.holdManagedBotReply();
  const threadId = this.firstBotThread;
  await this.app.withManagedRunner(async client => {
    const running = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The quiet Bot turn did not start')), 10_000);
      client.onNotification((method, params: { thread?: { id?: string; status?: string } }) => {
        if (method === 'thread.updated' && params.thread?.id === threadId && ['starting', 'running'].includes(params.thread.status ?? '')) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    await client.call('threads.send', { threadId, text: 'A quiet reply for the sidebar' });
    await running;
  });
  await this.heldQuiet.wait();
  await new Promise(resolve => setTimeout(resolve, 300));
});

When('the held quiet Bot reply finishes', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.firstBotThread && this.heldQuiet);
  this.heldQuiet.release();
  const threadId = this.firstBotThread;
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const { threads } = await client.call<{ threads: { status: string }[] }>('threads.list', { ids: [threadId] });
      if (threads[0]?.status === 'idle') {
        const { events } = await client.call<{ events: unknown[] }>('threads.events', { threadId });
        if (JSON.stringify(events).includes(BOT_FIXTURE_REPLY.slice(0, 20))) return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The quiet Bot conversation did not finish its fixture reply.');
  });
  // The same fixture gate is reused for the actionable task below; clear the
  // quiet turn's release files so that task really waits for its approval.
  const home = this.app.dataFolder();
  assert.ok(home);
  rmSync(path.join(home, 'allow-bot-reply'), { force: true });
  rmSync(path.join(home, 'allow-bot-reply.waiting'), { force: true });
});

Then("the current Bot conversation isn't in the person-facing sections", async function (this: BotWorld) {
  assert.ok(this.firstBotThread);
  const id = this.firstBotThread;
  await this.until('the quiet Bot conversation stays out of the person-facing sections', d =>
    !d.sidebar.loading && d.sidebar.sections.every(section => !['Starred', 'Inbox', 'Running'].includes(section.name) || section.threads.every(thread => thread.id !== id)));
});

When('a background task in the current Bot conversation asks before continuing', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.firstBotThread);
  const brief = 'Check the heading before continuing.';
  this.heldTask = await this.app.holdManagedBotReply(brief, true);
  const { task } = await this.app.withManagedRunner(async client => {
    await client.call('threads.update', { threadId: this.firstBotThread, permissionMode: 'ask' });
    return client.call<{ task: { id: string; threadId: string } }>(
      'bots.tasks.start', { threadId: this.firstBotThread, title: 'Check the heading', brief, operationId: 'sidebar-actionable-task' });
  });
  this.taskBot = this.quietBot;
  this.taskOrigin = this.firstBotThread;
  this.taskId = task.id;
  this.taskThread = task.threadId;
});

Then('the current Bot task is the actionable row in the Inbox', async function (this: TaskWorld) {
  assert.ok(this.taskThread);
  const id = this.taskThread;
  await this.until('the actionable Bot task borrows the Inbox', d =>
    d.sidebar.sections.some(section => section.name === 'Inbox' && section.threads.some(thread => thread.id === id)));
});

When('I click the current Bot task row', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.taskThread);
  const id = this.taskThread;
  const { threads } = await this.app.withManagedRunner(client => client.call<{ threads: { title: string }[] }>('threads.list', { ids: [id] }));
  const title = threads[0]?.title;
  assert.ok(title, 'The Bot task thread has no sidebar title');
  await this.app.do({ cmd: 'click', tipPrefix: `${title}\n` });
  await this.until('the exact Bot task thread is open', d => d.selection?.id === id && d.transcript.state === 'loaded');
});

Then("the current Bot task isn't in the person-facing sections", async function (this: TaskWorld) {
  assert.ok(this.taskThread);
  const id = this.taskThread;
  await this.until('the answered Bot task leaves the person-facing sections', d =>
    !d.sidebar.loading && d.sidebar.sections.every(section => !['Starred', 'Inbox', 'Running'].includes(section.name) || section.threads.every(thread => thread.id !== id)));
});

When('the current Bot task finishes after its approval', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.heldTask && this.taskId && this.taskThread);
  await this.heldTask.wait();
  this.heldTask.release();
  const taskId = this.taskId;
  const threadId = this.taskThread;
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const { task } = await client.call<{ task: { state: { status: string } } }>('bots.tasks.read', { taskId });
      if (task.state.status === 'completed') {
        const { threads } = await client.call<{ threads: { status: string; archivedAt?: string }[] }>('threads.list', { ids: [threadId] });
        assert.equal(threads[0]?.status, 'idle');
        assert.equal(threads[0]?.archivedAt, undefined);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The approved Bot task did not complete.');
  });
});

When("I save the Chief's two allowed templates from Teams", async function (this: ChiefWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const app = this.app;
  const chief = (await chiefBots(app)).find(bot => bot.name === 'Chief');
  assert.ok(chief);
  const folder = realpathSync.native(tempFolder('chief-creation-work'));
  const grant = {
    createBot: { maxCreated: 2, templates: ['writer', 'coder'].map(role => ({
      id: role, role, instructions: `Work as the team's ${role}.`,
      accountId: 'claude-main', model: 'claude-haiku-5-5', folder, permissionCeiling: 'ask',
    })) },
    createGroup: { maxCreated: 1, memberBotIds: [chief.id], sameRequestTemplateIds: ['writer', 'coder'] },
  };
  await click(this, 'Edit grants for Chief');
  await app.do({ cmd: 'menu-key', key: 'a', modifiers: ['cmd'] });
  await app.do({ cmd: 'type', here: true, text: JSON.stringify(grant) });
  await click(this, 'Save');
  const deadline = Date.now() + 10_000;
  do {
    const { teams } = await app.withManagedRunner(client => client.call<{ teams: Team[] }>('bots.teams.list', {}));
    if (teams[0]?.grantByChief[chief.id]?.createGroup?.sameRequestTemplateIds?.join(',') === 'writer,coder') return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('Teams did not save the two grants for Chief.');
});

When('I ask this Chief to create Writer, Coder and Draft Desk', async function (this: ChiefWorld) {
  this.chiefRequestThread = await this.until('Chief in the ordinary workspace', dump =>
    dump.homePage === null && dump.transcript.state === 'loaded' && dump.selection?.id);
  assert.ok(this.app instanceof GpuiDriver && this.chiefRequestThread);
  const { threads } = await this.app.withManagedRunner(client => client.call<{ threads: { permissionMode: string }[] }>(
    'threads.list', { ids: [this.chiefRequestThread] }));
  assert.equal(threads[0]?.permissionMode, 'ask');
  await this.app.do({ cmd: 'type', here: true, text: BOT_CHIEF_FIXTURE_REQUEST });
  await this.app.do({ cmd: 'return' });
  this.chiefTurn = await this.until('the original Chief request', dump => dump.transcript.rows.find(row =>
    row.kind === 'user' && row.text.includes(BOT_CHIEF_FIXTURE_REQUEST))?.turn);
});

async function chiefRequestEvents(world: ChiefWorld) {
  assert.ok(world.app instanceof GpuiDriver && world.chiefRequestThread && world.chiefTurn);
  const { events } = await world.app.withManagedRunner(client =>
    client.call<{ events: PersistedEvent[] }>('threads.events', { threadId: world.chiefRequestThread }));
  return events.filter(event => event.turnId === world.chiefTurn);
}

type ChiefGroupWorld = ChiefWorld & { fixtureGroup?: { id: string; chiefId: string; writerId: string } };

Given('Chief has an owner grant for Draft Desk', async function (this: ChiefGroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  this.fixtureGroup = await this.app.withManagedRunner(async client => {
    const add = async (name: string) => (await client.call<{ bot: { id: string } }>('bots.create', { name })).bot.id;
    const chiefId = await add('Chief');
    const writerId = await add('Writer');
    const { team } = await client.call<{ team: Team }>('bots.teams.create', { title: 'Editorial', memberIds: [chiefId, writerId] });
    const { team: assigned } = await client.call<{ team: Team }>('bots.teams.setChief', {
      teamId: team.id, expectedRevision: team.revision, botId: chiefId, main: true,
    });
    const { group } = await client.call<{ group: { id: string } }>('bots.groups.create', {
      teamId: team.id, title: 'Draft Desk', memberIds: [chiefId, writerId], adminId: chiefId,
    });
    await client.call('bots.teams.setGrants', { teamId: team.id, expectedRevision: assigned.revision, botId: chiefId,
      grant: { updateGroup: { groupIds: [group.id] } } });
    await client.call('bots.conversations.create', { botId: chiefId, operationId: 'group-actions-chief-chat' });
    return { id: group.id, chiefId, writerId };
  });
});

When('I open the granted Chief conversation', async function (this: ChiefWorld) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, 'Chief');
});

When('I ask Chief to use {string} on Draft Desk and approve it', async function (this: ChiefGroupWorld, tool: keyof typeof BOT_CHIEF_GROUP_ACTIONS) {
  const action = BOT_CHIEF_GROUP_ACTIONS[tool];
  assert.ok(action && this.fixtureGroup);
  this.chiefRequestThread = await this.until('the Chief conversation', dump =>
    dump.homePage === null && dump.transcript.state === 'loaded' && dump.selection?.id);
  await this.app.do({ cmd: 'type', text: action.request });
  await this.until('the Group request is in the composer', dump => dump.composer.text === action.request);
  await this.app.do({ cmd: 'return' });
  this.chiefTurn = await this.until('the current Chief request', dump => dump.transcript.rows.find(row =>
    row.kind === 'user' && row.text.includes(action.request))?.turn);
  for (const exact of [false, true]) {
    const deadline = Date.now() + 15_000;
    let id: string | undefined;
    do {
      const cards = (await chiefRequestEvents(this)).filter(row => row.type === 'approval.requested')
        .filter(row => row.name === 'mcp__threadbear__' + tool && row.input.groupId === this.fixtureGroup?.id);
      if (cards.length >= (exact ? 2 : 1)) {
        const current = cards.at(-1);
        if (exact && current) {
          if (tool === 'post_to_group') assert.equal(current.input.text, BOT_CHIEF_GROUP_POST);
          if (tool === 'group_todo') assert.equal(current.input.text, BOT_CHIEF_GROUP_TODO);
          if (tool === 'delete_group') assert.match(current.title, /keep its history/);
        }
        id = current?.approvalId;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.ok(id, 'Expected the approval for ' + tool);
    await this.until('the matching Group action card is shown', dump =>
      dump.transcript.rows.some(row => row.id === 'ap:' + id && row.onScreen && (row.height ?? 0) > 0));
    await click(this, 'Allow');
  }
  await this.until('the Chief confirms the Group action', dump => {
    const error = dump.transcript.rows.find(row => row.kind === 'assistant' && row.text.includes('Chief fixture error:'));
    if (error) assert.fail(error.text);
    return dump.transcript.rows.some(row => row.kind === 'assistant' && row.text.includes(action.reply));
  });
});

Then("the Group shows Chief's post and the Writer's reply", async function (this: ChiefGroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.fixtureGroup);
  const deadline = Date.now() + 15_000;
  let observed = {};
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    const ready = await this.app.withManagedRunner(client => client.call<{
      round?: { status: string }; events: { kind: string; memberId?: string; authorName?: string; text?: string }[];
    }>('bots.groups.read', { groupId: this.fixtureGroup?.id }));
    const visiblePost = labels.some(row => row.label.includes(BOT_CHIEF_GROUP_POST));
    const visibleReply = labels.some(row => row.label.includes('日本語の見出し案。'));
    const savedPost = ready.events.some(row => row.kind === 'post' && row.memberId === this.fixtureGroup?.chiefId &&
      row.authorName === 'Chief' && row.text === BOT_CHIEF_GROUP_POST);
    const writerReplied = ready.events.some(row => row.kind === 'result' && row.memberId === this.fixtureGroup?.writerId);
    observed = { visiblePost, visibleReply, savedPost, writerReplied, status: ready.round?.status };
    if (visiblePost && visibleReply && savedPost && writerReplied && ready.round?.status === 'done') return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The Group did not display the authored post and save the member reply: ' + JSON.stringify(observed));
});

Then('Draft Desk is archived with its post and checklist intact', async function (this: ChiefGroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.fixtureGroup);
  const { group, events, todos } = await this.app.withManagedRunner(client => client.call<{
    group: { archivedAt?: string }; events: { memberId?: string; text?: string }[]; todos: { text: string }[];
  }>('bots.groups.read', { groupId: this.fixtureGroup?.id }));
  assert.ok(group.archivedAt);
  assert.ok(events.some(row => row.memberId === this.fixtureGroup?.chiefId && row.text === BOT_CHIEF_GROUP_POST));
  assert.deepEqual(todos.map(row => row.text), [BOT_CHIEF_GROUP_TODO]);
  await waitForRoster(this, 'Draft Desk', false);
});

When('I allow each of the three Chief creations once', async function (this: ChiefWorld) {
  for (const name of ['Writer', 'Coder', 'Draft Desk']) {
    const deadline = Date.now() + 10_000;
    let seen = false;
    do {
      const events = await chiefRequestEvents(this);
      seen = events.some(row => row.type === 'approval.requested' && (row.input.name === name || row.input.title === name));
      if (!seen) await new Promise(resolve => setTimeout(resolve, 100));
    } while (!seen && Date.now() < deadline);
    assert.ok(seen, `No native approval requested for ${name}`);
    await click(this, 'Allow');
  }
});

When('I decline the first Chief creation', async function (this: ChiefWorld) {
  await click(this, 'Deny');
});

Then('the Chief shows the three saved results', async function (this: ChiefWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.until('the Chief reply and three results are visible', dump =>
    dump.transcript.rows.some(row => row.text.includes(BOT_CHIEF_FIXTURE_REPLY)) &&
    dump.transcript.rows.filter(row => row.kind === 'botCreationResult').length === 3);
  const bots = await chiefBots(this.app);
  const { groups } = await this.app.withManagedRunner(client => client.call<{ groups: { id: string; title: string; memberIds: string[] }[] }>('bots.groups.list', {}));
  const ids = ['Chief', 'Writer', 'Coder'].map(name => bots.find(bot => bot.name === name)?.id);
  assert.equal(bots.length, 3);
  assert.deepEqual(groups.map(group => group.title), ['Draft Desk']);
  assert.deepEqual(groups[0].memberIds, ids);
  const events = await chiefRequestEvents(this);
  assert.deepEqual(events.filter(row => row.type === 'bot.creation.result').map(row => row.targetId), [...ids.slice(1), groups[0].id]);
  assert.equal(events.filter(row => row.type === 'approval.resolved' && row.decision === 'allow').length, 3);
  if (process.env.TB_CHIEF_RESULT_SHOT) await this.app.shot(process.env.TB_CHIEF_RESULT_SHOT);
});

Then('there is no saved Chief creation', async function (this: ChiefWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.until('the denied Chief call finishes', dump =>
    dump.transcript.rows.some(row => row.text.includes('Chief tool permission was refused')));
  const events = await chiefRequestEvents(this);
  assert.equal(events.filter(row => row.type === 'approval.resolved' && row.decision === 'deny').length, 1);
  assert.ok(events.every(row => row.type !== 'bot.creation.result'));
  assert.deepEqual((await chiefBots(this.app)).map(bot => bot.name), ['Chief']);
  const { groups } = await this.app.withManagedRunner(client => client.call<{ groups: unknown[] }>('bots.groups.list', {}));
  assert.deepEqual(groups, []);
});

When("I choose {string} in the Chief's results", async function (this: ChiefWorld, name: string) {
  const deadline = Date.now() + 10_000;
  do {
    const buttons = (await workspaceButtons(this)).filter(row => row.label === name).sort((a, b) => b.x - a.x);
    // The results button must be separate from the similarly named sidebar item.
    if (buttons.length >= 2 && buttons[0].x > buttons[1].x) {
      await this.app.do({ cmd: 'point', x: buttons[0].x, y: buttons[0].y });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`No separate creation result button for ${name}.`);
});

Then('a first conversation for {string} is open', async function (this: ChiefWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const bot = (await chiefBots(this.app)).find(row => row.name === name);
  assert.ok(bot);
  const { conversations } = await this.app.withManagedRunner(client =>
    client.call<{ conversations: { threadId: string }[] }>('bots.get', { botId: bot.id }));
  assert.equal(conversations.length, 1);
  await this.until(`the first ${name} conversation is open`, dump =>
    dump.transcript.state === 'loaded' && dump.transcript.threadId === conversations[0].threadId);
});

When('I remember the Chief conversation and its draft', async function (this: WorkspaceWorld) {
  this.chiefDraft = 'ここまで草稿';
  this.chiefThread = await this.until('the Chief draft', dump =>
    dump.composer.text === this.chiefDraft && dump.selection?.id);
});

When('I remember the Writer conversation', async function (this: WorkspaceWorld) {
  this.writerThread = await this.until('the Writer conversation', dump =>
    dump.transcript.state === 'loaded' && dump.selection?.id);
});

When('I remember the Solo conversation', async function (this: WorkspaceWorld) {
  this.soloThread = await this.until('the Solo conversation', dump =>
    dump.homePage === null && dump.transcript.state === 'loaded' && dump.selection?.id);
});

When('I choose {string} in the shared Bot list', async function (this: BotWorld, name: string) {
  await click(this, name);
});

When('I open the shared Bots list from the activity bar', async function (this: BotWorld) {
  await click(this, 'Bots: assistants with their own settings and notes');
});

Then('the same Chief conversation is open with its draft', async function (this: WorkspaceWorld) {
  assert.ok(this.chiefThread);
  await this.until('the original Chief conversation and draft', dump =>
    dump.homePage === null && dump.sidebar.mode === 'bots'
      && dump.selection?.id === this.chiefThread && dump.transcript.threadId === this.chiefThread
      && dump.transcript.state === 'loaded'
      && dump.composer.text === this.chiefDraft);
});

Then('the same Writer conversation is open', async function (this: WorkspaceWorld) {
  assert.ok(this.writerThread);
  await this.until('the original Writer conversation', dump =>
    dump.homePage === null && dump.sidebar.mode === 'bots'
      && dump.selection?.id === this.writerThread && dump.transcript.threadId === this.writerThread
      && dump.transcript.state === 'loaded');
});

type WorkspaceButton = { label: string; x: number; y: number; role: string | null };

async function workspaceButtons(world: BotWorld): Promise<WorkspaceButton[]> {
  const labels = JSON.parse(await world.app.do({ cmd: 'labels' })) as WorkspaceButton[];
  return labels.filter(row => row.role === 'Button');
}

When('I choose {string} from the roster row for {string}', async function (this: BotWorld, action: string, name: string) {
  await waitForRoster(this, name, true);
  const row = (await workspaceButtons(this)).find(button => button.label === name);
  assert.ok(row, `No roster row for ${name}`);
  await this.app.do({ cmd: 'click-at', x: row.x, y: row.y, right: true });
  await click(this, action);
});

async function waitForRoster(world: BotWorld, name: string, shown: boolean) {
  const deadline = Date.now() + 10_000;
  do {
    if ((await workspaceButtons(world)).some(row => row.label === name) === shown) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`The list should ${shown ? 'show' : 'hide'} ${name}`);
}

Then('the Runner has saved {string} as pinned', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const driver = this.app;
  const deadline = Date.now() + 10_000;
  do {
    const { bots } = await driver.withManagedRunner(client => client.call<{ bots: { name: string; pinned?: boolean }[] }>('bots.list', {}));
    if (bots.some(bot => bot.name === name && bot.pinned)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`The Runner did not pin ${name}`);
});

Then('the Bots list does not show {string}', async function (this: BotWorld, name: string) {
  await waitForRoster(this, name, false);
});

When('I show hidden Bots and Groups', async function (this: BotWorld) {
  await click(this, 'Show hidden Bots and Groups');
});

When('I search the Bots list for {string}', async function (this: BotWorld, term: string) {
  await click(this, 'Search Bots and Groups');
  await this.app.do({ cmd: 'type', here: true, text: term });
});

When('I open {string} from the roster search and close search', async function (this: BotWorld, name: string) {
  await click(this, name);
  await click(this, 'Close Bot search');
});

Then('the Runner has saved {string} as visible', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const driver = this.app;
  const deadline = Date.now() + 10_000;
  do {
    const { bots } = await driver.withManagedRunner(client => client.call<{ bots: { name: string; hidden?: boolean }[] }>('bots.list', {}));
    if (bots.some(bot => bot.name === name && bot.hidden === false)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`The Runner did not show ${name} again`);
});

Then('the Runner has saved Group {string} as visible', async function (this: BotWorld, title: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const driver = this.app;
  const deadline = Date.now() + 10_000;
  do {
    const { groups } = await driver.withManagedRunner(client => client.call<{ groups: { title: string; hidden?: boolean }[] }>('bots.groups.list', {}));
    if (groups.some(group => group.title === title && group.hidden === false)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`The Runner did not show the Group ${title} again`);
});

Then('the Bots list shows {string} and {string} again', async function (this: BotWorld, first: string, second: string) {
  await waitForRoster(this, first, true);
  await waitForRoster(this, second, true);
});

Then('the appointed Chief has its own card above {string}', async function (this: BotWorld, name: string) {
  const deadline = Date.now() + 5_000;
  do {
    const rows = await workspaceButtons(this);
    const chief = rows.find(row => row.label === 'Chief');
    const peer = rows.find(row => row.label === name);
    // A 103px Chief card gives it a larger center-to-center gap than two 44px roster rows.
    if (chief && peer && peer.y - chief.y >= 60) {
      const out = process.env.TB_WORKSPACE_SHOTS;
      if (out) {
        if ((await this.app.dump()).homePage === null) {
          await this.app.shot(`${out}/appointed-chief-conversation.png`);
        } else if (rows.some(row => row.label === 'Post to group')) {
          await this.app.shot(`${out}/appointed-chief-group.png`);
        }
      }
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The appointed Chief is still drawn as an ordinary Bot row');
});

Then('the shared Bot list shows {string} without {string}', async function (this: BotWorld, present: string, absent: string) {
  const rows = await workspaceButtons(this);
  assert.ok(rows.some(row => row.label === present), `Missing ${present}`);
  assert.ok(!rows.some(row => row.label === absent), `Unexpected ${absent}`);
  assert.ok(!rows.some(row => row.label === 'New group'), 'The Group management page is covering the conversation');
});

Then("the Group's composer is open", async function (this: BotWorld) {
  const deadline = Date.now() + 5_000;
  do {
    if ((await workspaceButtons(this)).some(row => row.label === 'Post to group')) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The Group composer did not open');
});

Then('the shared Bot list shows neither {string} nor {string}', async function (this: WorkspaceWorld, first: string, second: string) {
  assert.ok(this.soloThread);
  await this.until('the Solo conversation opens', dump =>
    dump.homePage === null && dump.transcript.state === 'loaded'
      && dump.selection?.id === this.soloThread && dump.transcript.threadId === this.soloThread);
  const rows = await workspaceButtons(this);
  assert.ok(!rows.some(row => row.label === first || row.label === second));
});

Then('the Bot conversation uses a compact composer and the right rail can open Highlights', async function (this: WorkspaceWorld) {
  const highlights = (dump: Awaited<ReturnType<typeof this.app.dump>>) =>
    dump.rails?.right.find(row => row.title === 'Highlights')?.active;
  await this.until('no initial empty Highlights pane', dump => highlights(dump) === false);
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
  assert.ok(labels.some(row => row.label === 'Conversation options'));
  const out = process.env.TB_WORKSPACE_SHOTS;
  if (out) await this.app.shot(`${out}/bot-draft.png`);
  await click(this, 'Highlights');
  await this.until('an explicitly opened Highlights pane with the draft', dump =>
    highlights(dump) === true && dump.composer.text === this.chiefDraft);
  await click(this, 'Highlights');
  await this.until('Highlights closes again', dump => highlights(dump) === false);
});

Then('I record the Bot workspace after the reply', async function (this: BotWorld) {
  const out = process.env.TB_WORKSPACE_SHOTS;
  if (out) await this.app.shot(`${out}/bot-reply.png`);
});

When("I click the Group's post button", async function (this: BotWorld) {
  await click(this, 'Post to group');
});

Then("the Group conversation shows the member's reply", async function (this: BotWorld) {
  const deadline = Date.now() + 22_000;
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    if (labels.some(row => row.label.includes('ここまで草稿')) &&
        labels.some(row => row.label.includes('日本語の見出し案。'))) {
      const out = process.env.TB_WORKSPACE_SHOTS;
      if (out) await this.app.shot(`${out}/group-reply.png`);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The Group did not display the saved draft and the member reply');
});

Given('the app is connected to an isolated Bot Runner', async function (this: BotWorld) {
  await this.until('the app connected to the Bot Runner', d => d.connection === 'connected', 30_000);
});

When('the isolated Bot Runner restarts', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.restartManagedRunner();
});

async function click(world: ThreadbearWorld, tip: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await world.app.do({ cmd: 'click', tip, enabled: true });
      return;
    } catch (error) {
      if (!(error instanceof Error) || !/(no control with the tip|is disabled)/.test(error.message)) throw error;
      if (Date.now() >= deadline) throw new Error(`${error.message}\nControls: ${await world.app.do({ cmd: 'labels' })}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

When("I open the conversations for the worker's Bot", async function (this: BotWorld) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, 'Editorial Bot');
  await click(this, 'Conversations');
});

When('I ask {string} to do work for the Bot saying {string}', async function (this: BotWorld, runner: string, brief: string) {
  await click(this, 'Run on another Runner');
  await click(this, runner);
  await this.app.do({ cmd: 'type', here: true, text: brief });
  await click(this, 'Save');
});

When('I open the worker requests for that conversation', async function (this: BotWorld) {
  await click(this, 'Worker requests');
});

Then("I can open the remote worker's saved Thread", async function (this: BotWorld) {
  await click(this, 'Open worker Thread');
  await this.until('the completed worker Thread on mac-mini', d =>
    d.selection?.id === 'mini_media' && d.transcript.state === 'loaded');
});

When('I open requests in the Bot workspace', async function (this: BotWorld) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, 'Editorial Bot');
  await click(this, 'Requests');
});

When('I give up waiting for a delegated Bot request', async function (this: BotWorld) {
  await click(this, 'Give up waiting');
});

Then('I can read the late Bot reply', async function (this: BotWorld) {
  await click(this, 'Read result');
  await seeRequestResult(this, '遅れて届いた見出し案。');
});

When('I open the Bot workspace move', async function (this: BotWorld) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, 'Move Bot workspace');
});

When('I choose {string} as the Bot workspace destination', async function (this: BotWorld, runner: string) {
  await click(this, runner);
});

Then('I cannot move the workspace before choosing what to do with its Project', async function (this: BotWorld) {
  const deadline = Date.now() + 10_000;
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string; disabled?: boolean }[];
    const start = labels.find(row => row.label === 'Start workspace transfer');
    if (start) {
      assert.equal(start.disabled, true);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The start transfer control did not appear.');
});

When('I assign the Bot workspace Project to {string}', async function (this: BotWorld, project: string) {
  await click(this, 'Choose a destination for Editorial');
  await click(this, project);
});

When('I confirm the Bot workspace move', async function (this: BotWorld) {
  await click(this, 'Start workspace transfer');
});

When('I cancel the Bot workspace transfer', async function (this: BotWorld) {
  await click(this, 'Cancel workspace transfer');
});

Then(/^I can see that the Bot workspace transfer (is waiting for the destination|was cancelled)$/, async function (this: BotWorld, state: string) {
  const expected = state === 'was cancelled' ? 'Transfer cancelled' : 'Waiting for the destination Runner';
  const deadline = Date.now() + 10_000;
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    if (labels.some(row => row.label === expected)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`Could not see the transfer status: ${expected}`);
});

When('I create a Bot called {string} from the Bots page', async function (this: BotWorld, name: string) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, 'New chat');
  await click(this, 'Create new Bot');
  const dump = await this.app.dump() as { webRuntime?: { state?: string } };
  if (dump.webRuntime?.state === 'ready' && this.app instanceof GpuiDriver && process.platform === 'darwin') {
    await fillOriginalCreate(this, name);
    return;
  }
  await this.app.do({ cmd: 'type', here: true, text: name });
  await click(this, 'Save');
});

When('I open a new Bot conversation', async function (this: BotWorld) {
  const before = (await this.app.dump()).selection?.id;
  await click(this, 'New conversation');
  this.firstBotThread = await this.until('a new Bot conversation', (d) => d.selection?.id !== before && d.selection?.id);
});

When('I save a note from that conversation saying {string}', async function (this: BotWorld, note: string) {
  await click(this, 'Show the Bot’s notes and settings');
  await click(this, 'Add note');
  await this.app.do({ cmd: 'type', here: true, text: note });
  await click(this, 'Save');
});

When("I open the Bot's Conversations tab", async function (this: BotWorld) {
  await click(this, 'Conversations');
});

When("I open the Bot's Memory tab", async function (this: BotWorld) {
  await click(this, 'Memory');
});

type ProfilePage = {
  key: string;
  hidden?: boolean;
  loading?: boolean;
  hasKeyboard?: boolean;
  placedThisFrame?: boolean;
  loads?: number;
  frame?: [number, number, number, number];
};
const profilePages = (dump: unknown) => (dump as { webPanels?: { pages?: ProfilePage[] } }).webPanels?.pages ?? [];

When('I open New Chat from the Bots add button', async function (this: BotWorld) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, 'New chat');
});

Then('New Chat has the recipient search, creation choices and message field', async function (this: BotWorld) {
  const labels: { label: string }[] = JSON.parse(await this.app.do({ cmd: 'labels' }));
  for (const label of ['Recipient', 'Create new Bot', 'Create group chat', 'Message Bot']) {
    assert.ok(labels.some(row => row.label === label), `New Chat has no ${label} control`);
  }
  const out = process.env.TB_R03_NEW_CHAT_SHOT_DIR;
  if (out) await this.app.shot(`${out}/recipients.png`);
});

async function clickNewChatControl(world: BotWorld, label: string) {
  const deadline = Date.now() + 10_000;
  do {
    const rows = (await workspaceButtons(world)).filter(row => row.label === label).sort((a, b) => b.x - a.x);
    const [button] = rows;
    if (button) {
      await world.app.do({ cmd: 'point', x: button.x, y: button.y });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('New Chat has no selectable ' + label);
}

Given('Writer has two saved conversations for New Chat', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  [this.firstBotThread, this.secondBotThread] = await this.app.withManagedRunner(async client => {
    const { bot } = await client.call<{ bot: { id: string } }>('bots.create', { name: 'Writer', role: '校正係' });
    const ids = [];
    for (const title of ['Writer first', 'Writer second']) {
      const { thread } = await client.call<{ thread: { id: string } }>('bots.conversations.create', { botId: bot.id, operationId: randomUUID() });
      await client.call('threads.update', { threadId: thread.id, title, titleBy: 'mike' });
      ids.push(thread.id);
    }
    return ids;
  });
});

When('I open the second Writer conversation with a draft', async function (this: BotWorld) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await clickNewChatControl(this, 'Writer');
  await click(this, 'Writer second');
  await this.until('the second Writer conversation', dump => dump.transcript.threadId === this.secondBotThread);
  await this.app.do({ cmd: 'type', here: true, text: '続きの草稿' });
});

When('I use New Chat to send {string} to the second Writer conversation', async function (this: BotWorld, message: string) {
  await click(this, 'New chat');
  await this.app.do({ cmd: 'type', here: true, text: '校正' });
  await click(this, 'Message Bot');
  await this.app.do({ cmd: 'type', here: true, text: message });
  await clickNewChatControl(this, 'Writer');
  await click(this, 'Writer second');
});

Then('the exact Writer conversation has that message and reply and keeps its earlier draft', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const message = '日本語で見出しをください';
  await this.until('the second Writer conversation with response and old draft', dump =>
    dump.transcript.threadId === this.secondBotThread && dump.composer.text === '続きの草稿' &&
    dump.transcript.rows.some(row => row.kind === 'user' && row.text.includes(message)) &&
    dump.transcript.rows.some(row => row.text.startsWith(BOT_FIXTURE_REPLY.slice(0, 12))), 30_000);
  for (const threadId of [this.firstBotThread, this.secondBotThread]) {
    const { events }: { events: PersistedEvent[] } = await this.app.withManagedRunner(client =>
      client.call<{ events: PersistedEvent[] }>('threads.events', { threadId }));
    assert.equal(events.filter(event => event.type === 'user.message' && event.text === message).length,
      threadId === this.secondBotThread ? 1 : 0);
  }
});

Given('two Bots are available to start a Group from New Chat', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    for (const name of ['Writer', '編集者']) await client.call('bots.create', { name });
  });
});

When('I start a Group with Writer and 編集者 and the message {string}', async function (this: BotWorld, message: string) {
  await click(this, 'Create group chat');
  await clickNewChatControl(this, 'Writer');
  await clickNewChatControl(this, '編集者');
  const out = process.env.TB_R03_NEW_CHAT_SHOT_DIR;
  if (out) await this.app.shot(`${out}/group-recipients.png`);
  await click(this, 'Message Bot');
  await this.app.do({ cmd: 'type', here: true, text: message });
  await click(this, 'Send message');
});

Then('the new Group has both selected members and one copy of its first message', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const bots = await chiefBots(this.app);
  const { groups } = await this.app.withManagedRunner(client => client.call<{
    groups: { id: string; adminId: string; memberIds: string[] }[];
  }>('bots.groups.list', {}));
  assert.equal(groups.length, 1);
  const [group] = groups;
  const ids = ['Writer', '編集者'].map(name => bots.find(bot => bot.name === name)?.id);
  assert.deepEqual(group.memberIds, ids);
  assert.equal(group.adminId, ids[0]);
  const { events } = await this.app.withManagedRunner(client => client.call<{
    events: { kind: string; text?: string }[];
  }>('bots.groups.read', { groupId: group.id }));
  assert.equal(events.filter(event => event.kind === 'post' && event.text === 'ここまで草稿').length, 1);
});

When('I propose a Bot called {string} with the brief {string}', async function (this: BotWorld, name: string, brief: string) {
  await this.app.do({ cmd: 'type', here: true, text: name });
  await click(this, 'Message Bot');
  await this.app.do({ cmd: 'type', here: true, text: brief });
  await click(this, `Create new Bot “${name}”`);
});

Then('the existing New Bot form carries that name', async function (this: BotWorld) {
  await waitForCreate(this);
  assert.equal(await profileValue(this, `${creationName}.value`), '校正係');
});

Then('New Chat still offers to create the proposed Bot', async function (this: BotWorld) {
  const labels: { label: string }[] = JSON.parse(await this.app.do({ cmd: 'labels' }));
  assert.ok(labels.some(row => row.label === 'Create new Bot “校正係”'));
});

When('I open the original New Bot form', async function (this: BotWorld) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, 'New chat');
  await click(this, 'Create new Bot');
  await waitForCreate(this);
});

async function waitForCreate(world: BotWorld) {
  world.profileUrl = await world.until('the original Bot creation form', dump =>
    profilePages(dump).find(page => page.key.includes('/create?lang=') && !page.hidden && page.loading === false)?.key, 75_000);
  for (let attempt = 0; attempt < 80; attempt += 1) {
    if (await profileValue(world, 'Boolean(document.querySelector(".bt-create .bt-input"))')) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('The original Bot creation form did not mount');
}

async function fillOriginalCreate(world: BotWorld, name: string, chooseAppearance = false) {
  await waitForCreate(world);
  if (chooseAppearance) {
    for (const selector of ['.bt-shape[aria-label=Star]', '.bt-color[aria-label=Aurora]']) {
      await world.app.do({ cmd: 'webPanel', do: 'click', key: world.profileUrl, selector });
      assert.equal(await profileValue(world, `document.querySelector(${JSON.stringify(selector)}).getAttribute('aria-pressed')`), 'true');
    }
  }
  await typeOriginalCreateName(world, name);
  await world.app.do({ cmd: 'webPanel', do: 'click', key: world.profileUrl, selector: '.bt-create-go' });
  await world.until('the created Bot leaves the form', dump => !profilePages(dump).some(page => page.key === world.profileUrl && !page.hidden));
}

const creationName = 'document.querySelector(\'.bt-create input[aria-label="Name"]\')';

async function typeOriginalCreateName(world: BotWorld, name: string) {
  await profileValue(world, `${creationName}.focus()`);
  await world.app.do({ cmd: 'webPanel', do: 'focus', key: world.profileUrl });
  await world.until('the creation form owns the keyboard', dump => profilePages(dump).some(page => page.key === world.profileUrl && page.hasKeyboard));
  await world.app.do({ cmd: 'native-keys', text: name });
  assert.equal(await profileValue(world, `${creationName}.value`), name);
}

When('I create {string} in the original form', async function (this: BotWorld, name: string) {
  await fillOriginalCreate(this, name, true);
});

When('I create {string} with the current choices', async function (this: BotWorld, name: string) {
  await fillOriginalCreate(this, name);
});

When('I enter {string} as a Bot draft name', async function (this: BotWorld, name: string) {
  await typeOriginalCreateName(this, name);
});

When('I cancel the original Bot draft', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-create-foot .bt-soft' }));
  await this.until('the cancelled form closes', dump => !profilePages(dump).some(page => page.key === this.profileUrl && !page.hidden));
});

Then('there is no Bot named {string}', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const { bots } = await this.app.withManagedRunner(client => client.call<{ bots: { name: string }[] }>('bots.list', {}));
  assert.ok(!bots.some(bot => bot.name === name));
});

Then('the original Bot name field is blank', async function (this: BotWorld) {
  assert.equal(await profileValue(this, `${creationName}.value`), '');
});

const creationPhoto = 'document.querySelector(".bt-create-preview img")?.src';

When('I upload a raster photo using the original creation form', async function (this: BotWorld) {
  await chooseAvatarFixture(this, '.bt-create-lookbar input[type=file]', '#006bea');
  this.libraryPhoto = await photoInPanel(this, `(${creationPhoto})?.match(/^data:image\\/(?:png|webp);base64,.+/)?.[0]`);
});

When('I choose a photo from the Library in the original creation form', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-create-lookbar button[aria-expanded]' }));
  await chooseAvatarFixture(this, '.bt-lib input[type=file]', '#b03de0');
  this.libraryPhoto = await photoInPanel(this, 'document.querySelector(".bt-lib-pick img")?.src');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-lib-pick' }));
  await photoInPanel(this, creationPhoto, this.libraryPhoto);
});

When('I choose the local Claude CLI in the original form', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '[aria-label="Runs on"] button:nth-of-type(2)' }));
  const pick = `Array.from(document.querySelectorAll('.bt-cli-pick')).find(button => /Claude/i.test(button.textContent))`;
  const logo = await photoInPanel(this, `${pick}?.querySelector('img')?.src`);
  assert.match(logo, /^data:image\/svg\+xml/);
  await profileValue(this, `${pick}.click()`);
  assert.equal(await profileValue(this, `${pick}.getAttribute('aria-pressed')`), 'true');
});

async function retainedCreationPhoto(world: BotWorld, name: string) {
  assert.ok(world.app instanceof GpuiDriver);
  assert.ok(world.libraryPhoto);
  const { bots } = await world.app.withManagedRunner(client => client.call<{ bots: {
    id: string; name: string; avatar?: { image?: string }; modelBinding?: { accountId: string; provider: string };
  }[] }>('bots.list', {}));
  const bot = bots.find(candidate => candidate.name === name);
  assert.ok(bot);
  assert.equal(bot.avatar?.image, world.libraryPhoto);
  return bot;
}

Then('the Bot {string} retains the selected creation photo', async function (this: BotWorld, name: string) {
  await retainedCreationPhoto(this, name);
});

Then('the Bot {string} retains its selected CLI and photo', async function (this: BotWorld, name: string) {
  const bot = await retainedCreationPhoto(this, name);
  assert.equal(bot.modelBinding?.provider, 'claude');
  assert.equal(bot.modelBinding?.accountId, 'claude-main');
});

When('I set the Bot window appearance to {string}', async function (this: BotWorld, mode: string) {
  await this.app.do({ cmd: 'appearance', mode });
});

Then('the original creation form fits and uses {string} colors', async function (this: BotWorld, mode: string) {
  assert.deepEqual(await profileValue(this, `(() => {
    const form = document.querySelector('.bt-create');
    const rect = form.querySelector('.bt-create-go').getBoundingClientRect();
    const viewport = form.getBoundingClientRect();
    return { dark: document.body.hasAttribute('data-ds-dark-theme'),
      fits: rect.width > 0 && rect.left >= viewport.left && rect.right <= viewport.right };
  })()`), { dark: mode === 'dark', fits: true });
});

When('I press Enter while composing a Bot name', async function (this: BotWorld) {
  assert.equal(await profileValue(this, `document.querySelector('.bt-create input[aria-label="Name"]').dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))`), true);
});

Then('the original creation form stays open', async function (this: BotWorld) {
  await waitForCreate(this);
});

Given('the isolated Bot Runner offers {string}', async function (this: BotWorld, title: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const driver = this.app;
  const deadline = Date.now() + 30_000;
  do {
    const result = await driver.withManagedRunner(client => client.call<{
      accounts: { models?: { title: string }[] }[];
    }>('hello', { client: 'test' })).catch((error: unknown) => {
      if (typeof error === 'object' && error && 'code' in error && error.code === 'ECONNREFUSED') return undefined;
      throw error;
    });
    if (result?.accounts.some(account => account.models?.some(model => model.title === title))) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The isolated CLI did not publish ' + title);
});

When('I open the first conversation of {string}', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  this.firstBotThread = await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    const bot = bots.find(candidate => candidate.name === name);
    assert.ok(bot);
    const { conversations } = await client.call<{ conversations: { threadId: string }[] }>('bots.get', { botId: bot.id });
    assert.equal(conversations.length, 1);
    return conversations[0].threadId;
  });
  await this.app.do({ cmd: 'open', id: this.firstBotThread });
  await this.until('the original first conversation is open', dump => dump.selection?.id === this.firstBotThread && dump.transcript.state === 'loaded');
});

Then('the first Bot conversation shows how to set up a model', async function (this: BotWorld) {
  for (let tries = 0; tries < 50; tries++) {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    if (labels.some(item => item.label.includes("I don't have a model yet")) &&
        labels.some(item => item.label === 'Manage models')) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('The first conversation did not show the missing-model message and settings action');
});

Then('the first Bot conversation has not sent a greeting', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.firstBotThread);
  await this.app.withManagedRunner(async client => {
    const { events } = await client.call<{ events: { type: string }[] }>('threads.events', { threadId: this.firstBotThread });
    assert.ok(events.every(event => event.type !== 'turn.started' && event.type !== 'bot.kickoff'));
  });
});

When('I make the test models available to the isolated Bot Runner', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.enableManagedBotModels();
  await this.until('the Runner has reconnected', dump => dump.connection === 'connected', 30_000);
});

async function initialModelChoice(world: BotWorld, model: string): Promise<string> {
  for (let tries = 0; tries < 50; tries++) {
    const labels = JSON.parse(await world.app.do({ cmd: 'labels' })) as { label: string; disabled?: boolean }[];
    const choice = labels.find(item => item.label.startsWith(`${model} · `) && !item.disabled);
    if (choice) return choice.label;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`Could not pick ${model} in the first conversation`);
}

When("I pick {string} from the conversation's model card", async function (this: BotWorld, model: string) {
  await click(this, await initialModelChoice(this, model));
});

When('I change {string} from another connection while the model card offers {string}', async function (this: BotWorld, name: string, model: string) {
  await initialModelChoice(this, model);
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string; revision: number }[] }>('bots.list', {});
    const bot = bots.find(item => item.name === name);
    assert.ok(bot);
    await client.call('bots.update', { botId: bot.id, expectedRevision: bot.revision, role: 'Updated separately' });
  });
});

Then('the model card reports that the Bot changed', async function (this: BotWorld) {
  for (let tries = 0; tries < 50; tries++) {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    if (labels.some(item => item.label.includes('This Bot changed'))) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('The model card did not show the stale Bot revision');
});

Then('{string} and its first conversation remember that model and receive one greeting', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver && this.firstBotThread);
  await this.until('the Bot answers with its greeting', d => d.transcript.rows?.some(row => row.text?.includes(BOT_FIXTURE_REPLY.slice(0, 25))), 35_000);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { name: string; modelBinding?: { model: string } }[] }>('bots.list', {});
    assert.equal(bots.find(bot => bot.name === name)?.modelBinding?.model, 'claude-sonnet-4-6');
    const { threads } = await client.call<{ threads: { model?: string }[] }>('threads.list', { ids: [this.firstBotThread] });
    assert.equal(threads[0]?.model, 'claude-sonnet-4-6');
    const { events } = await client.call<{ events: { type: string; stage?: string }[] }>('threads.events', { threadId: this.firstBotThread });
    assert.equal(events.filter(event => event.type === 'bot.kickoff' && event.stage === 'dispatch').length, 1);
  });
});

When('I retry the Bot greeting after fixing the limit', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 25_000;
    for (;;) {
      const { events } = await client.call<{ events: { botKickoffBlocked?: string }[] }>('threads.events', { threadId: this.firstBotThread });
      const { accounts } = await client.call<{ accounts: { id: string; usage?: { blocked?: boolean } }[] }>('hello', { client: 'test' });
      if (events.some(event => event.botKickoffBlocked === 'usageLimit') &&
          accounts.some(account => account.id === 'claude-main' && !account.usage?.blocked)) return;
      assert.ok(Date.now() < deadline, 'The fixture usage window did not reset');
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  });
  await click(this, 'Retry the Bot greeting after fixing the login or usage limit');
});

Then('the Bot greeting replies and has only one saved input', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.until('the retried greeting receives a reply', dump => dump.transcript.rows.some(row => row.text?.includes('日本語の見出し案。')));
  const { events } = await this.app.withManagedRunner(client => client.call<{ events: { type: string; stage?: string }[] }>(
    'threads.events', { threadId: this.firstBotThread }));
  assert.equal(events.filter(event => event.type === 'bot.kickoff' && !event.stage).length, 1);
  assert.equal(events.filter(event => event.type === 'bot.kickoff' && event.stage === 'dispatch').length, 2);
  assert.equal(events.some(event => event.type === 'user.message'), false);
});

When('I choose {string} and High effort in the original form', async function (this: BotWorld, title: string) {
  const modelButton = '.bt-model-trigger';
  const slider = '.bt-effort-track';
  await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: modelButton });
  assert.equal(await profileValue(this, `(() => {
    const wanted = [...document.querySelectorAll('.bt-model-menu button')].find(b => b.querySelector('.bt-menu-label')?.textContent === ${JSON.stringify(title)});
    wanted?.click();
    return Boolean(wanted);
  })()`), true);
  await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: modelButton });
  await profileValue(this, `document.querySelector('${slider}').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))`);
  assert.equal(await profileValue(this, `document.querySelector('${slider}').getAttribute('aria-valuetext')`), 'High');
  await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: modelButton });
});

Then('the Bot {string} and its first conversation use Sonnet and High effort', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string; modelBinding?: { model?: string; effort?: string } }[] }>('bots.list', {});
    const bot = bots.find(item => item.name === name);
    assert.ok(bot);
    assert.equal(bot.modelBinding?.model, 'claude-sonnet-4-6');
    assert.equal(bot.modelBinding?.effort, 'high');
    const { conversations } = await client.call<{ conversations: { threadId: string }[] }>('bots.get', { botId: bot.id });
    assert.equal(conversations.length, 1);
    const { threads } = await client.call<{ threads: { model?: string; effort?: string }[] }>('threads.list', { ids: [conversations[0].threadId] });
    assert.equal(threads.length, 1);
    assert.equal(threads[0].model, 'claude-sonnet-4-6');
    assert.equal(threads[0].effort, 'high');
  });
});

Then('the Bot roster shows {string}', async function (this: BotWorld, name: string) {
  await click(this, name);
});

Then('the new Bot {string} has its chosen appearance and first conversation', async function (this: CreationWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string; avatar?: { shape?: string }; color?: string }[] }>('bots.list', {});
    const matching = bots.filter(bot => bot.name === name);
    assert.equal(matching.length, 1);
    const [bot] = matching;
    assert.equal(bot.avatar?.shape, 'star');
    assert.equal(bot.color, 'aurora');
    const { conversations } = await client.call<{ conversations: { id: string; threadId: string }[] }>('bots.get', { botId: bot.id });
    assert.equal(conversations.length, 1);
    const { id, threadId } = conversations[0];
    const { threads } = await client.call<{ threads: { id: string; botLink?: { botId: string; conversationId: string } }[] }>('threads.list', { ids: [threadId] });
    assert.deepEqual(threads.map(thread => ({ id: thread.id, link: thread.botLink })),
      [{ id: threadId, link: { botId: bot.id, conversationId: id } }]);
    const created = { botId: bot.id, threadId, conversationId: id };
    if (this.createdBot) assert.deepEqual(created, this.createdBot);
    this.createdBot = created;
  });
});

When('I narrow the window beside Highlights', async function (this: BotWorld) {
  await this.app.do({ cmd: 'resize', w: 1180, h: 800 });
});

function profileField(label: string) {
  return `document.querySelector('[aria-label="${label}"]')`;
}

async function profileValue(world: BotWorld, js: string) {
  return (JSON.parse(okValue(await world.app.do({ cmd: 'webPanel', do: 'eval', key: world.profileUrl, js }))) as { value?: unknown }).value;
}

When('I open the original Bot profile editor', async function (this: BotWorld) {
  await click(this, 'Settings');
  this.profileUrl = await this.until('the original profile page laid out and loaded', dump =>
    profilePages(dump).find(page => page.key.startsWith('http://127.0.0.1:') && page.key.includes('/?lang=') && !page.hidden && page.loading === false)?.key,
  75_000);
});

Given('the isolated Runner has saved Bot {string}', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(client => client.call('bots.create', { name }));
});

When('I open the saved Bot {string} from the Bots workspace', async function (this: BotWorld, name: string) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, name);
});

Then('the original profile cards show the Bot {string}', async function (this: BotWorld, name: string) {
  assert.ok(Number(await profileValue(this, 'document.querySelectorAll(".bt-set-card").length')) >= 4);
  assert.equal(await profileValue(this, 'getComputedStyle(document.querySelector(".bt-set-card")).borderRadius'), '12px');
  assert.equal(await profileValue(this, profileField('Name') + '.value'), name);
});

Then('Bot settings stay visible across shell redraws', async function (this: BotWorld) {
  const settings = (dump: unknown) => profilePages(dump).find(page => page.key === this.profileUrl);
  const before = settings(await this.app.dump());
  assert.ok(before?.frame && before.hidden === false);
  for (let redraw = 1; redraw <= 6; redraw++) {
    const page = settings(JSON.parse(okValue(await this.app.do({ cmd: 'browser-parent-frame' }))));
    assert.ok(page, `the Bot settings page still exists after shell redraw ${redraw}`);
    assert.equal(page.hidden, false, `Bot settings visibility after shell redraw ${redraw}`);
    assert.equal(page.placedThisFrame, true);
    assert.deepEqual(page.frame, before.frame);
    assert.equal(page.loads, before.loads);
  }
});

When('I save {string} and High effort in the original Bot settings', async function (this: BotWorld, model: string) {
  const button = '.bt-bs-model-field .bt-model-trigger';
  const slider = '.bt-effort-track';
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: button }));
  assert.equal(await profileValue(this, `(() => {
    const wanted = [...document.querySelectorAll('.bt-model-menu button')].find(b => b.querySelector('.bt-menu-label')?.textContent === ${JSON.stringify(model)});
    wanted?.click();
    return Boolean(wanted);
  })()`), true);
  await waitForOriginalMemory(this, '.bt-bs-model-field .bt-model-name', model);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: button }));
  await profileValue(this, `document.querySelector('${slider}').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))`);
  await waitForOriginalMemory(this, '.bt-bs-model-field .bt-model-provider', 'High');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: button }));
});

When('I set the Bot working folder to a new fixture folder', async function (this: ExecutionWorld) {
  this.workFolder = process.env.TB_BOT_SETTINGS_WORK_FOLDER;
  assert.ok(this.workFolder);
  await clickProfileSetting(this, 'Choose a folder…');
  await waitForProfileSetting(this, 'document.querySelector("main")?.textContent.includes(' + JSON.stringify(this.workFolder) + ')');
});

async function waitForProfileSetting(world: BotWorld, predicate: string) {
  const deadline = Date.now() + 12_000;
  do {
    const outcome = await profileValue(world, predicate);
    if (outcome === true) return;
    const failure = await profileValue(world, 'document.querySelector("[role=alert]")?.textContent');
    if (failure) assert.fail(String(failure));
    await new Promise(resolve => setTimeout(resolve, 70));
  } while (Date.now() < deadline);
  assert.fail('The settings action did not finish: ' + predicate);
}

async function clickProfileSetting(world: BotWorld, label: string) {
  const script = `(() => {
    const button = [...document.querySelectorAll("button")].find(button =>
      (button.getAttribute("aria-label") || button.querySelector(".bt-bs-label")?.textContent || button.textContent).trim()
        === ${JSON.stringify(label)});
    if (!button || button.disabled) return false;
    button.click();
    return true;
  })()`;
  await waitForProfileSetting(world, script);
}

When('I change permission, Pin and Hide in the original Bot settings', async function (this: BotWorld) {
  await waitForProfileSetting(this, `(() => {
    const picker = document.querySelector("main select[aria-label='Permission limit']") ??
      [...document.querySelectorAll("main label")].find(row => row.textContent.startsWith("Permission limit"))?.querySelector("select");
    if (!picker || picker.disabled) return false;
    picker.value = "ask";
    picker.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await clickProfileSetting(this, 'Pin');
  await waitForProfileSetting(this, `document.querySelector("button[aria-label='Pin']")?.getAttribute("aria-checked") === "true"`);
  await clickProfileSetting(this, 'Hide from sidebar');
  await waitForProfileSetting(this, `document.querySelector("button[aria-label='Hide from sidebar']")?.getAttribute("aria-checked") === "true"`);
});

When('I make the Bot private from that same settings panel', async function (this: BotWorld) {
  const folder = process.env.TB_BOT_SETTINGS_PRIVATE_FOLDER;
  assert.ok(folder);
  await clickProfileSetting(this, 'Set private work folder');
  await waitForProfileSetting(this, 'document.querySelector("main")?.textContent.includes(' + JSON.stringify(folder) + ')');
});

When('I archive the Bot from that same settings panel', async function (this: BotWorld) {
  await clickProfileSetting(this, 'Archive Bot');
  await clickProfileSetting(this, 'Archive Profile editor?');
  await waitForProfileSetting(this, `document.querySelector("[role='status']")?.textContent === "Bot archived. Its conversations are kept."`);
});

Then('the Runner saved the settings and the private folder for {string}', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const { bots } = await this.app.withManagedRunner(client => client.call<{ bots: {
    name: string; pinned?: boolean; hidden?: boolean; permissionCeiling?: string; privacy?: { folder: string };
  }[] }>('bots.list', {}));
  const bot = bots.find(row => row.name === name);
  assert.ok(bot?.pinned && bot.hidden);
  assert.equal(bot.permissionCeiling, 'ask');
  assert.equal(bot.privacy?.folder, process.env.TB_BOT_SETTINGS_PRIVATE_FOLDER);
});

Then('the Runner kept the archived Bot settings for {string}', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const app = this.app;
  const deadline = Date.now() + 12_000;
  do {
    const { bots } = await app.withManagedRunner(client => client.call<{ bots: {
      name: string; archivedAt?: string; privacy?: { folder: string };
    }[] }>('bots.list', {}));
    const bot = bots.find(row => row.name === name);
    if (bot?.archivedAt && bot.privacy?.folder === process.env.TB_BOT_SETTINGS_PRIVATE_FOLDER) return;
    await new Promise(resolve => setTimeout(resolve, 70));
  } while (Date.now() < deadline);
  assert.fail('The archived Bot and its private settings were not saved');
});

Then('the new Bot conversation uses Sonnet, High effort and the chosen folder', async function (this: ExecutionWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.firstBotThread && this.workFolder);
  const { threads } = await this.app.withManagedRunner(client => client.call<{
    threads: { model?: string; effort?: string; cwd: string }[];
  }>('threads.list', { ids: [this.firstBotThread] }));
  assert.equal(threads[0]?.model, 'claude-sonnet-4-6');
  assert.equal(threads[0]?.effort, 'high');
  assert.equal(threads[0]?.cwd, this.workFolder);
});

Then('the original memory card shows {string}', async function (this: BotWorld, label: string) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const shown = await profileValue(this, 'document.querySelector(".bt-mem-row-go")?.parentElement.querySelector(".bt-bs-label")?.textContent');
    if (shown === label) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail('The original memory card did not show ' + label);
});

When('I give the Bot {string} the note {string}', async function (this: BotWorld, name: string, text: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    const bot = bots.find(item => item.name === name);
    assert.ok(bot);
    const scope = { kind: 'bot', id: bot.id };
    const { revision } = await client.call<{ revision: string }>('bots.memory.scope.read', { scope });
    await client.call('bots.memory.scope.add', { scope, expectedRevision: revision, text, operationId: randomUUID() });
  });
});

When('I manage the memory from the original profile', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-mem-row-go' }));
});

Then('the original memory summary opens with its question field', async function (this: BotWorld) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await profileValue(this, 'document.querySelector(".bt-mem[role=dialog] input")?.placeholder') === 'Ask or update') return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail('The original memory dialog did not open');
});

When('I open all entries from the original memory summary', async function (this: BotWorld) {
  for (const selector of ['.bt-mem-head button[aria-haspopup=menu]', '.bt-mem-menu [title="All entries"]', '.bt-mem-native']) {
    await waitForProfileSetting(this, 'Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
    okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
  }
});

async function waitForOriginalMemory(world: BotWorld, selector: string, text: string) {
  let seen: unknown;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    seen = await profileValue(world, 'document.querySelector(' + JSON.stringify(selector) + ')?.textContent');
    if (typeof seen === 'string' && seen.includes(text)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`The original memory dialog did not show ${text}. It showed: ${seen}`);
}

Then('the original memory summary includes {string}', async function (this: BotWorld, text: string) {
  await waitForOriginalMemory(this, '.bt-mem-summary', text);
});

When('I ask the original memory dialog to remember {string}', async function (this: BotWorld, text: string) {
  const field = 'document.querySelector(".bt-mem-input")';
  await profileValue(this, field + '.focus()');
  await this.app.do({ cmd: 'webPanel', do: 'focus', key: this.profileUrl });
  await this.until('the original memory dialog has the keyboard', dump => profilePages(dump).some(page => page.key === this.profileUrl && page.hasKeyboard));
  await this.app.do({ cmd: 'native-keys', text });
  assert.equal(await profileValue(this, field + '.value'), text);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-mem-send' }));
});

Then('the original memory reply includes {string}', async function (this: BotWorld, text: string) {
  await waitForOriginalMemory(this, '.bt-mem-reply', text);
});

async function originalAvatarEditor(world: BotWorld) {
  okValue(await world.app.do({ cmd: 'webPanel', do: 'click', key: world.profileUrl, selector: '.bt-avatar-trigger' }));
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await profileValue(world, 'Boolean(document.querySelector(".bt-avedit .bt-shape"))')) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail('The original avatar editor did not open');
}

When("I choose the original avatar's Star and Aurora", async function (this: BotWorld) {
  await originalAvatarEditor(this);
  assert.equal(await profileValue(this, 'getComputedStyle(document.querySelector(".bt-avedit")).borderRadius'), '16px');
  assert.equal(await profileValue(this, 'document.querySelector(".bt-shape[aria-label=Star] svg path") !== null'), true);
  await profileValue(this, 'document.querySelector(".bt-shape[aria-label=Star]").click(); document.querySelector(".bt-color[aria-label=Aurora]").click();');
});

async function avatarPersisted(world: BotWorld, name: string, shape?: string, color?: string) {
  assert.ok(world.app instanceof GpuiDriver);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const { bots } = await world.app.withManagedRunner(client => client.call<{ bots: { name: string; avatar?: { shape?: string }; color?: string }[] }>('bots.list', {}));
    const bot = bots.find(item => item.name === name);
    if (bot && bot.color === color && (shape ? bot.avatar?.shape === shape : bot.avatar === undefined)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('The Runner did not save the expected avatar for ' + name);
}

Then('the Bot {string} has the saved Star and Aurora avatar', async function (this: BotWorld, name: string) {
  await avatarPersisted(this, name, 'star', 'aurora');
});

Then('the Bot {string} has its default avatar', async function (this: BotWorld, name: string) {
  await avatarPersisted(this, name);
});

async function currentAvatar(world: CreationWorld, name: string): Promise<NonNullable<CreationWorld['recordedAvatar']>> {
  assert.ok(world.app instanceof GpuiDriver);
  const { bots } = await world.app.withManagedRunner(client => client.call<{ bots: NonNullable<CreationWorld['recordedAvatar']>[] }>('bots.list', {}));
  const bot = bots.find(row => row.name === name);
  assert.ok(bot);
  return { name: bot.name, color: bot.color, avatar: bot.avatar };
}

When('I record the avatar of {string}', async function (this: CreationWorld, name: string) {
  this.recordedAvatar = await currentAvatar(this, name);
});

Then('the Bot {string} retains its recorded avatar', async function (this: CreationWorld, name: string) {
  assert.equal(this.recordedAvatar?.name, name);
  assert.deepEqual(await currentAvatar(this, name), this.recordedAvatar);
});

When('I reset the original avatar to its default', async function (this: BotWorld) {
  await originalAvatarEditor(this);
  assert.equal(await profileValue(this, 'document.querySelector(".bt-shape[aria-label=Star]").getAttribute("aria-pressed")'), 'true');
  assert.equal(await profileValue(this, 'document.querySelector(".bt-color[aria-label=Aurora]").getAttribute("aria-pressed")'), 'true');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-avedit-reset' }));
});

When('I upload a raster photo using the original Bot editor', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-avedit-tab:nth-of-type(2)' }));
  await chooseAvatarFixture(this, '.bt-dropzone input[type=file]', '#006bea');
});

async function chooseAvatarFixture(world: BotWorld, selector: string, color: string) {
  await profileValue(world, `(() => {
    const input = document.querySelector(${JSON.stringify(selector)});
    const canvas = document.createElement('canvas');
    canvas.width = 32; canvas.height = 22;
    const brush = canvas.getContext('2d');
    brush.fillStyle = ${JSON.stringify(color)}; brush.fillRect(0, 0, 32, 22);
    canvas.toBlob(blob => {
      const files = new DataTransfer();
      files.items.add(new File([blob], 'photo.png', { type: 'image/png' }));
      input.files = files.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }, 'image/png');
  })()`);
}

async function photoInPanel(world: BotWorld, expression: string, expected?: string): Promise<string> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = await profileValue(world, expression);
    if (typeof value === 'string' && (expected === undefined || expected === value)) return value;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail('The avatar library did not update the displayed photo');
}

When('I import a different photo into the original avatar library', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-avedit-tab:nth-of-type(3)' }));
  const oldPhoto = await photoInPanel(this, 'document.querySelector(".bt-avatar-trigger img")?.src');
  await chooseAvatarFixture(this, '.bt-lib input[type=file]', '#b03de0');
  this.libraryPhoto = await photoInPanel(this, 'document.querySelector(".bt-lib-pick img")?.src');
  assert.notEqual(this.libraryPhoto, oldPhoto);
});

When('I use the imported photo for the Bot', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-lib-pick' }));
  assert.ok(this.libraryPhoto);
  await photoInPanel(this, 'document.querySelector(".bt-avatar-trigger img")?.src', this.libraryPhoto);
});

When('I remove the imported photo from the library', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-lib-del' }));
  await photoInPanel(this, 'document.querySelector(".bt-lib .bt-note")?.textContent', 'No photos in the library yet.');
});

Then('the Bot {string} still uses the imported photo', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  assert.ok(this.libraryPhoto);
  await photoInPanel(this, 'document.querySelector(".bt-avatar-trigger img")?.src', this.libraryPhoto);
  const { bots } = await this.app.withManagedRunner(client => client.call<{ bots: { name: string; avatar?: { image?: string } }[] }>('bots.list', {}));
  assert.equal(bots.find(bot => bot.name === name)?.avatar?.image, this.libraryPhoto);
});

Then('the original Bot {string} shows its saved photo', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const { bots } = await this.app.withManagedRunner(client => client.call<{ bots: { name: string; avatar?: { image?: string } }[] }>('bots.list', {}));
    const image = bots.find(bot => bot.name === name)?.avatar?.image;
    if (image && /^data:image\/(?:webp|png);base64,/.test(image) &&
        await profileValue(this, 'document.querySelector(".bt-avatar-trigger img")?.naturalWidth') === 160) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('The original avatar crop did not render and save a 160-pixel photo');
});

When('I set the original profile label to {string}', async function (this: BotWorld, label: string) {
  const field = profileField('Label');
  await profileValue(this, field + '.focus();' + field + '.select()');
  await this.app.do({ cmd: 'webPanel', do: 'focus', key: this.profileUrl });
  await this.until('the profile card has the keyboard', dump => profilePages(dump).some(page => page.key === this.profileUrl && page.hasKeyboard));
  await this.app.do({ cmd: 'native-keys', text: label });
  assert.equal(await profileValue(this, field + '.value'), label);
  await profileValue(this, profileField('Name') + '.focus()');
});

Then('the Bot {string} has the label {string}', async function (this: BotWorld, name: string, label: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const driver = this.app;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const { bots } = await driver.withManagedRunner(client => client.call<{ bots: { name: string; role: string }[] }>('bots.list', {}));
    if (bots.find(bot => bot.name === name)?.role === label) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`The Runner did not save the expected profile for ${name}`);
});

When('I close the original Bot profile editor', async function (this: BotWorld) {
  await click(this, 'Close profile editor');
});

Then('the old profile view cannot read the Bot', async function (this: BotWorld) {
  assert.ok(this.profileUrl);
  const url = new URL(this.profileUrl);
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const reply = await fetch(new URL('/api/profile', url), { headers: { 'X-Threadbear-Profile': url.hash.slice(1) } });
    await reply.body?.cancel();
    if (reply.status === 403) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail('The closed profile was still readable');
});

When('I duplicate the Bot from the menu of {string}', async function (this: BotWorld, name: string) {
  const deadline = Date.now() + 10_000;
  let row: { x: number; y: number } | undefined;
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string; x: number; y: number; role?: string; disabled?: boolean }[];
    row = labels.find(label => label.label === name && label.role === 'Button' && !label.disabled);
    if (!row) await new Promise(resolve => setTimeout(resolve, 100));
  } while (!row && Date.now() < deadline);
  assert.ok(row, 'The original Bot is in the sidebar');
  await this.app.do({ cmd: 'click-at', x: row.x, y: row.y, right: true });
  assert.match(await this.app.do({ cmd: 'context-menus' }), /Duplicate/);
  await this.app.do({ cmd: 'click', title: 'Duplicate' });
});

Then('{string} has no conversations or notes', async function (this: BotWorld, name: string) {
  await click(this, name);
  await click(this, 'Memory');
  await click(this, `Bot: ${name}`);
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    const bot = bots.find(row => row.name === name);
    assert.ok(bot);
    const { conversations } = await client.call<{ conversations: unknown[] }>('bots.get', { botId: bot.id });
    assert.deepEqual(conversations, []);
    const { notes } = await client.call<{ notes: unknown[] }>('bots.memory.scope.read', { scope: { kind: 'bot', id: bot.id } });
    assert.deepEqual(notes, []);
  });
});

Then('{string} still has the note {string}', async function (this: BotWorld, name: string, note: string) {
  await click(this, name);
  await click(this, 'Memory');
  await click(this, `Bot: ${name}`);
  await seeRequestResult(this, note);
});

Given('a normal Thread called {string} has a saved reply', async function (this: BotWorld, title: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const driver = this.app;
  await driver.withManagedRunner(async client => {
    const { thread } = await client.call<{ thread: { id: string } }>('threads.create', { text: '短い編集会議', title, worktree: false });
    this.attachment = thread.id;
    for (let i = 0; i < 100; i += 1) {
      const reply = await client.call<{ threads: { status: string }[] }>('threads.list', { ids: [thread.id] });
      if (reply.threads[0]?.status === 'idle') {
        const { events } = await client.call<{ events: unknown[] }>('threads.events', { threadId: thread.id });
        assert.ok(JSON.stringify(events).includes('日本語の見出し案。'));
        this.attachmentEvents = events;
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('The normal Thread did not finish its fixture reply.');
  });
});

When('I choose the existing Thread {string} for the Bot', async function (this: BotWorld, title: string) {
  await click(this, 'Attach existing Thread');
  await click(this, title);
});

Then('the ordinary Thread has no Bot yet', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const { threads } = await this.app.withManagedRunner(client =>
    client.call<{ threads: { botLink?: unknown }[] }>('threads.list', { ids: [this.attachment] }));
  assert.equal(threads[0].botLink, undefined);
});

When('I confirm the Bot attachment', async function (this: BotWorld) {
  await click(this, 'Attach this Thread');
});

Then('I see the existing Thread with its saved reply and new Bot link', async function (this: BotWorld) {
  await this.until('the attached Thread with its original transcript', d => d.selection?.id === this.attachment && d.transcript.state === 'loaded');
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { threads } = await client.call<{ threads: { botLink?: { botId: string } }[] }>('threads.list', { ids: [this.attachment] });
    assert.ok(threads[0].botLink?.botId);
    const { events } = await client.call<{ events: unknown[] }>('threads.events', { threadId: this.attachment });
    assert.ok(this.attachmentEvents);
    assert.deepEqual(events.slice(0, this.attachmentEvents.length), this.attachmentEvents);
  });
});

async function openBotBackups(world: BotWorld) {
  await openEditorialNotes(world);
  await click(world, 'Open note backups');
}

async function openEditorialNotes(world: BotWorld) {
  await click(world, 'Bots: assistants with their own settings and notes');
  await click(world, 'Editorial Bot');
  await click(world, 'Memory');
  await click(world, 'Bot: Editorial Bot');
}

When('I open the scoped notes for the Editorial Bot', async function (this: BotWorld) {
  await openEditorialNotes(this);
});
When('I click the permanent erasure control for its note', async function (this: BotWorld) {
  await click(this, 'Erase note permanently');
});
When('I cancel permanent note erasure', async function (this: BotWorld) {
  await click(this, 'Cancel');
});
When('I confirm permanent note erasure', async function (this: BotWorld) {
  await click(this, 'Erase permanently');
});
When('I check note erasure status again', async function (this: BotWorld) {
  await click(this, 'Check note erasure status');
});
Then('the note erasure says {string}', async function (this: BotWorld, expected: string) {
  const deadline = Date.now() + 10_000;
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    if (labels.some(row => row.label === expected)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`Could not see the note erasure status: ${expected}`);
});
Then('the erased note has no undo action', async function (this: BotWorld) {
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
  assert.equal(labels.some(row => row.label === 'Undo change'), false);
});

When("I view the backup for the Bot's memory", async function (this: BotWorld) {
  await openBotBackups(this);
  await click(this, '2026-11-27T10:00:00.000Z · 10000000');
});

When('I open the note backups for the Bot', async function (this: BotWorld) {
  await openBotBackups(this);
});

When('I back up the current Bot notes', async function (this: BotWorld) {
  await click(this, 'Back up these notes');
});

Then('I can open the newly created backup', async function (this: BotWorld) {
  await click(this, '2026-11-27T11:00:00.000Z · 20000000');
});

When('I select the backed-up note {string}', async function (this: BotWorld, note: string) {
  await click(this, note);
});

When('I confirm restoration of the selected note', async function (this: BotWorld) {
  await click(this, 'Restore this note');
});

When('I select {string} in Bot memory', async function (this: BotWorld, scope: string) {
  await click(this, scope);
});

When('I add a Bot memory note saying {string}', async function (this: BotWorld, note: string) {
  await click(this, 'Add note');
  await this.app.do({ cmd: 'type', here: true, text: note });
  await click(this, 'Save');
});

When('I open another Bot conversation', async function (this: BotWorld) {
  await click(this, 'New conversation');
  this.secondBotThread = await this.until('another Bot conversation', (d) => d.selection?.id !== this.firstBotThread && d.selection?.id);
});

Then('the two Bot conversations have separate threads', function (this: BotWorld) {
  assert.ok(this.firstBotThread && this.secondBotThread);
  assert.notEqual(this.firstBotThread, this.secondBotThread);
});

When('I open memory from the current Bot conversation', async function (this: BotWorld) {
  await this.until('the selected Bot conversation has reloaded', (d) => d.selection?.id === this.secondBotThread && d.transcript.state === 'loaded');
  await click(this, 'Show the Bot’s notes and settings');
});

Then("the Bot's notes show {string}", async function (this: BotWorld, note: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    if (labels.some((item) => item.label === note)) return;
    await new Promise(resolve => setTimeout(resolve, 120));
  }
  assert.fail(`Could not find the note ${note} on the Bot page`);
});

Then("the Bot's notes do not show {string}", async function (this: BotWorld, note: string) {
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
  assert.ok(!labels.some(item => item.label === note));
});

When('I open a Bot conversation with a completed request', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  this.requestSource = await this.app.withManagedRunner(async client => {
    type Bot = { bot: { id: string } };
    type Linked = { conversation: { threadId: string } };
    const { bot: editor } = await client.call<Bot>('bots.create', { name: '編集者' });
    const { bot: writer } = await client.call<Bot>('bots.create', { name: 'ライター' });
    const { conversation: original } = await client.call<Linked>('bots.conversations.create', { botId: editor.id, operationId: 'original' });
    await client.call('bots.conversations.create', { botId: writer.id, operationId: 'recipient' });
    const { requestId } = await client.call<{ requestId: string }>('bots.requests.send', {
      threadId: original.threadId, botId: writer.id, name: 'heading', text: '見出しを提案してください。', when: 'queue',
    });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const { result } = await client.call<{ result?: { whole: boolean; text: string } }>('bots.requests.get', { threadId: original.threadId, requestId });
      if (result?.whole && result.text === BOT_FIXTURE_REPLY) return original.threadId;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('The isolated Bot request did not return its full reply');
  });
  await this.until('the original Bot conversation appears', d => d.sidebar.sections.some(section =>
    section.threads.some(thread => thread.id === this.requestSource)));
  await this.app.do({ cmd: 'open', id: this.requestSource });
});

type CancelledRequestWorld = BotWorld & { heldReply?: () => void; delegatedRequest?: string };

When('I open a Bot conversation with a delegated request still running', async function (this: CancelledRequestWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const fixture = await this.app.holdManagedBotReply();
  this.heldReply = fixture.release;
  this.requestSource = await this.app.withManagedRunner(async client => {
    type Bot = { bot: { id: string } };
    type Linked = { conversation: { threadId: string } };
    const { bot: editor } = await client.call<Bot>('bots.create', { name: 'Editor' });
    const { bot: writer } = await client.call<Bot>('bots.create', { name: 'Writer' });
    const { conversation } = await client.call<Linked>('bots.conversations.create', { botId: editor.id, operationId: 'origin' });
    await client.call('bots.conversations.create', { botId: writer.id, operationId: 'recipient' });
    const { requestId } = await client.call<{ requestId: string }>('bots.requests.send', {
      threadId: conversation.threadId, botId: writer.id, name: 'late-heading', text: 'Suggest a heading', when: 'queue',
    });
    this.delegatedRequest = requestId;
    return conversation.threadId;
  });
  await fixture.wait();
  const source = this.requestSource;
  await this.until('the delegated request’s source is listed', d => d.sidebar.sections.some(section =>
    section.threads.some(thread => thread.id === source)));
  await this.app.do({ cmd: 'open', id: source });
});

When('I cancel the running Bot request', async function (this: BotWorld) {
  await click(this, 'Cancel request');
});

When('I refresh the Bot request list', async function (this: BotWorld) {
  await click(this, 'Refresh requests');
});

When('I let the cancelled request finish', async function (this: CancelledRequestWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.heldReply && this.delegatedRequest && this.requestSource);
  const params = { threadId: this.requestSource, requestId: this.delegatedRequest };
  await this.app.withManagedRunner(async client => {
    type Result = { row: { state: { status: string } }; result?: { whole: boolean; text: string } };
    const deadline = Date.now() + 20_000;
    let released = false;
    while (Date.now() < deadline) {
      const { row, result } = await client.call<Result>('bots.requests.get', params);
      if (row.state.status === 'cancelled') {
        if (!released) {
          assert.equal(result, undefined);
          this.heldReply?.();
          released = true;
        } else if (result?.whole && result.text === BOT_FIXTURE_REPLY) {
          return;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail(released ? 'The cancelled request did not retain its full reply' : 'The request was not cancelled');
  });
});

When('I open requests from the original Bot conversation', async function (this: BotWorld) {
  await this.until('the original Bot conversation is loaded', d => d.selection?.id === this.requestSource && d.transcript.state === 'loaded');
  await click(this, 'Requests from this conversation');
});

When('I read the saved Bot request result', async function (this: BotWorld) {
  await click(this, 'Read result');
});

Then('I see the full saved request result', async function (this: BotWorld) {
  await seeRequestResult(this, BOT_FIXTURE_REPLY);
});

async function seeRequestResult(world: BotWorld, text: string) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const item = await world.app.do({ cmd: 'a11y', label: text });
      assert.match(item, /^ok /);
      return;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes('nothing labelled') || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
}

type TaskWorld = BotWorld & {
  taskBot?: string; taskOrigin?: string; taskThread?: string; taskId?: string;
  heldTask?: Awaited<ReturnType<GpuiDriver['holdManagedBotReply']>>;
};

async function openTaskManagement(world: TaskWorld) {
  const hasManagement = await world.app.do({ cmd: 'a11y', label: 'Manage Bot tasks' })
    .then(out => out.startsWith('ok '), () => false);
  await click(world, hasManagement ? 'Manage Bot tasks' : 'Background tasks');
}

When('I open a Bot conversation ready for a background task', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const ready = await this.app.withManagedRunner(async client => {
    const { bot } = await client.call<{ bot: { id: string } }>('bots.create', { name: '編集者' });
    const { conversation } = await client.call<{ conversation: { threadId: string } }>('bots.conversations.create', {
      botId: bot.id, operationId: 'original-task-chat',
    });
    return { botId: bot.id, origin: conversation.threadId };
  });
  this.taskBot = ready.botId;
  this.taskOrigin = ready.origin;
  await this.until('the originating conversation appears', d => d.sidebar.sections.some(
    section => section.threads.some(thread => thread.id === ready.origin)));
  await this.app.do({ cmd: 'open', id: ready.origin });
});

function rosterHasActiveTask(labels: WorkspaceButton[], name: string): boolean | undefined {
  const row = labels.filter(entry => entry.label === name && entry.role === 'Button')
    .sort((left, right) => left.x - right.x)[0];
  return row && labels.some(entry =>
    entry.role === null && entry.label === '1 active background task' && Math.abs(entry.y - row.y) < 20);
}

Then('the Bots list counts a running task for {string} until it finishes', async function (this: TaskWorld, bot: string) {
  assert.ok(this.app instanceof GpuiDriver && this.taskOrigin);
  const fixture = await this.app.holdManagedBotReply();
  const taskOrigin = this.taskOrigin;
  const driver = this.app;
  let taskThread: string | undefined;
  const waitForCount = async (shown: boolean) => {
    const deadline = Date.now() + 10_000;
    let labels: WorkspaceButton[] = [];
    do {
      labels = JSON.parse(await driver.do({ cmd: 'labels' })) as WorkspaceButton[];
      if (rosterHasActiveTask(labels, bot) === shown) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    const { threads } = await driver.withManagedRunner(client => client.call<{ threads: {
      title: string; id: string; status: string; startedBy?: unknown; botLink?: unknown;
    }[] }>('threads.list', { ids: [taskOrigin, taskThread], include: ['inbox', 'snoozed', 'archived'] }));
    const taskLabels = labels.filter(entry => entry.label === bot || /task/i.test(entry.label));
    assert.fail(`The Bots list should ${shown ? 'show' : 'clear'} the active task count for ${bot}. ${JSON.stringify({
      labels: taskLabels, threads: threads.map(({ title, id, status, startedBy, botLink }) => ({ title, id, status, startedBy, botLink })),
    })}`);
  };
  try {
    const { task } = await driver.withManagedRunner(client => client.call<{ task: { threadId: string } }>('bots.tasks.start', {
      threadId: taskOrigin, title: 'Roster check', brief: 'Suggest a heading', operationId: 'roster-running-task',
    }));
    taskThread = task.threadId;
    await fixture.wait();
    await waitForCount(true);
  } finally {
    fixture.release();
  }
  await waitForCount(false);
});

When('I start a background task from that conversation', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.until('the originating conversation is loaded', d =>
    d.selection?.id === this.taskOrigin && d.transcript.state === 'loaded');
  await openTaskManagement(this);
  await click(this, 'New background task');
  await this.app.do({ cmd: 'type', here: true, text: '見出し案\n背景で見出し案を考える' });
  await click(this, 'Save');
  this.taskThread = await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const { rows } = await client.call<{ rows: { id: string; threadId: string; sourceThreadId: string; title: string }[] }>(
        'bots.tasks.list', { botId: this.taskBot });
      const task = rows.find(row => row.title === '見出し案');
      if (task) {
        assert.equal(task.sourceThreadId, this.taskOrigin);
        const { result } = await client.call<{ result?: { whole: boolean; text: string } }>('bots.tasks.read', { taskId: task.id });
        if (result?.whole && result.text === BOT_FIXTURE_REPLY) return task.threadId;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('The isolated Bot background task did not finish');
  });
  assert.notEqual(this.taskThread, this.taskOrigin);
  await click(this, 'Open original conversation');
});

When("I open this Bot's background tasks", async function (this: TaskWorld) {
  await this.until('the originating conversation is loaded', d =>
    d.selection?.id === this.taskOrigin && d.transcript.state === 'loaded');
  await openTaskManagement(this);
});

async function openConversationTaskIsland(world: TaskWorld, label: string) {
  await click(world, label);
  world.profileUrl = await world.until('the conversation Task Island loads alongside the chat', dump =>
    dump.selection?.id === world.taskOrigin
      ? profilePages(dump).find(page => page.key.startsWith('owner-memory:') && !page.hidden && page.loading === false)?.key
      : undefined, 75_000);
}

When('I open the Task Island in the current Bot conversation', async function (this: TaskWorld) {
  await openConversationTaskIsland(this, 'Background tasks');
});

When('I start a task that asks before continuing', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.taskOrigin);
  const brief = 'Check the heading before continuing.';
  this.heldTask = await this.app.holdManagedBotReply(brief, true);
  const { task } = await this.app.withManagedRunner(client => client.call<{ task: { id: string; threadId: string } }>(
    'bots.tasks.start', { threadId: this.taskOrigin, title: 'Check the heading', brief, operationId: 'task-island-controls' }));
  this.taskId = task.id;
  this.taskThread = task.threadId;
});

When('I open the active Task Island in the current Bot conversation', async function (this: TaskWorld) {
  await openConversationTaskIsland(this, '1 active background task');
});

When('I approve the task and send a follow-up from the Task Island', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.heldTask && this.taskThread);
  await waitForOriginalMemory(this, '.bt-tlist-group[aria-label="Active"] .bt-tlist-title', 'Check the heading');
  await waitForOriginalMemory(this, '.bt-btask-cmd-code', 'printf task-island-fixture');
  await clickProfileSetting(this, 'Allow once');
  await this.heldTask.wait();
  const { events } = await this.app.withManagedRunner(client => client.call<{ events: PersistedEvent[] }>(
    'threads.events', { threadId: this.taskThread }));
  assert.ok(events.some(event => event.type === 'approval.resolved' && event.decision === 'allow'));
  await setProfileField(this, 'Sending to Check the heading', '見出し案をもう一つ追加してください。');
  await clickProfileSetting(this, 'Send');
  await waitForProfileSetting(this, 'document.querySelector(".bt-btask-ok")?.textContent.includes("Sent to background task")');
});

Then('I can stop the task from the Task Island', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.heldTask && this.taskId);
  try {
    await clickProfileSetting(this, 'Stop');
    await waitForOriginalMemory(this, '.bt-tlist-group[aria-label="Completed"]', 'Stopped');
    const { task } = await this.app.withManagedRunner(client => client.call<{ task: { state: { status: string } } }>(
      'bots.tasks.read', { taskId: this.taskId }));
    assert.equal(task.state.status, 'stopped');
  } finally {
    this.heldTask.release();
  }
});

When('I open the finished task in the Task Island', async function (this: TaskWorld) {
  const selector = '.bt-tlist-group[aria-label="Completed"] button[title="見出し案"]';
  await waitForProfileSetting(this, 'Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
});

Then('I read the full task reply alongside the same conversation', async function (this: TaskWorld) {
  await waitForOriginalMemory(this, '.bt-tread-bot', BOT_FIXTURE_REPLY);
  const dump = await this.app.dump();
  assert.equal(dump.selection?.id, this.taskOrigin);
  assert.equal(dump.composer.text, dailyBotDraft);
});

When('I close the conversation Task Island', async function (this: TaskWorld) {
  await click(this, 'Close tasks');
  await this.until('the conversation retains its draft when the Task Island closes', dump =>
    dump.selection?.id === this.taskOrigin && dump.composer.text === dailyBotDraft &&
      !profilePages(dump).some(page => page.key === this.profileUrl));
});

When('I read the background title check in the Group Task Island', async function (this: GroupWorld) {
  await click(this, 'Background tasks');
  this.profileUrl = await this.until('the Group Task Island loads alongside the chat', dump =>
    profilePages(dump).find(page => page.key.startsWith('owner-memory:') && !page.hidden && page.loading === false)?.key, 75_000);
  const selector = `.bt-tlist-group[aria-label="Completed"] button[title="${BOT_GROUP_TASK_FIXTURE_TITLE}"]`;
  await waitForProfileSetting(this, 'Boolean(document.querySelector(' + JSON.stringify(selector) + '))');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
  await waitForOriginalMemory(this, '.bt-tread-bot', BOT_FIXTURE_REPLY);
  await click(this, 'Close tasks');
  await this.until('the Group Task Island closes', dump => !profilePages(dump).some(page => page.key === this.profileUrl));
});

When('I read the saved background task result', async function (this: TaskWorld) {
  await click(this, 'Read task result');
});

Then("I can open the background task's own thread", async function (this: TaskWorld) {
  await click(this, 'Open task');
  await this.until('the background task has a separate selected thread', d =>
    d.selection && d.selection.id === this.taskThread && d.selection.id !== this.taskOrigin && d.transcript.state === 'loaded');
});

Then('I can return directly to its original conversation', async function (this: TaskWorld) {
  await click(this, 'Original conversation');
  await this.until('the original Bot thread opens from the background task', d =>
    d.selection?.id === this.taskOrigin && d.transcript.state === 'loaded');
});

Given('an Editor thread and a Team with Chief Writer are saved', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bot: editor } = await client.call<{ bot: { id: string } }>('bots.create', { name: 'Editor' });
    const { bot: writer } = await client.call<{ bot: { id: string } }>('bots.create', { name: 'Writer' });
    await client.call('bots.create', { name: 'Researcher' });
    const { team } = await client.call<{ team: { id: string; revision: number } }>('bots.teams.create', { title: 'Writing', memberIds: [writer.id] });
    await client.call('bots.teams.setChief', { teamId: team.id, expectedRevision: team.revision, botId: writer.id, main: true });
    const { thread } = await client.call<{ thread: { id: string } }>('bots.conversations.create', { botId: editor.id, operationId: randomUUID() });
    await client.call('threads.update', { threadId: thread.id, title: 'Editor inbox thread', titleBy: 'mike' });
  });
});

When('I open the Editor Bot from the thread header', async function (this: BotWorld) {
  await click(this, 'Show the Bot’s notes and settings');
});

When('I open the Teams page', async function (this: BotWorld) {
  await click(this, 'Teams');
});

Then('I can edit the grants for Chief {string}', async function (this: BotWorld, name: string) {
  await waitForTeamControl(this, `Edit grants for ${name}`);
});

When('another owner action adds {string} to {string}', async function (this: BotWorld, name: string, title: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const bot = (await chiefBots(this.app)).find(item => item.name === name);
  assert.ok(bot);
  await this.app.withManagedRunner(client => client.call('bots.teams.create', { title, memberIds: [bot.id] }));
});

When('another owner action archives {string}', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string; revision: number }[] }>('bots.list', {});
    const bot = bots.find(row => row.name === name);
    assert.ok(bot);
    await client.call('bots.archive', { botId: bot.id, expectedRevision: bot.revision });
  });
});

Then('the Team draft cannot be saved with that selection', async function (this: BotWorld) {
  const labels: { label: string; disabled?: boolean }[] = JSON.parse(await this.app.do({ cmd: 'labels' }));
  assert.equal(labels.find(row => row.label === 'Save')?.disabled, true);
});

async function waitForTeamControl(world: BotWorld, label: string) {
  const deadline = Date.now() + 12_000;
  do {
    const controls = await world.app.do({ cmd: 'labels' });
    if (typeof controls === 'string' && controls.includes(JSON.stringify(label))) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`No Team control named "${label}"`);
}

Then('the Team draft shows that {string} is no longer available', async function (this: BotWorld, name: string) {
  await waitForTeamControl(this, `Deselect unavailable Bot ${name}`);
});

When('I deselect {string} from the Team draft', async function (this: BotWorld, name: string) {
  await click(this, `Deselect unavailable Bot ${name}`);
});

When('I create the Bot team {string}', async function (this: BotWorld, title: string) {
  await click(this, 'Teams');
  await click(this, 'New team');
  await this.app.do({ cmd: 'type', here: true, text: title });
  await click(this, 'Save');
});

When('I start a Team draft named {string}', async function (this: BotWorld, title: string) {
  await click(this, 'Teams');
  await click(this, 'New team');
  await this.app.do({ cmd: 'type', here: true, text: title });
});

When('I select {string} for the Team draft', async function (this: BotWorld, bot: string) {
  await click(this, `Select ${bot}`);
});

When('I cancel the Team draft', async function (this: BotWorld) {
  await click(this, 'Cancel');
});

When('I save the Team draft', async function (this: BotWorld) {
  await click(this, 'Save');
});

Then('the isolated Runner still has no saved teams', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const { teams } = await this.app.withManagedRunner(client =>
    client.call<{ teams: unknown[] }>('bots.teams.list', {}));
  assert.deepEqual(teams, []);
});

async function checkTeamOrder(world: BotWorld, title: string, names: string, field: 'memberIds' | 'chiefIds') {
  assert.ok(world.app instanceof GpuiDriver);
  const bots = await chiefBots(world.app);
  const ids = names.split(', ').map(name => {
    const bot = bots.find(row => row.name === name);
    assert.ok(bot, `Missing Bot ${name}`);
    return bot.id;
  });
  await world.app.withManagedRunner(async client => {
    const deadline = Date.now() + 12_000;
    let actual: string[] | undefined;
    while (Date.now() < deadline) {
      const { teams } = await client.call<{ teams: { title: string; memberIds: string[]; chiefIds: string[] }[] }>('bots.teams.list', {});
      actual = teams.find(team => team.title === title)?.[field];
      if (actual?.length === ids.length && ids.every((id, at) => id === actual?.[at])) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.deepEqual(actual, ids, `${title} did not save ${field} in the expected order`);
  });
}

Then('the Team {string} has saved members {string}', async function (this: BotWorld, team: string, names: string) {
  await checkTeamOrder(this, team, names, 'memberIds');
});

Then('the Team {string} has Chiefs in saved order {string}', async function (this: BotWorld, team: string, names: string) {
  await checkTeamOrder(this, team, names, 'chiefIds');
});

When('I remove {string} from the Bot team', async function (this: BotWorld, bot: string) {
  await click(this, `Remove ${bot}`);
});

When('I add {string} as another Chief', async function (this: BotWorld, bot: string) {
  await click(this, `Add ${bot} as Chief`);
});

When('I move {string} to the first Chief position', async function (this: BotWorld, bot: string) {
  await click(this, `Make ${bot} primary Chief`);
});

When('I add {string} to the Bot team', async function (this: BotWorld, bot: string) {
  await click(this, `Add ${bot}`);
});

When('I appoint {string} as the first Chief', async function (this: BotWorld, bot: string) {
  await click(this, `Make ${bot} Chief`);
});

When('I replace the Chief with {string}', async function (this: BotWorld, bot: string) {
  await click(this, `Replace Chief with ${bot}`);
});

When('I add {string} to the team and appoint it as Chief in Japanese', async function (this: BotWorld, bot: string) {
  await click(this, `${bot}を追加`);
  await click(this, `${bot}をChiefにする`);
});

type ChiefGrantWorld = BotWorld & { editedChief?: string; editableBot?: string; managedGroup?: string };

async function waitForChiefGrantCard(world: ChiefGrantWorld, name: string) {
  await click(world, 'Edit grants for ' + name);
  world.profileUrl = await world.until('the Chief grants page is open', dump =>
    profilePages(dump).find(page => page.key.includes('/chief-grants?lang=') && !page.hidden && page.loading === false)?.key, 75_000);
}

When('I open the grant card for Chief {string} on team {string}', async function (this: ChiefGrantWorld, name: string, team: string) {
  await click(this, 'Teams');
  await click(this, team);
  this.editedChief = name;
  await waitForChiefGrantCard(this, name);
});

When('I reopen the grant card for Chief {string}', async function (this: ChiefGrantWorld, name: string) {
  await waitForChiefGrantCard(this, name);
});

async function checkChiefGrant(world: ChiefGrantWorld, title: string, select = false) {
  const expression = '(() => { const labels = document.querySelectorAll("label"); const label = Array.from(labels).find(item => item.textContent.trim() === '
    + JSON.stringify(title) + '); const input = label?.querySelector("input[type=checkbox]"); if (!input) return false; '
    + (select ? 'if (!input.checked) input.click(); ' : '') + 'return input.checked; })()';
  assert.equal(await profileValue(world, expression), true, title);
}

When('I allow the Chief to edit the role of {string} and manage {string}', async function (this: ChiefGrantWorld, bot: string, group: string) {
  this.editableBot = bot;
  this.managedGroup = group;
  await checkChiefGrant(this, 'Allow Edit Bots', true);
  assert.equal(await profileValue(this, 'document.querySelector("main").textContent.includes("Unassigned")'), false);
  await checkChiefGrant(this, bot, true);
  await checkChiefGrant(this, 'Role', true);
  await checkChiefGrant(this, 'Allow Manage Groups', true);
  await checkChiefGrant(this, group, true);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: 'button[type=submit]' }));
  await waitForProfileSetting(this, 'document.querySelector("[role=status]")?.textContent === "Grants saved."');
});

Then('the Runner has saved only the selected Chief grants', async function (this: ChiefGrantWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { teams } = await client.call<{ teams: Team[] }>('bots.teams.list', {});
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    const { groups } = await client.call<{ groups: { id: string; title: string }[] }>('bots.groups.list', {});
    const chief = bots.find(row => row.name === this.editedChief);
    const writer = bots.find(row => row.name === this.editableBot);
    const group = groups.find(row => row.title === this.managedGroup);
    assert.ok(chief && writer && group);
    const team = teams.find(row => row.chiefIds.includes(chief.id));
    assert.deepEqual(team?.grantByChief[chief.id], {
      updateOtherBot: { botIds: [writer.id], fields: ['role'] },
      updateGroup: { groupIds: [group.id] },
    });
  });
});

When('I close the Chief grant card', async function (this: ChiefGrantWorld) {
  await click(this, 'Close Chief grants');
});

Then('the grant card still shows the saved Bot, field and Group', async function (this: ChiefGrantWorld) {
  assert.ok(this.editableBot && this.managedGroup);
  await checkChiefGrant(this, this.editableBot);
  await checkChiefGrant(this, 'Role');
  await checkChiefGrant(this, this.managedGroup);
});

Then('{string} is the Chief of the Bot team', async function (this: BotWorld, bot: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const deadline = Date.now() + 15_000;
  await this.app.withManagedRunner(async client => {
    while (Date.now() < deadline) {
      const { teams } = await client.call<{ teams: { chiefIds: string[] }[] }>('bots.teams.list', {});
      const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
      const chief = bots.find(row => row.name === bot);
      if (teams.length === 1 && teams[0].chiefIds.length === 1 && teams[0].chiefIds[0] === chief?.id) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail(`No team had ${bot} as its Chief.`);
  });
});

type GroupWorld = ExecutionWorld & {
  groupId?: string;
  groupNotice?: string;
  heldGroupTask?: Awaited<ReturnType<GpuiDriver['holdManagedBotReply']>>;
};

When('I hold the Group background task reply', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  this.heldGroupTask = await this.app.holdManagedBotReply(BOT_GROUP_TASK_FIXTURE_BRIEF);
});

Then('the Bots list counts the running task for Group {string} and excludes it from {string}', async function (
  this: GroupWorld, group: string, member: string,
) {
  assert.ok(this.heldGroupTask);
  const task = this.heldGroupTask;
  const waitForCounts = async (running: boolean) => {
    const deadline = Date.now() + 10_000;
    let labels: WorkspaceButton[] = [];
    do {
      labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as WorkspaceButton[];
      if (rosterHasActiveTask(labels, group) === running && rosterHasActiveTask(labels, member) === false) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    const relevant = labels.filter(entry => entry.label === group || entry.label === member || /task/i.test(entry.label));
    assert.fail(`The task count for ${group} should be ${running ? 'visible' : 'clear'} and ${member} should stay clear. ${JSON.stringify(relevant)}`);
  };
  try {
    await task.wait();
    await waitForCounts(true);
  } finally {
    task.release();
  }
  await waitForCounts(false);
});

When('I rename {string} to {string} from another owner connection', async function (this: GroupWorld, oldTitle: string, title: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { groups } = await client.call<{ groups: { id: string; title: string; revision: number }[] }>('bots.groups.list', {});
    const group = groups.find(row => row.title === oldTitle);
    assert.ok(group);
    await client.call('bots.groups.update', { groupId: group.id, expectedRevision: group.revision, changes: { title } });
  });
});

When('I create a Group called {string} with {string}', async function (this: GroupWorld, title: string, bot: string) {
  await click(this, 'Groups');
  await click(this, 'New group');
  await this.app.do({ cmd: 'type', here: true, text: title });
  await click(this, `Add ${bot}`);
  await click(this, 'Save group');
});

When('I create a Group called {string} on team {string} with {string}', async function (this: GroupWorld, title: string, team: string, bot: string) {
  await click(this, 'Groups');
  await click(this, 'New group');
  await this.app.do({ cmd: 'type', here: true, text: title });
  await click(this, team);
  await click(this, `Add ${bot}`);
  await click(this, 'Save group');
});

When('I change the Group administrator using {string}', async function (this: GroupWorld, action: string) {
  await click(this, 'Group settings');
  await click(this, action);
  await click(this, 'Save group');
});

Then('the Group has no administrator', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { groups } = await client.call<{ groups: { adminId: string | null }[] }>('bots.groups.list', { optionalAdmin: true });
    assert.equal(groups.length, 1);
    assert.equal(groups[0].adminId, null);
  });
});

Then('{string} is the Group administrator again', async function (this: GroupWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { groups } = await client.call<{ groups: { adminId: string | null }[] }>('bots.groups.list', { optionalAdmin: true });
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    const botId = bots.find(row => row.name === name)?.id;
    assert.ok(botId);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].adminId, botId);
  });
});

When('I enable automatic memory and save Group instructions {string} with a working folder', async function (this: GroupWorld, notice: string) {
  this.workFolder = process.env.TB_GROUP_SETTINGS_WORK_FOLDER;
  assert.ok(this.workFolder);
  this.groupNotice = notice;
  await click(this, 'Group settings');
  this.profileUrl = await this.until('the original Group settings panel is loaded', dump =>
    profilePages(dump).find(page => page.key.startsWith('http://127.0.0.1:') && page.key.includes('/group-settings?lang=')
      && !page.hidden && page.loading === false)?.key, 75_000);
  await waitForProfileSetting(this, 'document.querySelectorAll(".bt-set-card").length >= 7');
  const input = profileField('Group notice');
  await profileValue(this, input + '.focus();' + input + '.select()');
  await this.app.do({ cmd: 'webPanel', do: 'focus', key: this.profileUrl });
  await this.until('the Group settings have the keyboard', dump => profilePages(dump).some(page => page.key === this.profileUrl && page.hasKeyboard));
  await this.app.do({ cmd: 'native-keys', text: notice });
  await profileValue(this, input + '.blur()');
  await waitForProfileSetting(this, input + '.value === ' + JSON.stringify(notice) + ' && !document.querySelector("[role=status]")');
  await clickProfileSetting(this, 'Choose a folder…');
  await waitForProfileSetting(this, 'document.querySelector("main")?.textContent.includes(' + JSON.stringify(this.workFolder) + ')');
  await clickProfileSetting(this, 'Automatic memory');
  await waitForProfileSetting(this, `document.querySelector("button[aria-label='Automatic memory']")?.getAttribute("aria-checked") === "true"`);
  await clickProfileSetting(this, 'Unset');
  await waitForProfileSetting(this, 'document.querySelector(".bt-bs-sub")?.textContent.includes("No admin")');
  await clickProfileSetting(this, 'Make admin');
  await waitForProfileSetting(this, 'document.querySelector(".bt-bs-sub")?.textContent.includes("Admin Writer")');
  for (const option of ['Pin', 'Hide from sidebar']) {
    const toggle = `document.querySelector("button[aria-label='${option}']")?.getAttribute("aria-checked")`;
    await clickProfileSetting(this, option);
    await waitForProfileSetting(this, toggle + ' === "true"');
    await clickProfileSetting(this, option);
    await waitForProfileSetting(this, toggle + ' === "false"');
  }
  await click(this, 'Close Group settings');
  await click(this, 'Group details');
  this.profileUrl = await this.until('the original Group details panel is loaded', dump =>
    profilePages(dump).find(page => page.key.includes('/group-settings?lang=') && !page.hidden && page.loading === false)?.key);
  await waitForProfileSetting(this, 'document.querySelector(".bt-gs-notice")?.textContent === ' + JSON.stringify(notice));
  await waitForProfileSetting(this, 'Array.from(document.querySelectorAll("h3")).some(node => node.textContent === "Shared to-do")');
  await click(this, 'Close Group settings');
});

Then('the Group call used its saved settings', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.groupId && this.workFolder && this.groupNotice);
  await this.app.withManagedRunner(async client => {
    const { group, threads } = await client.call<{
      group: { autoMemory?: boolean; notice?: string; workFolder?: string; adminId: string };
      threads: Record<string, { threadId: string }>;
    }>('bots.groups.read', { groupId: this.groupId });
    assert.equal(group.autoMemory, true);
    assert.equal(group.notice, this.groupNotice);
    assert.equal(group.workFolder, this.workFolder);
    const { threads: memberThreads } = await client.call<{ threads: { cwd: string }[] }>(
      'threads.list', { ids: [threads[group.adminId]?.threadId] },
    );
    assert.equal(memberThreads[0]?.cwd, this.workFolder);
  });
});

Then('the Group shows its working update and keeps an automatic note', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.groupId);
  const scope = { kind: 'group', id: this.groupId };
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const { notes } = await client.call<{ notes: { text: string }[] }>('bots.memory.scope.read', { scope });
      if (notes.some(note => note.text === BOT_GROUP_FIXTURE_NOTE)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The Group did not keep the automatic note.');
  });
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
  assert.ok(labels.some(row => row.label === BOT_GROUP_FIXTURE_UPDATE), 'The saved update is visible in the Group.');
});

When('I save {int} Group history posts matching {string}', async function (this: GroupWorld, count: number, keyword: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { groups } = await client.call<{ groups: { id: string }[] }>('bots.groups.list', {});
    assert.equal(groups.length, 1);
    const groupId = groups[0].id;
    await client.call('bots.groups.stop', { groupId });
    for (let i = 0; i < count; i += 1) {
      await client.call('bots.groups.post', { groupId, text: `${keyword} item ${i}`, operationId: `history-${i}` });
    }
  });
});

When('I search Group history for {string}', async function (this: GroupWorld, keyword: string) {
  await click(this, 'Search Group history');
  await this.app.do({ cmd: 'type', here: true, text: keyword });
  await click(this, 'Search history');
});

Then('the Group history offers older results', async function (this: GroupWorld) {
  const deadline = Date.now() + 10_000;
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string; disabled?: boolean }[];
    if (labels.some(row => row.label === 'Older results' && !row.disabled)) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The Group search did not offer an older page.');
});

When('I open the older Group search results', async function (this: GroupWorld) {
  await click(this, 'Older results');
});

Then('the Group search shows {string}', async function (this: GroupWorld, line: string) {
  // The older row is below the first twenty, so scroll the Group pane there.
  const deadline = Date.now() + 10_000;
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    if (labels.some(row => row.label === line)) return;
    await this.app.do({ cmd: 'point', x: 620, y: 665, scrollY: -500 });
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`The Group search did not show "${line}".`);
});

When('I post {string} to the Group', async function (this: GroupWorld, body: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await click(this, 'Group message');
  await this.app.do({ cmd: 'type', here: true, text: body });
  await click(this, 'Post to group');
  this.groupId = await this.app.withManagedRunner(async client => {
    const { groups } = await client.call<{ groups: { id: string }[] }>('bots.groups.list', { optionalAdmin: true });
    assert.equal(groups.length, 1);
    return groups[0].id;
  });
});

Then('the Group has the full saved reply', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  assert.ok(this.groupId);
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const { events } = await client.call<{ events: { kind: string; seq: number }[] }>('bots.groups.read', { groupId: this.groupId, optionalAdmin: true });
      const result = events.find(event => event.kind === 'result');
      if (result) {
        const reply = await client.call<{ text: string; whole: boolean }>('bots.groups.result', { groupId: this.groupId, seq: result.seq });
        assert.deepEqual(reply, { text: BOT_FIXTURE_REPLY, whole: true });
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The Group did not save the member’s reply.');
  });
});

When("I approve the Group's reply as a note", async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  assert.ok(this.groupId);
  await click(this, 'Review as note');
  const scope = { kind: 'group', id: this.groupId };
  await this.app.withManagedRunner(async client => {
    const { notes } = await client.call<{ notes: unknown[] }>('bots.memory.scope.read', { scope });
    assert.deepEqual(notes, [], 'opening the draft does not save it');
  });
  await click(this, 'Approve note');
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const { notes } = await client.call<{ notes: { text: string }[] }>('bots.memory.scope.read', { scope });
      if (notes.length === 1 && BOT_FIXTURE_REPLY.startsWith(notes[0].text)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The approved Group note was not saved.');
  });
});

Then('the Group memory has one approved note from the reply', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  assert.ok(this.groupId);
  await this.app.withManagedRunner(async client => {
    const scope = { kind: 'group', id: this.groupId };
    const { notes } = await client.call<{ notes: { text: string }[] }>('bots.memory.scope.read', { scope });
    assert.equal(notes.length, 1);
    assert.ok(notes[0].text.length > 0 && BOT_FIXTURE_REPLY.startsWith(notes[0].text));
  });
});

When("I stop the Group's work", async function (this: GroupWorld) {
  await click(this, 'Stop work');
});

Then('the Group can be resumed', async function (this: GroupWorld) {
  await click(this, 'Resume');
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const { frozen } = await client.call<{ frozen: boolean }>('bots.groups.read', { groupId: this.groupId });
      if (!frozen) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The Group remained stopped.');
  });
});

When('I schedule a new Bot conversation saying {string}', async function (this: BotWorld, body: string) {
  await click(this, 'Schedule a new conversation');
  await this.app.do({ cmd: 'type', here: true, text: body });
  await click(this, 'Save the schedule (Return)');
});

When('I schedule this Bot conversation saying {string}', async function (this: BotWorld, body: string) {
  await click(this, 'Schedule this conversation');
  await this.app.do({ cmd: 'type', here: true, text: body });
  await click(this, 'Save the schedule (Return)');
});

Then('the schedule belongs to the same Bot conversation and the draft is still open', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.firstBotThread);
  const driver = this.app;
  const deadline = Date.now() + 10_000;
  do {
    const { schedules } = await driver.withManagedRunner(client => client.call<{ schedules: { botTarget?: { kind: string; threadId: string } }[] }>('bots.schedules.list', {}));
    const dump = await driver.dump();
    if (schedules.some(row => row.botTarget?.kind === 'conversation' && row.botTarget.threadId === this.firstBotThread)
      && dump.selection?.id === this.firstBotThread && dump.composer.text === dailyBotDraft) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The schedule or the original conversation draft was not found.');
});


When('I open the original conversation schedule panel', async function (this: BotWorld) {
  await click(this, 'Scheduled tasks');
  this.profileUrl = await this.until('the conversation schedule panel to load', dump =>
    profilePages(dump).find(page => page.key.startsWith('owner-memory:') && !page.hidden && page.loading === false)?.key,
  75_000);
  await waitForProfileSetting(this, 'Boolean(document.querySelector(".tb-conversation-schedules"))');
});

Then('the original conversation schedule panel is open', async function (this: BotWorld) {
  assert.ok(this.firstBotThread);
  this.profileUrl = await this.until('the linked conversation schedule panel to load', dump =>
    dump.selection?.id === this.firstBotThread
      ? profilePages(dump).find(page => page.key.startsWith('owner-memory:') && !page.hidden && page.loading === false)?.key
      : undefined,
  75_000);
  await waitForProfileSetting(this, 'Boolean(document.querySelector(".tb-conversation-schedules"))');
});

async function setProfileField(world: BotWorld, label: string, text: string) {
  await waitForProfileSetting(world, `(() => {
    const field = document.querySelector('[aria-label="' + ${JSON.stringify(label)} + '"]');
    if (!field || field.disabled) return false;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set;
    if (!setter) return false;
    setter.call(field, ${JSON.stringify(text)});
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    return true;
  })()`);
}

When('I open the original workspace schedule list', async function (this: BotWorld) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, 'Bot schedules');
  this.profileUrl = await this.until('the workspace schedule list to load', dump =>
    profilePages(dump).find(page => page.key.includes('/conversation-schedules?lang=') && !page.hidden && page.loading === false)?.key,
  75_000);
  await waitForOriginalMemory(this, '.tb-conversation-schedules', 'No scheduled tasks yet.');
});

When('I open the original workspace schedule list in Japanese', async function (this: BotWorld) {
  await this.app.do({ cmd: 'settings', close: true });
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, 'Botの予約');
  this.profileUrl = await this.until('the Japanese workspace schedule list to load', dump =>
    profilePages(dump).find(page => page.key.includes('/conversation-schedules?lang=ja') && !page.hidden && page.loading === false)?.key,
  75_000);
  await waitForOriginalMemory(this, '.tb-conversation-schedules', '定期タスクはまだありません。');
});

Then('the daily reservation form shows the Japanese Runner time zone', async function (this: BotWorld) {
  await clickProfileSetting(this, '新しいタスク');
  await clickProfileSetting(this, '毎日');
  await waitForProfileSetting(this, 'Boolean(document.querySelector(\'input[placeholder="Runnerのタイムゾーン"]\'))');
});

Then('the Bot task controls are available in Japanese', async function (this: BotWorld) {
  await this.app.do({ cmd: 'settings', close: true });
  await click(this, 'タスク一覧を更新');
  assert.match(await this.app.do({ cmd: 'a11y', label: '新しいバックグラウンドタスク' }), /^ok /);
});

const elapsedReservationTitle = 'Review the elapsed reservation';

When('I create a reservation that repeats every seven minutes', async function (this: BotWorld) {
  await clickProfileSetting(this, 'New task');
  await setProfileField(this, 'Name', elapsedReservationTitle);
  await setProfileField(this, 'What to do', 'Prepare a short summary');
  await clickProfileSetting(this, 'Repeat');
  await setProfileField(this, 'Unit', 'minutes');
  await setProfileField(this, 'How many', '7');
  await clickProfileSetting(this, 'Create task');
  await waitForOriginalMemory(this, '.bt-task-copy', 'Every 7 minutes');
});

async function elapsedReservation(world: BotWorld) {
  assert.ok(world.app instanceof GpuiDriver);
  const { schedules } = await world.app.withManagedRunner(client => client.call<{ schedules: import('../../runner/src/protocol.ts').Schedule[] }>('bots.schedules.list', {}));
  return schedules.find(row => row.title === elapsedReservationTitle);
}

Then('the saved reservation has the workspace Bot as its destination', async function (this: BotWorld) {
  const row = await elapsedReservation(this);
  assert.equal(row?.botTarget?.kind, 'newConversation');
  assert.equal(row?.botTiming?.everySeconds, 420);
  assert.equal(row?.botTiming?.firstRunAt, row?.nextRunAt);
});

Then('the saved reservation belongs to the current Bot conversation', async function (this: BotWorld) {
  const row = await elapsedReservation(this);
  assert.equal(row?.botTarget?.kind, 'conversation');
  assert.equal(row?.botTarget?.threadId, (await this.app.dump()).selection?.id);
  assert.equal(row?.botTiming?.everySeconds, 420);
});

Then('the saved reservation belongs to the Group', async function (this: BotWorld) {
  const row = await elapsedReservation(this);
  assert.equal(row?.botTarget?.kind, 'group');
  assert.equal(row?.botTiming?.everySeconds, 420);
});

When('I reopen the workspace list for the elapsed reservation', async function (this: BotWorld) {
  await click(this, 'Teams');
  await click(this, 'Bot schedules');
  this.profileUrl = await this.until('the workspace schedule list to reopen', dump =>
    profilePages(dump).find(page => page.key.includes('/conversation-schedules?lang=') && !page.hidden && page.loading === false)?.key,
  75_000);
  await waitForOriginalMemory(this, '.bt-task-copy', 'Every 7 minutes');
});

When('I edit, pause and delete the elapsed reservation', async function (this: BotWorld) {
  await clickProfileSetting(this, 'Edit task');
  await setProfileField(this, 'How many', '11');
  await clickProfileSetting(this, 'Save task');
  await waitForOriginalMemory(this, '.bt-task-copy', 'Every 11 minutes');
  await clickProfileSetting(this, 'Pause task');
  await waitForProfileSetting(this, 'Boolean(document.querySelector(`button[aria-label="Resume task"]`))');
  const paused = await elapsedReservation(this);
  assert.equal(paused?.paused, true);
  assert.equal(paused.botTiming?.everySeconds, 660);
  assert.equal(paused.nextRunAt, undefined);
  await clickProfileSetting(this, 'Delete task');
  await clickProfileSetting(this, 'Click again to delete');
  await waitForOriginalMemory(this, '.tb-conversation-schedules', 'No scheduled tasks yet.');
});

Then('the elapsed reservation is removed from the Runner', async function (this: BotWorld) {
  assert.equal(await elapsedReservation(this), undefined);
});

When('I create and pause a reservation for the workspace Bot', async function (this: BotWorld) {
  await clickProfileSetting(this, 'New task');
  await setProfileField(this, 'Name', 'Read the workspace draft');
  await setProfileField(this, 'What to do', 'Prepare a short summary');
  await clickProfileSetting(this, 'Create task');
  await waitForOriginalMemory(this, '.bt-task-title', 'Read the workspace draft');
  await clickProfileSetting(this, 'Pause task');
  await waitForProfileSetting(this, 'Boolean(document.querySelector(\'button[aria-label="Resume task"]\'))');
});

Then('the paused reservation starts a new conversation with {string}', async function (this: BotWorld, botName: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const { bots, schedules } = await this.app.withManagedRunner(async client => ({
    bots: (await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {})).bots,
    schedules: (await client.call<{ schedules: { paused: boolean; title: string; botTarget?: { kind: string; botId?: string } }[] }>(
      'bots.schedules.list', {})).schedules,
  }));
  const bot = bots.find(item => item.name === botName);
  assert.ok(bot);
  assert.deepEqual(schedules.find(row => row.title === 'Read the workspace draft')?.botTarget, { kind: 'newConversation', botId: bot.id });
  assert.equal(schedules.find(row => row.title === 'Read the workspace draft')?.paused, true);
});

When('I create, rename and pause a schedule in the conversation panel', async function (this: BotWorld) {
  await clickProfileSetting(this, 'New task');
  await setProfileField(this, 'Name', 'Read the daily draft');
  await setProfileField(this, 'What to do', 'Prepare a short summary');
  await clickProfileSetting(this, 'Create task');
  await waitForProfileSetting(this, 'document.querySelector(".bt-task-title")?.textContent === "Read the daily draft"');
  await clickProfileSetting(this, 'Edit task');
  await setProfileField(this, 'Name', 'Read the revised draft');
  await clickProfileSetting(this, 'Save task');
  await waitForProfileSetting(this, 'document.querySelector(".bt-task-title")?.textContent === "Read the revised draft"');
  await clickProfileSetting(this, 'Pause task');
  await waitForProfileSetting(this, 'Array.from(document.querySelectorAll("button")).some(button => button.getAttribute("aria-label") === "Resume task")');
  await click(this, 'Close schedules');
  await this.until('the conversation schedule panel to close', dump =>
    !profilePages(dump).some(page => page.key === this.profileUrl && !page.hidden));
});

type SavedScopedSchedule = { title: string; paused: boolean; botTarget?: { kind: string; threadId?: string; groupId?: string } };

Then('the paused schedule and the draft still belong to this Bot conversation', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.firstBotThread);
  const { schedules } = await this.app.withManagedRunner(client => client.call<{ schedules: SavedScopedSchedule[] }>('bots.schedules.list', {}));
  assert.equal(schedules.length, 1);
  assert.equal(schedules[0].title, 'Read the revised draft');
  assert.equal(schedules[0].paused, true);
  assert.equal(schedules[0].botTarget?.kind, 'conversation');
  assert.equal(schedules[0].botTarget?.threadId, this.firstBotThread);
  await this.until('the original Bot draft remains after closing scheduled tasks', dump =>
    dump.selection?.id === this.firstBotThread && dump.composer.text === dailyBotDraft);
});

Then('the paused schedule belongs to the Group {string}', async function (this: GroupWorld, title: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { groups } = await client.call<{ groups: { id: string; title: string }[] }>('bots.groups.list', {});
    const group = groups.find(group => group.title === title);
    assert.ok(group);
    this.groupId = group.id;
    const { schedules } = await client.call<{ schedules: SavedScopedSchedule[] }>('bots.schedules.list', {});
    assert.equal(schedules.length, 1);
    assert.equal(schedules[0].title, 'Read the revised draft');
    assert.equal(schedules[0].paused, true);
    assert.deepEqual(schedules[0].botTarget, { kind: 'group', groupId: group.id });
  });
});

When('I run the saved Bot schedule now', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    const editorOpen = labels.some(item => item.label === 'Save the schedule (Return)');
    if (!editorOpen) {
      const saved = await this.app.withManagedRunner(client =>
        client.call<{ schedules: unknown[] }>('bots.schedules.list', {}));
      if (saved.schedules.length) {
        await click(this, 'Bot schedules');
        await click(this, 'Run now');
        return;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('The Bot schedule editor did not finish saving.');
});

Then('the scheduled message ran in a new conversation with {string}', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    const bot = bots.find(row => row.name === name);
    assert.ok(bot);
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const { schedules } = await client.call<{ schedules: {
        botTarget: { kind: string; botId: string };
        lastRun?: { outcome: string; threadId?: string; botSettingsRevision?: number };
      }[] }>('bots.schedules.list', {});
      const row = schedules[0];
      if (row?.lastRun?.outcome === 'sent') {
        assert.deepEqual(row.botTarget, { kind: 'newConversation', botId: bot.id });
        const { conversations } = await client.call<{ conversations: { threadId: string }[] }>('bots.get', { botId: bot.id });
        assert.deepEqual(conversations.map(row => row.threadId), [row.lastRun.threadId]);
        assert.equal(row.lastRun.botSettingsRevision, 1);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The saved Bot schedule did not start its conversation.');
  });
});

const beforeMemory = 'ここまで草稿';
const afterMemory = 'と追記';

When('I start a draft in the second Bot conversation', async function (this: BotWorld) {
  await this.until('the second Bot conversation', dump => dump.selection?.id === this.secondBotThread);
  await this.app.do({ cmd: 'type', text: beforeMemory });
  await this.until('the Bot draft in the composer', dump => dump.selection?.id === this.secondBotThread && dump.composer.text === beforeMemory);
});

When('I start a draft in the Group conversation', async function (this: GroupWorld) {
  await click(this, 'Group message');
  await this.app.do({ cmd: 'type', here: true, text: beforeMemory });
});

async function waitForConversationMemory(world: BotWorld) {
  world.profileUrl = await world.until('the private conversation Memory page', dump =>
    profilePages(dump).find(page => page.key.startsWith('owner-memory:') && !page.hidden && page.loading === false)?.key, 75_000);
  assert.match(world.profileUrl, /^owner-memory:\d+$/);
  const page = profilePages(await world.app.dump()).find(candidate => candidate.key === world.profileUrl) as
    (ProfilePage & { address: string; url: string }) | undefined;
  assert.ok(page);
  assert.equal(page.address, '');
  assert.equal(page.url, world.profileUrl);
}

When('I open conversation Memory from the thread menu', async function (this: BotWorld) {
  await click(this, 'More');
  await click(this, 'Open memory');
  await waitForConversationMemory(this);
});

When('I open conversation Memory from the Group details', async function (this: GroupWorld) {
  await click(this, 'Memory');
  await waitForConversationMemory(this);
});

Then('the private Memory page shows {string}', async function (this: BotWorld, note: string) {
  const key = this.profileUrl;
  const selector = '[aria-label="Memory options"]';
  const deadline = Date.now() + 12_000;
  for (;;) {
    if (await profileValue(this, `Boolean(document.querySelector(${JSON.stringify(selector)}))`)) break;
    if (Date.now() >= deadline) assert.fail('The original Memory controls did not mount');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key, selector }));
  const buttons = 'Array.from(document.querySelectorAll(".bt-mem-head button,[role=menuitem]"))';
  assert.equal(await profileValue(this, `(() => {
    const entry = (${buttons}).find(b => /All entries/.test(b.textContent ?? ""));
    if (!entry) return false;
    entry.click();
    return true;
  })()`), true);
  for (;;) {
    if (await profileValue(this, `document.body.innerText.includes(${JSON.stringify(note)})`)) return;
    if (Date.now() >= deadline) assert.fail('Memory did not render the saved note');
    await new Promise(resolve => setTimeout(resolve, 100));
  }
});

When("I set the note's pin from its Memory row", async function (this: BotWorld) {
  const selector = '.bt-mem-entry button[aria-label="Pin"]';
  const pinned = '.bt-mem-entry button[aria-label="Unpin"]';
  await waitForOriginalMemory(this, pinned, '');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: pinned }));
  await waitForOriginalMemory(this, selector, '');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
  await waitForOriginalMemory(this, pinned, '');
});

When('I move the note to Team memory from its Memory row', async function (this: BotWorld) {
  const selector = '.bt-mem-entry button[aria-haspopup="menu"]';
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
  await waitForOriginalMemory(this, '.bt-mem-move', 'Team memory');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-mem-move [role="menuitem"]:first-child' }));
});

When('I make the Team note available in every conversation', async function (this: BotWorld) {
  const selector = '.bt-mem-entry .bt-mem-place[title="Every conversation"]';
  await waitForOriginalMemory(this, selector, 'Every conversation');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
});

Then('Team memory shows the pinned note {string} on every conversation', async function (this: BotWorld, note: string) {
  const layer = '.bt-mem-entry .bt-mem-place[title="Only when needed"]';
  await waitForOriginalMemory(this, layer, 'Only when needed');
  assert.equal(await profileValue(this, `(() => {
    const entry = document.querySelector(${JSON.stringify(layer)})?.closest('.bt-mem-entry');
    return entry?.closest('section')?.querySelector('h3')?.textContent === 'Team memory' &&
      entry.querySelector('.bt-mem-entry-text')?.textContent === ${JSON.stringify(note)} &&
      entry.querySelector('[aria-label="Unpin"]')?.getAttribute('aria-pressed') === 'true';
  })()`), true);
});

async function waitForMemoryKeyboard(world: BotWorld) {
  try {
    await world.until('the same Memory dialog has the keyboard', dump =>
      profilePages(dump).some(page => page.key === world.profileUrl && !page.hidden && page.hasKeyboard));
  } catch (error) {
    const dump = await world.app.dump();
    const page = profilePages(dump).find(candidate => candidate.key === world.profileUrl) as
      (ProfilePage & { loads?: number; focusEvents?: number; placedThisFrame?: boolean; frame?: number[] }) | undefined;
    throw new Error(JSON.stringify({
      keyboard: (dump as { keyboard?: string }).keyboard,
      page: page && { hidden: page.hidden, loading: page.loading, loads: page.loads, hasKeyboard: page.hasKeyboard,
        focusEvents: page.focusEvents, placedThisFrame: page.placedThisFrame, frame: page.frame },
    }), { cause: error });
  }
}

When('I open Open Anything over conversation Memory', async function (this: BotWorld) {
  await waitForMemoryKeyboard(this);
  okValue(await this.app.do({ cmd: 'anything', open: true }));
  await this.until('search takes the keyboard from Memory', dump =>
    !!dump.anything && (dump as { keyboard?: string }).keyboard === 'app' &&
    profilePages(dump).some(page => page.key === this.profileUrl && page.hasKeyboard === false));
  await this.app.do({ cmd: 'native-keys', text: 'editor' });
  await this.until('the search field receives the keystrokes', dump => dump.anything?.query === 'editor');
});

Then('the same conversation Memory dialog has the keyboard again', async function (this: BotWorld) {
  await waitForMemoryKeyboard(this);
});

When('I close the conversation Memory dialog', async function (this: BotWorld) {
  await waitForMemoryKeyboard(this);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: 'button[aria-label="Close memory"]' }));
  await this.until('Memory leaves the web panel pool', dump => !profilePages(dump).some(page => page.key === this.profileUrl));
});

Then('the same Bot conversation receives my next keystrokes in its draft', async function (this: BotWorld) {
  await this.app.do({ cmd: 'native-keys', text: afterMemory });
  await this.until('the same Bot conversation keeps and extends its draft', dump =>
    dump.selection?.id === this.secondBotThread && dump.composer.text === beforeMemory + afterMemory);
});

Then('the Group composer can post its original draft and my next keystrokes', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  assert.ok(this.groupId);
  await this.app.do({ cmd: 'native-keys', text: afterMemory });
  await click(this, 'Post to group');
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const { events } = await client.call<{ events: { kind: string; text?: string }[] }>(
        'bots.groups.read', { groupId: this.groupId });
      if (events.some(event => event.kind === 'post' && event.text === beforeMemory + afterMemory)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The Group composer did not post its preserved draft and added text');
  });
});

const dailyBotDraft = '今日の草稿です\n見出しを考えています';

When('I mark that thread as the first Bot conversation', function (this: TaskWorld) {
  assert.ok(this.taskOrigin);
  this.firstBotThread = this.taskOrigin;
});

When('I prepare a background task in the second conversation of {string}', async function (this: TaskWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  assert.ok(this.secondBotThread);
  this.taskOrigin = this.secondBotThread;
  this.taskBot = await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { name: string; id: string }[] }>('bots.list', {});
    const bot = bots.find(candidate => candidate.name === name);
    assert.ok(bot);
    return bot.id;
  });
});

When('I write a two-line draft for the daily Bot actions', async function (this: BotWorld) {
  await this.app.do({ cmd: 'type', text: dailyBotDraft });
  const conversation = this.secondBotThread ?? this.firstBotThread;
  assert.ok(conversation);
  await this.until('the two-line draft is ready', dump =>
    dump.selection?.id === conversation && dump.composer.text === dailyBotDraft);
});

When('I go back to the Bot conversation named {string}', async function (this: BotWorld, name: string) {
  await click(this, `Back to ${name} (⌘[)`);
});

Then('the second Bot conversation still has my daily draft', async function (this: BotWorld) {
  const draft = await this.until('the original conversation and its untouched draft', dump =>
    dump.selection?.id === this.secondBotThread && dump.transcript.state === 'loaded' &&
    dump.composer.text === dailyBotDraft && dump);
  assert.equal(draft.homePage, null);
  assert.equal(draft.sidebar.mode, 'bots', 'The original conversation left the Bots workspace');
});

Then('the background task stays in the Bots workspace', async function (this: TaskWorld) {
  const dump = await this.app.dump();
  assert.ok(this.taskThread);
  assert.equal(dump.selection?.id, this.taskThread);
  assert.equal(dump.homePage, null);
  assert.equal(dump.sidebar.mode, 'bots', 'The separate task left the Bots workspace');
});

When('I add {string} and send the daily draft', async function (this: BotWorld, addition: string) {
  await this.app.do({ cmd: 'native-keys', text: addition });
  await this.until('the addition arrives in the original draft without refocusing', dump =>
    dump.selection?.id === this.secondBotThread && dump.composer.text === dailyBotDraft + addition);
  await this.app.do({ cmd: 'return' });
});

Then('the exact two-line draft and its reply are saved once in the second conversation', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.secondBotThread);
  const sent = dailyBotDraft + '、見出し案をください';
  const displayed = (text: string) => text.replace(/\s+/g, ' ');
  await this.until('the posted draft and new Bot reply are visible', dump => {
    if (dump.selection?.id !== this.secondBotThread) return false;
    const rows = dump.transcript.rows;
    const message = rows.findIndex(row => row.kind === 'user' && displayed(row.text) === displayed(sent));
    return message !== -1 && rows.slice(message + 1).some(row =>
      row.kind === 'assistant' && row.text.startsWith('日本語の見出し案。'));
  });
  const { events } = await this.app.withManagedRunner(client => client.call<{ events: PersistedEvent[] }>(
    'threads.events', { threadId: this.secondBotThread }));
  const messages = events.filter(event => event.type === 'user.message')
    .filter(event => displayed(event.text) === displayed(sent));
  assert.deepEqual(messages.map(event => event.text), [sent]);
  assert.ok(events.some(event => event.type === 'assistant.text' &&
    event.turnId === messages[0].turnId && event.text.startsWith('日本語の見出し案。')));
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Given, Then, When } from '@cucumber/cucumber';
import { GpuiDriver } from '../support/gpui.ts';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';
import { tempFolder } from '../support/temp.ts';
import type { Team } from '../../runner/src/bots/team-state.ts';
import {
  BOT_FIXTURE_REPLY, BOT_GROUP_FOLDER_PROBE, BOT_GROUP_FIXTURE_STEP, BOT_GROUP_FIXTURE_TRIGGER,
  BOT_GROUP_OWNER_RETRY_INPUT, BOT_GROUP_OWNER_RETRY_NOTE, BOT_GROUP_REVIEW_FIXTURE_NOTE,
  BOT_GROUP_TASK_FOLDER_APPROVAL_TITLE, BOT_GROUP_TASK_FOLDER_APPROVAL_TRIGGER,
  BOT_REVIEW_FIXTURE_INPUT, BOT_REVIEW_FIXTURE_REREAD, BOT_TASK_APPROVAL_REPLY, BOT_TASK_APPROVAL_TRIGGER,
  BOT_TASK_QUESTION_TRIGGER, BOT_TASK_SECRET_TRIGGER,
} from '../../runner/test/helpers/managed-runner.ts';

type BotWorld = ThreadbearWorld & { firstBotThread?: string; secondBotThread?: string; otherBotThread?: string; requestSource?: string; requestId?: string; attachment?: string; attachmentEvents?: unknown[]; profileUrl?: string; libraryPhoto?: string };
type CreationWorld = BotWorld & {
  createdBot?: { botId: string; threadId: string; conversationId: string };
  recordedAvatar?: { name: string; color?: string; avatar?: { shape?: string; image?: string } };
};

Given('the app is connected to an isolated Bot Runner', async function (this: BotWorld) {
  await this.until('the app connected to the Bot Runner', d => d.connection === 'connected', 30_000);
});

When('the isolated Bot Runner restarts', async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.restartManagedRunner();
});

Given('a Bot called {string} has two saved conversations', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  this.secondBotThread = await this.app.withManagedRunner(async client => {
    const { bot } = await client.call<{ bot: { id: string } }>('bots.create', { name });
    await client.call('bots.conversations.create', { botId: bot.id, operationId: randomUUID() });
    const { conversation } = await client.call<{ conversation: { threadId: string } }>('bots.conversations.create', {
      botId: bot.id, operationId: randomUUID(),
    });
    const other = await client.call<{ bot: { id: string } }>('bots.create', { name: '別の案内役' });
    const single = await client.call<{ conversation: { threadId: string } }>('bots.conversations.create', {
      botId: other.bot.id, operationId: randomUUID(),
    });
    this.otherBotThread = single.conversation.threadId;
    return conversation.threadId;
  });
});

When('I open {string} from the Bot roster', async function (this: BotWorld, name: string) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, name);
});

When('I choose its second saved conversation', async function (this: BotWorld) {
  await click(this, 'Conversation 2');
});

Then('that Bot conversation is open', async function (this: BotWorld) {
  assert.ok(this.secondBotThread);
  await this.until('the selected Bot conversation is open', dump =>
    dump.selection?.id === this.secondBotThread && dump.transcript.state === 'loaded');
});

Then("the other Bot's only conversation opens directly", async function (this: BotWorld) {
  assert.ok(this.otherBotThread);
  await this.until('the sole conversation opens directly', dump =>
    dump.selection?.id === this.otherBotThread && dump.transcript.state === 'loaded');
});

async function botNavigation(world: ThreadbearWorld, params: { expose?: boolean; hold?: boolean; release?: boolean } = {}) {
  return JSON.parse(okValue(await world.app.do({ cmd: 'mock', method: 'botNavigation', params }))) as
    { threadId: string; resolves: number; confirms: number; confirmAttempts: number; refreshed: boolean; holding: boolean };
}

Then('the Bot row is waiting for the Runner without confirming', async function (this: BotWorld) {
  const deadline = Date.now() + 1_500;
  for (;;) {
    const calls = await botNavigation(this);
    assert.equal(calls.confirmAttempts, 0);
    if (calls.refreshed) break;
    assert.ok(Date.now() < deadline, 'The Runner was not asked to refresh the missing row');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string; disabled?: boolean }[];
  assert.ok(labels.some(row => row.label === 'Editorial Bot, Waiting for the Runner…' && row.disabled));
});

When('I release the exact Bot conversation row', async function (this: BotWorld) {
  this.secondBotThread = (await botNavigation(this, { expose: true })).threadId;
});

Then('the exact Bot conversation opens with one confirmation', async function (this: BotWorld) {
  await this.until('the exact Bot conversation opens', dump =>
    dump.selection?.id === this.secondBotThread && dump.transcript.state === 'loaded');
  const calls = await botNavigation(this);
  assert.equal(calls.resolves, 1);
  assert.equal(calls.confirms, 1);
  assert.equal(calls.confirmAttempts, 1);
});

Then('the cancelled Bot conversation is neither confirmed nor opened', async function (this: BotWorld) {
  assert.ok(this.secondBotThread);
  // Let the broadcast pass through the native list-admission loop after Escape.
  await new Promise(resolve => setTimeout(resolve, 250));
  const calls = await botNavigation(this);
  assert.equal(calls.resolves, 1);
  assert.equal(calls.confirmAttempts, 0);
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string; disabled?: boolean }[];
  assert.ok(labels.some(row => row.label.startsWith('Editorial Bot') && !row.label.includes('Waiting for the Runner') && !row.disabled),
    `The Bot row should be actionable after Escape: ${JSON.stringify(labels)}`);
  await this.until('the cancelled transcript stays closed', dump => dump.selection?.id !== this.secondBotThread);
});

Given('the Runner is holding the next Bot confirmation reply', async function (this: BotWorld) {
  await botNavigation(this, { hold: true });
});

Then('the Runner has accepted one Bot confirmation and has not answered', async function (this: BotWorld) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const calls = await botNavigation(this);
    if (calls.holding) {
      assert.equal(calls.confirms, 1);
      assert.equal(calls.confirmAttempts, 1);
      return;
    }
    assert.ok(Date.now() < deadline, `The Runner did not hold a confirmation: ${JSON.stringify(calls)}`);
    await new Promise(resolve => setTimeout(resolve, 30));
  }
});

When('the Runner releases the Bot confirmation reply', async function (this: BotWorld) {
  await botNavigation(this, { release: true });
});

Then('the reply does not open the cancelled conversation or send again', async function (this: BotWorld) {
  await new Promise(resolve => setTimeout(resolve, 250));
  const calls = await botNavigation(this);
  assert.equal(calls.resolves, 1);
  assert.equal(calls.confirmAttempts, 1);
  assert.equal(calls.holding, false);
  await this.until('the cancelled transcript stays closed', dump => dump.selection?.id !== this.secondBotThread);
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
  await click(this, 'New Bot');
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

type ReviewWorld = BotWorld & { reviewBot?: string };

When('I start a memory review for the first conversation of {string}', async function (this: ReviewWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string; revision: number }[] }>('bots.list');
    const bot = bots.find(row => row.name === name);
    assert.ok(bot);
    const { conversations } = await client.call<{ conversations: { threadId: string }[] }>('bots.get', { botId: bot.id });
    const first = conversations[0];
    assert.ok(first);
    this.reviewBot = bot.id;
    this.firstBotThread = first.threadId;
    await client.call('threads.update', { threadId: first.threadId, accountId: 'claude-main', model: 'claude-haiku-5-5' });
    const binding = await client.call<{ bot: { revision: number } }>('bots.settings.conversationModel', {
      botId: bot.id, threadId: first.threadId, expectedRevision: bot.revision,
    });
    await client.call('bots.settings.automaticReview', {
      botId: bot.id, expectedRevision: binding.bot.revision, enabled: true, operationId: randomUUID(),
    });
    await client.call('threads.send', { threadId: first.threadId, text: BOT_REVIEW_FIXTURE_INPUT, queue: true });
  });
});

When("I open the Bot's Memory review tab", async function (this: BotWorld) {
  await click(this, 'Memory review');
});

Then('the isolated Runner has stored the memory review proposal {string}', async function (this: ReviewWorld, text: string) {
  assert.ok(this.app instanceof GpuiDriver && this.reviewBot && this.firstBotThread);
  const target = { botId: this.reviewBot, threadId: this.firstBotThread };
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 15_000;
    let unavailable: string | undefined;
    do {
      const result = await client.call<{ reports: { changes: { text?: string }[] }[]; unavailable?: string }>('bots.reviews.list', target);
      if (result.reports.some(report => report.changes.some(change => change.text === text))) return;
      unavailable = result.unavailable;
      await new Promise(resolve => setTimeout(resolve, 150));
    } while (Date.now() < deadline);
    assert.fail(`The isolated Runner did not save the proposal: ${text}${unavailable ? ` (${unavailable})` : ''}`);
  });
});

Then('I see the memory review proposal {string}', async function (this: BotWorld, text: string) {
  const deadline = Date.now() + 20_000;
  do {
    if ((await reviewLabels(this)).some(item => item.label === text)) return;
    await new Promise(resolve => setTimeout(resolve, 120));
  } while (Date.now() < deadline);
  assert.fail('The open memory review did not show ' + text);
});

When('I accept seven proposals through the isolated Runner', async function (this: ReviewWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.reviewBot && this.firstBotThread);
  const target = { botId: this.reviewBot, threadId: this.firstBotThread };
  await this.app.withManagedRunner(async client => {
    const { reports } = await client.call<{ reports: { id: string; changes: unknown[] }[] }>('bots.reviews.list', target);
    assert.equal(reports.length, 1);
    assert.equal(reports[0].changes.length, 8);
    for (let index = 1; index < 8; index++) {
      await client.call('bots.reviews.approve', { ...target, reportId: reports[0].id, index, operationId: randomUUID() });
    }
  });
  await click(this, 'Refresh reviews');
});

When('I accept the last memory review proposal from the app', async function (this: BotWorld) {
  const deadline = Date.now() + 12_000;
  do {
    const choices = (await reviewLabels(this)).filter(item => item.label === 'Accept');
    if (choices.length === 1 && !choices[0].disabled) { await click(this, 'Accept'); return; }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The last pending memory review proposal could not be accepted');
});

Then('the review list shows the saved approval while the next model answer is held', async function (this: ReviewWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.reviewBot && this.firstBotThread);
  const target = { botId: this.reviewBot, threadId: this.firstBotThread };
  const deadline = Date.now() + 12_000;
  do {
    const labels = await reviewLabels(this);
    assert.ok(!labels.some(row => row.label === BOT_REVIEW_FIXTURE_REREAD));
    if (!labels.some(row => row.label === 'Accept') && labels.some(row => row.label === 'Accepted · Add')) {
      const { reports } = await this.app.withManagedRunner(client => client.call<{ reports: { changes: { decision: string }[] }[] }>('bots.reviews.list', target));
      assert.equal(reports.length, 1);
      assert.deepEqual(reports[0].changes.map(change => change.decision), Array.from({ length: 8 }, () => 'approved'));
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The open review list did not show the saved approval');
});

When("I release the isolated Runner's next memory review answer", async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.releaseManagedBotReview();
});

async function reviewLabels(world: BotWorld): Promise<{ label: string; disabled?: boolean }[]> {
  return JSON.parse(await world.app.do({ cmd: 'labels' })) as { label: string; disabled?: boolean }[];
}

type ProfilePage = { key: string; hidden?: boolean; loading?: boolean; hasKeyboard?: boolean };
const profilePages = (dump: unknown) => (dump as { webPanels?: { pages?: ProfilePage[] } }).webPanels?.pages ?? [];

When('I open the original New Bot form', async function (this: BotWorld) {
  await click(this, 'Bots: assistants with their own settings and notes');
  await click(this, 'New Bot');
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
  await click(this, 'Open profile editor');
  this.profileUrl = await this.until('the original profile page laid out and loaded', dump =>
    profilePages(dump).find(page => page.key.startsWith('http://127.0.0.1:') && page.key.includes('/?lang=') && !page.hidden && page.loading === false)?.key,
  75_000);
});

Then('the original profile cards show the Bot {string}', async function (this: BotWorld, name: string) {
  for (const selector of ['[aria-label="Name"]', '[aria-label="Instructions"]', '.bt-mem-row-go']) {
    assert.equal(await profileValue(this, `Boolean(document.querySelector(${JSON.stringify(selector)})?.closest('.bt-set-card'))`), true);
  }
  assert.equal(await profileValue(this, 'getComputedStyle(document.querySelector(".bt-set-card")).borderRadius'), '12px');
  assert.equal(await profileValue(this, profileField('Name') + '.value'), name);
});

async function waitForOriginalSettings(world: BotWorld, description: string, query: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await profileValue(world, query) === true) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(description);
}

const settingsModel = '.bt-execution-picker .bt-model-trigger';

Then('the original settings cards follow the source order', async function (this: BotWorld) {
  await waitForOriginalSettings(this, 'The original settings cards are out of order',
    `Array.from(document.querySelectorAll('.bt-set-section > h3'), title => title.textContent).join('|') === 'Profile|Runs on|Model|Instructions|Memory'`);
});

When('I choose {string} in the Bot\'s original settings', async function (this: BotWorld, title: string) {
  await waitForOriginalSettings(this, 'The original model card did not load', `Boolean(document.querySelector('${settingsModel}'))`);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: settingsModel }));
  assert.equal(await profileValue(this, `(() => {
    const row = [...document.querySelectorAll('.bt-model-menu button')].find(button =>
      button.querySelector('.bt-menu-label')?.textContent === ${JSON.stringify(title)});
    row?.click();
    return Boolean(row);
  })()`), true);
  await originalSettingsShow(this, title);
});

async function originalSettingsShow(world: BotWorld, title: string) {
  await waitForOriginalSettings(world, `The original settings did not show ${title}`,
    `document.querySelector('${settingsModel} .bt-model-name')?.textContent === ${JSON.stringify(title)}`);
}

Then('the Bot\'s original settings show {string}', async function (this: BotWorld, title: string) {
  await originalSettingsShow(this, title);
});

When('I set High effort in the Bot\'s original settings', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: settingsModel }));
  await waitForOriginalSettings(this, 'The original effort slider did not open', 'Boolean(document.querySelector(".bt-effort-track"))');
  await profileValue(this, `document.querySelector('.bt-effort-track').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))`);
  assert.equal(await profileValue(this, `document.querySelector('.bt-effort-track')?.getAttribute('aria-valuetext')`), 'High');
});

When('I reset the Bot\'s original effort to Default', async function (this: BotWorld) {
  if (await profileValue(this, `document.querySelector('${settingsModel}')?.getAttribute('aria-expanded')`) !== 'true') {
    okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: settingsModel }));
  }
  await waitForOriginalSettings(this, 'The original reset control did not open', 'Boolean(document.querySelector(".bt-effort-reset:not([disabled])"))');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-effort-reset' }));
});

When('the next settings response is lost after acceptance', async function (this: BotWorld) {
  assert.equal(await profileValue(this, `(() => {
    const original = globalThis.fetch;
    let first;
    globalThis.fetch = async (input, init) => {
      const response = await original(input, init);
      if (input !== '/api/execution-settings' || init?.method !== 'PATCH' || !response.ok) return response;
      if (first !== undefined) {
        globalThis.fetch = original;
        document.documentElement.dataset.settingsRetry = first === init.body ? 'same' : 'different';
        return response;
      }
      const operation = JSON.parse(init.body);
      first = operation.operationId && operation.expectedRevision ? init.body : '';
      throw new TypeError('Synthetic settings response lost after acceptance');
    };
    return true;
  })()`), true);
});

Then('the original settings show that the save could not be confirmed', async function (this: BotWorld) {
  await waitForOriginalSettings(this, 'The original settings did not report the missing response',
    `document.querySelector('.bt-execution-status [role="alert"]')?.textContent === 'Could not confirm the Bot settings save.'`);
  assert.equal(await profileValue(this, `document.querySelector('.bt-execution-status').textContent.includes('Your draft:')`), true);
});

When('I retry the original settings save', async function (this: BotWorld) {
  const selector = '.bt-execution-status button[title="Retry"]';
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
});

Then('both requests used the same settings operation and revision', async function (this: BotWorld) {
  await waitForOriginalSettings(this, 'The settings retry did not reuse the exact request',
    `document.documentElement.dataset.settingsRetry === 'same' && !document.querySelector('.bt-execution-status [role="alert"]')`);
});

Then('the Bot {string} has the saved model {string} and effort {string}', async function (this: BotWorld, name: string, model: string, effort: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const driver = this.app;
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const { bots } = await driver.withManagedRunner(client => client.call<{
      bots: { name: string; modelBinding?: { model: string; effort?: string; useModelDefaultEffort?: boolean } }[];
    }>('bots.list', {}));
    const binding = bots.find(bot => bot.name === name)?.modelBinding;
    if (binding?.model === model &&
        (effort === 'default' ? binding.useModelDefaultEffort === true && binding.effort === undefined : binding.effort === effort)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`The Runner did not save ${model} and ${effort} for ${name}`);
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
  await addBotMemory(this, name, text);
});

When('I give the Bot {string} the expired note {string}', async function (this: BotWorld, name: string, text: string) {
  await addBotMemory(this, name, text, '2000-01-01');
});

When('I give the workspace Team the note {string}', async function (this: BotWorld, text: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { scopes } = await client.call<{ scopes: { kind: string; id: string }[] }>('bots.memory.scopes', {});
    const team = scopes.find(scope => scope.kind === 'team');
    assert.ok(team);
    const scope = { kind: 'team', id: team.id };
    const { revision } = await client.call<{ revision: string }>('bots.memory.scope.read', { scope });
    await client.call('bots.memory.scope.add', { scope, expectedRevision: revision, text, operationId: randomUUID() });
  });
});

function teamLayerRows(note: string) {
  return `Array.from(document.querySelectorAll('.bt-mem-entry')).filter(row => row.querySelector('.bt-mem-entry-text')?.textContent === ${JSON.stringify(note)})`;
}

Then('the Team note {string} shows {string}', async function (this: BotWorld, note: string, label: string) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const shown = await profileValue(this, `${teamLayerRows(note)}[0]?.querySelector('.bt-mem-place')?.textContent`);
    if (shown === label) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`The Team note did not show ${label}`);
});

When('I switch the Team layer for {string}', async function (this: BotWorld, note: string) {
  const selector = '.bt-mem-place';
  assert.equal(await profileValue(this, `document.querySelectorAll('${selector}').length`), 1);
  assert.equal(await profileValue(this, `document.querySelector('${selector}')?.closest('.bt-mem-entry').querySelector('.bt-mem-entry-text').textContent`), note);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
});

async function addBotMemory(world: BotWorld, name: string, text: string, until?: string) {
  assert.ok(world.app instanceof GpuiDriver);
  await world.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    const bot = bots.find(item => item.name === name);
    assert.ok(bot);
    const scope = { kind: 'bot', id: bot.id };
    const { revision } = await client.call<{ revision: string }>('bots.memory.scope.read', { scope });
    await client.call('bots.memory.scope.add', { scope, expectedRevision: revision, text, until, operationId: randomUUID() });
  });
}

When('the isolated Runner tidies the Bot {string} memory', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    const bot = bots.find(row => row.name === name);
    assert.ok(bot);
    const scope = { kind: 'bot', id: bot.id };
    const { revision } = await client.call<{ revision: string }>('bots.memory.scope.read', { scope });
    const result = await client.call<{ counts: { merged: number; moved: number; retired: number } }>('bots.memory.scope.tidy', {
      botId: bot.id, scope, expectedRevision: revision, operationId: randomUUID(),
    });
    assert.deepEqual(result.counts, { merged: 0, moved: 0, retired: 1 });
  });
});

Then('the original tidy card shows {string}', async function (this: BotWorld, text: string) {
  await waitForOriginalMemory(this, '.bt-mem-tidy summary', text);
});

When('I expand the original tidy card', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-mem-tidy summary > span' }));
});

Then('the original tidy card lists {string}', async function (this: BotWorld, text: string) {
  await waitForOriginalMemory(this, '.bt-mem-tidy[open] li', text);
});

Then('the ordinary original memory list {word} {string}', async function (this: BotWorld, condition: string, text: string) {
  const probe = 'Array.from(document.querySelectorAll(".bt-mem-entry-text"), row => row.textContent)';
  assert.ok(condition === 'includes' || condition === 'excludes');
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const list = await profileValue(this, probe);
    if (Array.isArray(list) && list.includes(text) === (condition === 'includes')) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  const error = await profileValue(this, 'document.querySelector(".bt-mem-entries [role=alert]")?.textContent');
  assert.fail(`The original list did not satisfy ${condition} for ${text}${error ? ` (${error})` : ''}`);
});

When('I undo the original tidy batch', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-mem-tidy button' }));
});

Then('the original tidy card is gone', async function (this: BotWorld) {
  assert.equal(await profileValue(this, 'Boolean(document.querySelector(".bt-mem-tidy"))'), false);
});

When('I manage the memory from the original profile', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-mem-row-go' }));
});

When('I select a model for the Bot {string} to use for memory', async function (this: BotWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string; revision: number }[] }>('bots.list', {});
    const bot = bots.find(item => item.name === name);
    assert.ok(bot);
    const { thread } = await client.call<{ thread: { id: string } }>('bots.conversations.create', { botId: bot.id, operationId: randomUUID() });
    await client.call('threads.update', { threadId: thread.id, accountId: 'claude-main', model: 'claude-haiku-5-5' });
    await client.call('bots.settings.conversationModel', { botId: bot.id, expectedRevision: bot.revision, threadId: thread.id });
  });
});

Then('the original memory summary opens with its question field', async function (this: BotWorld) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await profileValue(this, 'document.querySelector(".bt-mem[role=dialog] input")?.placeholder') === 'Ask or update') return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail('The original memory dialog did not open');
});

When('I open all entries from the original memory summary', async function (this: BotWorld) {
  await originalMemoryMenu(this, 'All entries');
});

async function originalMemoryMenu(world: BotWorld, label: string) {
  const click = (selector: string) => world.app.do({ cmd: 'webPanel', do: 'click', key: world.profileUrl, selector });
  okValue(await click('.bt-mem-head [aria-haspopup=menu]'));
  const menu = await profileValue(world, 'Array.from(document.querySelectorAll(".bt-mem-menu button"), button => button.textContent)');
  assert.ok(Array.isArray(menu));
  const position = menu.indexOf(label);
  assert.notEqual(position, -1);
  okValue(await click(`.bt-mem-menu button:nth-child(${position + 1})`));
}

When("I open the Group's original memory", async function (this: BotWorld) {
  await click(this, 'Group memory');
  await waitForGroupMemory(this);
});

When('I open Group memory from the update notice', async function (this: BotWorld) {
  await click(this, 'Memory updated');
  await waitForGroupMemory(this);
});

async function waitForGroupMemory(world: BotWorld) {
  world.profileUrl = await world.until('the original Group memory view loaded', dump =>
    profilePages(dump).find(page => page.key.startsWith('http://127.0.0.1:') && page.key.includes('/group-memory?lang=') && !page.hidden && page.loading === false)?.key,
  75_000);
  await waitForOriginalMemory(world, '.bt-mem-head h2', 'Memory summary');
}

Then('the Group has exactly one automatic note', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const groupId = this.groupId;
  assert.ok(groupId);
  await this.app.withManagedRunner(async client => {
    const expected = [[BOT_GROUP_REVIEW_FIXTURE_NOTE, false]];
    const deadline = Date.now() + 10_000;
    do {
      const { notes } = await client.call<{ notes: { text: string; pinned: boolean }[] }>('bots.memory.scope.read',
        { scope: { kind: 'group', id: groupId } });
      if (notes.length) {
        assert.deepEqual(notes.map(note => [note.text, note.pinned]), expected);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail('The automatic Group note was not saved.');
  });
});

type GroupReviewRetryWorld = GroupWorld & { retryOrigin?: { id: string; seq: number }; retryReplySeq?: number };

Then('the first Group review failed without saving a note', async function (this: GroupReviewRetryWorld) {
  const { app, groupId } = this;
  assert.ok(app instanceof GpuiDriver && groupId);
  await app.withManagedRunner(async client => {
    const { events } = await client.call<{ events: { id: string; seq: number; kind: string; text?: string; outcome?: string }[] }>(
      'bots.groups.read', { groupId, optionalAdmin: true });
    const post = events.find(row => row.kind === 'post' && row.text === BOT_GROUP_OWNER_RETRY_INPUT);
    const reply = events.find(row => row.kind === 'result' && row.outcome === 'done');
    assert.ok(post && reply, 'The normal Group post and its settled reply must exist before the retry');
    this.retryOrigin = { id: post.id, seq: post.seq };
    this.retryReplySeq = reply.seq;

    const deadline = Date.now() + 15_000;
    do {
      const { checkpoint, attempts, outcomes } = await app.managedGroupReviewEvidence(groupId);
      if (outcomes.length) {
        assert.deepEqual(outcomes, [false], 'The real Runner observed just one failed model call');
        assert.deepEqual(attempts, [{ outcome: 'failed', sawReply: true }]);
        assert.equal(checkpoint.cursor, 0);
        assert.deepEqual(checkpoint.batches, []);
        assert.equal(checkpoint.firstWindow?.since, post.seq - 1);
        assert.equal(checkpoint.firstWindow?.through, reply.seq);
        assert.deepEqual(checkpoint.firstWindow?.post, this.retryOrigin);
        const { notes } = await client.call<{ notes: unknown[] }>('bots.memory.scope.read', { scope: { kind: 'group', id: groupId } });
        assert.deepEqual(notes, []);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail('The isolated Runner did not record the first Group review failure');
  });
});

When('I retry the review in the original memory for {string} while the full reply is unavailable', async function (this: GroupReviewRetryWorld, group: string) {
  const { app, groupId, retryReplySeq } = this;
  assert.ok(app instanceof GpuiDriver && groupId && retryReplySeq);
  await app.withoutManagedGroupReply(groupId, async () => {
    const reply = await app.withManagedRunner(client => client.call<{ text: string; whole: boolean }>(
      'bots.groups.result', { groupId, seq: retryReplySeq }));
    assert.equal(reply.whole, false);
    assert.ok(reply.text.startsWith(BOT_FIXTURE_REPLY.slice(0, 50)) && reply.text.length < BOT_FIXTURE_REPLY.length);
    await click(this, 'Group memory');
    await waitForGroupMemory(this);
    assert.equal(await profileValue(this, 'document.querySelector(".bt-mem[role=dialog]")?.getAttribute("aria-label")'), `${group}'s memory`);
    await waitForOriginalMemory(this, '.bt-mem-reply > p', 'Some replies could not be verified.');
    const selector = 'button[title="Retry the Group review"]:not([disabled])';
    await waitForOriginalSettings(this, 'The original Group memory did not offer a retry', `Boolean(document.querySelector(${JSON.stringify(selector)}))`);
    assert.deepEqual((await app.managedGroupReviewEvidence(groupId)).outcomes, [false], 'Opening memory does not retry the review');
    okValue(await app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
    // Keep the hash mismatch until the owner-initiated review and its save have finished.
    await waitForOriginalMemory(this, '.bt-mem-reply [role=status]', 'The Group review finished.');
  });
});

Then('the original Group memory shows the note from that post exactly once', async function (this: GroupReviewRetryWorld) {
  const { app, groupId, retryOrigin } = this;
  assert.ok(app instanceof GpuiDriver && groupId && retryOrigin);
  await waitForOriginalMemory(this, '.bt-mem-entry-text', BOT_GROUP_OWNER_RETRY_NOTE);
  assert.deepEqual(await profileValue(this, 'Array.from(document.querySelectorAll(".bt-mem-entry-text"), row => row.textContent)'),
    [BOT_GROUP_OWNER_RETRY_NOTE]);
  const { notes } = await app.withManagedRunner(client => client.call<{ notes: { text: string }[] }>(
    'bots.memory.scope.read', { scope: { kind: 'group', id: groupId } }));
  assert.deepEqual(notes.map(note => note.text), [BOT_GROUP_OWNER_RETRY_NOTE]);
  const { checkpoint, attempts, outcomes } = await app.managedGroupReviewEvidence(groupId);
  assert.deepEqual(outcomes, [false, true]);
  assert.deepEqual(attempts, [{ outcome: 'failed', sawReply: true }, { outcome: 'answered', sawReply: false }]);
  assert.equal(checkpoint.firstWindow, undefined);
  assert.equal(checkpoint.batches.length, 1);
  assert.equal(checkpoint.batches[0].source.since, retryOrigin.seq - 1);
  assert.deepEqual(checkpoint.batches[0].source.post, retryOrigin);
  assert.equal(checkpoint.batches[0].application?.state, 'settled');
});

Then('I am back at the original Group post', async function (this: GroupReviewRetryWorld) {
  okValue(await this.app.do({ cmd: 'a11y', label: BOT_GROUP_OWNER_RETRY_INPUT }));
});

Then('only {string} shows the saved Group memory update', async function (this: GroupWorld, title: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const after = Date.now() + 10_000;
  await this.app.withManagedRunner(async client => {
    for (;;) {
      const { notes } = await client.call<{ notes: { text: string }[] }>('bots.memory.scope.read',
        { scope: { kind: 'group', id: this.groupId } });
      if (notes.some(note => note.text === BOT_GROUP_REVIEW_FIXTURE_NOTE)) break;
      assert.ok(Date.now() < after, 'The off-screen Group did not save its note.');
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  });
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
  assert.ok(labels.some(row => row.label === 'Group memory'));
  assert.ok(!labels.some(row => row.label === 'Memory updated'));
  await click(this, title);
});

Then('the Group post keeps the explicit language {string}', async function (this: GroupWorld, expected: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 10_000;
    do {
      const { events } = await client.call<{ events: { kind: string; reviewLanguage?: string }[] }>('bots.groups.read',
        { groupId: this.groupId });
      const post = events.find(row => row.kind === 'post');
      if (post) {
        assert.equal(post.reviewLanguage, expected);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail('The Group post was not saved.');
  });
});

When('I close the original memory dialog', async function (this: BotWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-mem-head [aria-label="Close memory"]' }));
  await this.until('the Group memory view has closed', dump => !profilePages(dump).some(page => page.key === this.profileUrl && !page.hidden));
  await click(this, 'Group message');
});

Then('the original memory entries include {string}', async function (this: BotWorld, text: string) {
  await waitForOriginalMemory(this, '.bt-mem-entries', text);
});

Then('the original memory entries exclude {string}', async function (this: BotWorld, text: string) {
  const entries = await profileValue(this, 'document.querySelector(".bt-mem-entries")?.textContent');
  assert.equal(typeof entries, 'string');
  assert.equal((entries as string).includes(text), false);
});

When('I toggle the pin on the original note {string}', async function (this: BotWorld, note: string) {
  const row = `Array.from(document.querySelectorAll('.bt-mem-entry')).findIndex(row => row.querySelector('.bt-mem-entry-text')?.textContent === ${JSON.stringify(note)})`;
  const position = await profileValue(this, row);
  assert.ok(typeof position === 'number' && position >= 0);
  const selector = `.bt-mem-entry:nth-child(${position + 1}) .bt-mem-pin`;
  const pin = `document.querySelector(${JSON.stringify(selector)})?.getAttribute('aria-pressed')`;
  const wasPinned = await profileValue(this, pin);
  assert.ok(wasPinned === 'true' || wasPinned === 'false');
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
  for (let attempt = 0; attempt < 60; attempt += 1) {
    if (await profileValue(this, pin) === String(wasPinned === 'false')) return;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  assert.fail('The saved pin state did not change');
});

When('I undo the latest original memory change', async function (this: BotWorld) {
  await originalMemoryMenu(this, 'Change history');
  await waitForOriginalMemory(this, '.bt-mem-entries', 'Undo');
  const selector = '.bt-mem-entries li:first-child button';
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector }));
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: `${selector}[data-confirm]` }));
});

Then('the latest original memory change is undone', async function (this: BotWorld) {
  await waitForOriginalMemory(this, '.bt-mem-entries', 'Undone');
});

async function waitForOriginalMemory(world: BotWorld, selector: string, text: string) {
  let seen: unknown;
  for (let attempt = 0; attempt < 120; attempt += 1) {
    seen = await profileValue(world, `Array.from(document.querySelectorAll(${JSON.stringify(selector)}), element => element.textContent)`);
    if (Array.isArray(seen) && seen.some(line => typeof line === 'string' && line.includes(text))) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`The original panel did not show ${text}. It showed: ${seen}`);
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
  await openBotRequest(this, false);
});

When('I open a Bot conversation with an active request', async function (this: BotWorld) {
  await openBotRequest(this, true);
});

async function openBotRequest(w: BotWorld, held: boolean) {
  assert.ok(w.app instanceof GpuiDriver);
  w.requestSource = await w.app.withManagedRunner(async client => {
    type Bot = { bot: { id: string } };
    type Linked = { conversation: { threadId: string } };
    const { bot: editor } = await client.call<Bot>('bots.create', { name: '編集者' });
    const { bot: writer } = await client.call<Bot>('bots.create', { name: 'ライター' });
    const { conversation: original } = await client.call<Linked>('bots.conversations.create', { botId: editor.id, operationId: 'original' });
    if (held) await client.call('bots.conversations.create', { botId: editor.id, operationId: 'different-source' });
    const { conversation: target } = await client.call<Linked>('bots.conversations.create', { botId: writer.id, operationId: 'recipient' });
    const { requestId } = await client.call<{ requestId: string }>('bots.requests.send', {
      threadId: original.threadId, botId: writer.id, name: 'heading', text: held ? BOT_GROUP_FIXTURE_TRIGGER : '見出しを提案してください。', when: 'queue',
    });
    w.requestId = requestId;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (held) {
        const { events } = await client.call<{ events: { type: string; text?: string }[] }>('threads.events', { threadId: target.threadId });
        if (events.some(row => row.type === 'assistant.text' && row.text === BOT_GROUP_FIXTURE_STEP)) return original.threadId;
        await new Promise(resolve => setTimeout(resolve, 100));
        continue;
      }
      const { result } = await client.call<{ result?: { whole: boolean; text: string } }>('bots.requests.get', { threadId: original.threadId, requestId });
      if (result?.whole && result.text === BOT_FIXTURE_REPLY) return original.threadId;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('The isolated Bot request did not reach its expected state');
  });
  await w.until('the original Bot conversation appears', d => d.sidebar.sections.some(section =>
    section.threads.some(thread => thread.id === w.requestSource)));
  await w.app.do({ cmd: 'open', id: w.requestSource });
}

When('I cancel that running Bot request', async function (this: BotWorld) {
  await click(this, 'Cancel request');
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 10_000;
    do {
      const { row } = await client.call<{ row: { state: { status: string } } }>('bots.requests.get',
        { threadId: this.requestSource, requestId: this.requestId });
      if (row.state.status === 'cancelled') return;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail('The Runner did not record the request cancellation.');
  });
});

Then('the request can be run again instead of cancelled', async function (this: BotWorld) {
  const deadline = Date.now() + 10_000;
  do {
    const controls = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string; disabled?: boolean }[];
    if (controls.some(row => row.label === 'Start another run' && !row.disabled) &&
        !controls.some(row => row.label === 'Cancel request')) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The original request card did not show the cancellation.');
});

When("the recipient's late Bot result finishes", async function (this: BotWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.releaseManagedGroupStep();
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 15_000;
    do {
      const { row, result } = await client.call<{ row: { state: { status: string } }; result?: { text: string; whole: boolean } }>(
        'bots.requests.get', { threadId: this.requestSource, requestId: this.requestId });
      assert.equal(row.state.status, 'cancelled');
      if (result?.whole) {
        assert.equal(result.text, BOT_FIXTURE_REPLY);
        const { events } = await client.call<{ events: { type: string; botInput?: { request?: { id: string; role: string } } }[] }>(
          'threads.events', { threadId: this.requestSource });
        assert.ok(!events.some(event => event.type === 'user.message' && event.botInput?.request?.id === this.requestId &&
          event.botInput?.request?.role === 'result'));
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail('The cancelled request did not retain the late result.');
  });
});

When('I refresh the Bot requests', async function (this: BotWorld) {
  await click(this, 'Refresh requests');
});

When('I choose the sibling request conversation', async function (this: BotWorld) {
  await click(this, 'Conversation 2');
});

Then('that request conversation shows no requests', async function (this: BotWorld) {
  const deadline = Date.now() + 5_000;
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string; disabled?: boolean }[];
    if (labels.some(row => row.label === 'Refresh requests' && !row.disabled) &&
        !labels.some(row => row.label === 'Read result' || row.label === 'Open recipient' || row.label === BOT_FIXTURE_REPLY)) {
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 75));
  } while (Date.now() < deadline);
  assert.fail('The sibling conversation did not lose the other conversation’s request.');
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

type TaskWorld = BotWorld & { taskBot?: string; taskOrigin?: string; taskThread?: string;
  approvalTasks?: { id: string; threadId: string }[]; promptTaskId?: string };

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

When('I start a background task from that conversation', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.until('the originating conversation is loaded', d =>
    d.selection?.id === this.taskOrigin && d.transcript.state === 'loaded');
  await click(this, 'Background tasks');
  await click(this, 'New background task');
  await this.app.do({ cmd: 'type', here: true, text: '見出し案\n背景で見出し案を考える' });
  await click(this, 'Save');
  this.taskThread = await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const { rows } = await client.call<{ rows: { id: string; threadId: string; title: string }[] }>(
        'bots.tasks.list', { botId: this.taskBot });
      const task = rows.find(row => row.title === '見出し案');
      if (task) {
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

When('I start Tasks that need approval in this conversation and another conversation', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.taskOrigin);
  const source = this.taskOrigin;
  this.approvalTasks = await this.app.withManagedRunner(async client => {
    const { conversation } = await client.call<{ conversation: { threadId: string } }>('bots.conversations.create', {
      botId: this.taskBot, operationId: 'other-task-approval-conversation',
    });
    const tasks = [];
    for (const [index, threadId] of [source, conversation.threadId].entries()) {
      await client.call('threads.update', { threadId, permissionMode: 'ask' });
      const { task } = await client.call<{ task: { id: string; threadId: string } }>('bots.tasks.start', {
        threadId, title: index === 0 ? 'Approval in this conversation' : 'Unrelated approval',
        brief: BOT_TASK_APPROVAL_TRIGGER, operationId: `fixture-approval-${index}`,
      });
      tasks.push(task);
    }
    return tasks;
  });
});

When(/^I start a Task with a (question|secret)$/, async function (this: TaskWorld, kind: 'question' | 'secret') {
  assert.ok(this.app instanceof GpuiDriver && this.taskOrigin);
  const task = await this.app.withManagedRunner(async client => {
    await client.call('threads.update', { threadId: this.taskOrigin, permissionMode: 'ask' });
    const { task } = await client.call<{ task: { id: string; threadId: string } }>('bots.tasks.start', {
      threadId: this.taskOrigin, title: 'Task with a ' + kind,
      brief: kind === 'question' ? BOT_TASK_QUESTION_TRIGGER : BOT_TASK_SECRET_TRIGGER, operationId: 'fixture-task-' + kind,
    });
    return task;
  });
  this.taskThread = task.threadId;
  this.promptTaskId = task.id;
});

Then('the Task execution Thread is selected', async function (this: TaskWorld) {
  await this.until('the original native Task thread loaded', d =>
    d.selection?.id === this.taskThread && d.transcript.state === 'loaded');
});

Then('the Task prompt uses the existing execution panel', async function (this: TaskWorld) {
  await this.until('the original conversation stayed selected with one Task panel', d =>
    d.selection?.id === this.taskOrigin &&
    d.threadPanels?.filter(panel => panel.id === this.taskThread).length === 1 &&
    d.threadPanels?.some(panel => panel.id === this.taskThread &&
      panel.transcript?.rows.some(row => row.kind === 'question' && row.text === 'Which version should the task use?')));
});

Then('the Task receives the answer {string}', async function (this: TaskWorld, expected: string) {
  assert.ok(this.app instanceof GpuiDriver && this.promptTaskId);
  await this.app.withManagedRunner(async client => {
    for (let attempt = 0; attempt < 80; attempt++) {
      const { result } = await client.call<{ result?: { whole: boolean; text: string } }>(
        'bots.tasks.read', { taskId: this.promptTaskId });
      if (result?.whole && result.text.includes(expected)) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The Task did not receive the expected native card response.');
  });
});

When('both fixture Tasks are waiting for approval', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.approvalTasks?.length === 2 && this.taskBot && this.taskOrigin);
  const ids = this.approvalTasks.map(task => task.threadId);
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 6_000;
    let states: { id: string; status: string; permissionMode?: string; error?: string }[] = [];
    while (Date.now() < deadline) {
      const { threads } = await client.call<{ threads: typeof states }>('threads.list', { ids });
      states = threads;
      if (ids.every(id => states.some(row => row.id === id && row.status === 'waiting'))) break;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    const events = await client.call<{ events: { type: string; error?: string; text?: string }[] }>('threads.events', { threadId: ids[0] });
    assert.ok(ids.every(id => states.some(row => row.id === id && row.status === 'waiting')),
      'Task approval fixture did not wait. ' + JSON.stringify({
        states: states.map(({ id, status, permissionMode, error }) => ({ id, status, permissionMode, error })),
        events: events.events.slice(-10).map(({ type, error, text }) => ({ type, error, text: text?.slice(0, 100) })),
      }));
    await client.call('hello', { client: 'threadbear-desktop' });
    const { conversations } = await client.call<{ conversations: { id: string; threadId: string }[] }>('bots.get', { botId: this.taskBot });
    const source = conversations.find(conversation => conversation.threadId === this.taskOrigin);
    assert.ok(source);
    const { selectionId } = await client.call<{ selectionId: string }>('bots.taskApprovals', { action: 'select',
      target: { kind: 'conversation', botId: this.taskBot, conversationId: source.id, threadId: source.threadId } });
    const cards = await client.call<{ threadId: string; event: { input: { command: string } } }[]>('bots.taskApprovals', { action: 'read', selectionId });
    const requested = events.events.filter(row => row.type === 'approval.requested');
    assert.deepEqual(cards.map(card => card.threadId), [ids[0]], 'Task approval projection: ' + JSON.stringify(requested));
    assert.match(cards[0].event.input.command, /Last line of the Task approval/);
  });
});

Then('only the Task from this conversation receives that approval', async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.approvalTasks?.length === 2);
  const [selected, sibling] = this.approvalTasks;
  await this.app.withManagedRunner(async client => {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const { result } = await client.call<{ result?: { whole: boolean; text: string } }>('bots.tasks.read', { taskId: selected.id });
      if (result?.whole && result.text === BOT_TASK_APPROVAL_REPLY) {
        const { threads } = await client.call<{ threads: { id: string; status: string }[] }>('threads.list', { ids: [sibling.threadId] });
        assert.equal(threads.find(row => row.id === sibling.threadId)?.status, 'waiting');
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The selected Task did not receive its own approval.');
  });
  await this.until('the original conversation stayed selected', d => d.selection?.id === this.taskOrigin);
});

When("I open this Bot's background tasks", async function (this: TaskWorld) {
  await this.until('the originating conversation is loaded', d =>
    d.selection?.id === this.taskOrigin && d.transcript.state === 'loaded');
  await click(this, 'Background tasks');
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

When("I save a Task in the same Bot's other conversation", async function (this: TaskWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { conversation } = await client.call<{ conversation: { threadId: string } }>('bots.conversations.create', {
      botId: this.taskBot, operationId: 'other-task-conversation',
    });
    assert.notEqual(conversation.threadId, this.taskOrigin);
    await client.call('bots.tasks.start', {
      threadId: conversation.threadId, title: 'Sibling CANARY', brief: 'Another conversation', operationId: 'canary-task',
    });
  });
});

When('I open the original Task Reader from this conversation', async function (this: TaskWorld) {
  await this.until('the originating conversation is loaded', d =>
    d.selection?.id === this.taskOrigin && d.transcript.state === 'loaded');
  await click(this, 'Task Reader');
  this.profileUrl = await this.until('the original Task Reader is placed beside the conversation', dump =>
    profilePages(dump).find(page => page.key.startsWith('http://127.0.0.1:') &&
      page.key.includes('/task-view?') && !page.hidden && page.loading === false)?.key, 75_000);
});

Then("the original Reader shows this Task's full reply and keeps the conversation open", async function (this: TaskWorld) {
  const entries = '.bt-btasks button';
  await waitForOriginalSettings(this, 'The Task list was not rendered', `Boolean(document.querySelector('${entries}'))`);
  assert.deepEqual(await profileValue(this,
    `Array.from(document.querySelectorAll('${entries}'), node => node.textContent)`), ['見出し案']);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: entries }));
  await waitForOriginalSettings(this, 'The original Task Reader did not show the full reply',
    `Boolean(document.querySelector('.bt-tread-bot')?.textContent.includes(${JSON.stringify(BOT_FIXTURE_REPLY)}))`);
  await this.until('the original conversation is still selected', d => d.selection?.id === this.taskOrigin);
});

When('I close Background Tasks', async function (this: TaskWorld) {
  await click(this, 'Close Background Tasks');
});

Then('the Task Reader closes without changing the selected conversation', async function (this: TaskWorld) {
  await this.until('the Task Reader closed', dump => dump.selection?.id === this.taskOrigin &&
    !profilePages(dump).some(page => page.key === this.profileUrl && !page.hidden));
});

When('I create the Bot team {string}', async function (this: BotWorld, title: string) {
  await click(this, 'Teams');
  await click(this, 'New team');
  await this.app.do({ cmd: 'type', here: true, text: title });
  await click(this, 'Save');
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

type ChiefOrderWorld = BotWorld & { chiefOrderBaseline?: Team };

When('I press {string} on the Bot team', async function (this: BotWorld, label: string) {
  await click(this, label);
});

Then('the Bot team shows that Chief tools are off', async function (this: BotWorld) {
  const deadline = Date.now() + 10_000;
  let labels: { label: string; disabled?: boolean }[] = [];
  while (Date.now() < deadline) {
    labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as typeof labels;
    if (labels.some(row => row.label === 'Turn on Chief tools' && !row.disabled)) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`Chief tools did not turn off: ${JSON.stringify(labels)}`);
});

Then('the Bot team shows {string} above {string} above {string}', async function (this: BotWorld, first: string, second: string, third: string) {
  const deadline = Date.now() + 10_000;
  let labels: { label: string; y: number }[] = [];
  while (Date.now() < deadline) {
    labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as typeof labels;
    const y = (label: string) => labels.find(row => row.label === label)?.y;
    const [top, middle, bottom] = [y(first), y(second), y(third)];
    if (top !== undefined && middle !== undefined && bottom !== undefined && top < middle && middle < bottom) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`Missing drawn Chief order: ${first}, ${second}, ${third}. Labels: ${JSON.stringify(labels)}`);
});

When('the isolated Bot Runner saves a role grant from {string} to {string} on team {string}', async function (this: ChiefOrderWorld, chiefName: string, targetName: string, title: string) {
  assert.ok(this.app instanceof GpuiDriver);
  this.chiefOrderBaseline = await this.app.withManagedRunner(async client => {
    const { teams } = await client.call<{ teams: Team[] }>('bots.teams.list', {});
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    const current = teams.find(team => team.title === title);
    const chief = bots.find(bot => bot.name === chiefName);
    const target = bots.find(bot => bot.name === targetName);
    assert.ok(current && chief && target);
    const { team } = await client.call<{ team: Team }>('bots.teams.setGrants', {
      teamId: current.id, expectedRevision: current.revision, botId: chief.id,
      grant: { updateOtherBot: { botIds: [target.id], fields: ['role'] } },
    });
    assert.deepEqual(team.grantByChief[chief.id], { updateOtherBot: { botIds: [target.id], fields: ['role'] } });
    return team;
  });
  // Read the seeded revision before the next desktop action.
  await click(this, 'Teams');
});

Then('the saved Chief order is {string} with the same members and grants and tools {word}', async function (this: ChiefOrderWorld, order: string, tools: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const baseline = this.chiefOrderBaseline;
  assert.ok(baseline && (tools === 'on' || tools === 'off'));
  await this.app.withManagedRunner(async client => {
    const { team } = await client.call<{ team: Team }>('bots.teams.get', { teamId: baseline.id });
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    assert.deepEqual(team.chiefIds.map(id => bots.find(bot => bot.id === id)?.name), order.split(', '));
    assert.deepEqual(team.memberIds, baseline.memberIds);
    assert.deepEqual(team.grantByChief, baseline.grantByChief);
    assert.equal(team.chiefEnabled, tools === 'on');
    const events = team.audit.slice(baseline.audit.length);
    // Off and on are explicit settings writes; move is one distinct Chief write.
    assert.equal(team.revision, baseline.revision + (tools === 'on' ? 3 : 1));
    assert.deepEqual(events.map(event => event.kind), tools === 'on' ? ['membership', 'membership', 'chief'] : ['membership']);
    if (tools === 'on') assert.equal(events.at(-1)?.botId, team.chiefIds[0]);
  });
});

type GroupWorld = BotWorld & { groupId?: string; groupTaskId?: string; movedNote?: { id: string; text: string }; nextInterval?: string; groupFolder?: string; folderApproval?: { threadId: string; cwd: string } };

When('I give this Group an isolated work folder', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await click(this, 'Group message');
  const folder = join(tempFolder('group-work-folder-'), process.platform === 'win32' ? '共有 資料' : '共有 資料 ');
  mkdirSync(folder);
  this.groupFolder = realpathSync.native(folder);
  await this.app.withManagedRunner(async client => {
    await client.call('hello', { client: 'threadbear-desktop' });
    const { groups } = await client.call<{ groups: { id: string }[] }>('bots.groups.list', { optionalAdmin: true });
    assert.equal(groups.length, 1);
    this.groupId = groups[0].id;
    const { id: editor } = await client.call<{ id: string }>('bots.profilePanel.open', { groupSettings: { groupId: this.groupId } });
    const { revision } = await client.call<{ revision: number }>('bots.groups.workFolder', { action: 'read', groupId: this.groupId, editor });
    assert.deepEqual(await client.call('bots.groups.workFolder', {
      action: 'set', groupId: this.groupId, editor, expectedRevision: revision, operationId: randomUUID(), folder: this.groupFolder,
    }), { status: 'saved', revision: revision + 1, folder: this.groupFolder });
  });
});

Then('the Group settings shows the saved work folder', async function (this: GroupWorld) {
  assert.ok(this.groupFolder);
  const expected = Array.from(this.groupFolder.trim()).slice(0, 80).join('');
  const deadline = Date.now() + 10_000;
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label?: string }[];
    if (labels.some(row => row.label === expected) && labels.some(row => row.label === 'Clear folder')) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('Group settings did not show the saved folder.');
});

Then('that Group member Thread uses the selected directory', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.groupId && this.groupFolder);
  const trace = await this.app.managedGroupFolderInputs();
  assert.equal(trace.length, 1);
  assert.equal(trace[0].cwd, this.groupFolder, 'the CLI must receive the input once in the selected directory');
  await this.app.withManagedRunner(async client => {
    const group = await client.call<{ threads: Record<string, { threadId: string }> }>(
      'bots.groups.read', { groupId: this.groupId, optionalAdmin: true });
    const member = Object.values(group.threads)[0];
    assert.ok(member);
    const inbox = await client.call<{ threads: { id: string; cwd: string }[] }>('threads.list', { ids: [member.threadId], include: ['inbox', 'snoozed', 'archived'] });
    assert.equal(inbox.threads.find(thread => thread.id === member.threadId)?.cwd, this.groupFolder);
  });
});

When('the Group member requests a Task in a nested work folder', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.groupId && this.groupFolder);
  const child = join(this.groupFolder, process.platform === 'win32' ? '追加 資料' : '追加 資料 ');
  mkdirSync(child);
  await requestLocalGroupTaskFolder(this, child);
});

When('the Group member requests a Task through a symlink without a Group folder', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  this.groupId = await this.app.withManagedRunner(async client => {
    const { groups } = await client.call<{ groups: { id: string }[] }>('bots.groups.list', { optionalAdmin: true });
    assert.equal(groups.length, 1);
    return groups[0].id;
  });
  const root = tempFolder('tb-group-task-path-');
  const name = '追加 資料 ';
  mkdirSync(join(root, 'target', 'child'), { recursive: true });
  mkdirSync(join(root, 'target', name));
  mkdirSync(join(root, name));
  symlinkSync(join(root, 'target', 'child'), join(root, 'link'));
  // Do not use path.join for the request: it would erase the lexical '..'.
  await requestLocalGroupTaskFolder(this, `${root}/link/../${name}`);
});

async function requestLocalGroupTaskFolder(w: GroupWorld, child: string) {
  assert.ok(w.app instanceof GpuiDriver && w.groupId);
  await w.app.prepareManagedGroupTaskFolder(child);
  await postGroupMessage(w, BOT_GROUP_TASK_FOLDER_APPROVAL_TRIGGER);
  const { threadId } = await w.app.withManagedRunner(async client => {
    const deadline = Date.now() + 10_000;
    do {
      const { threads, tasks } = await client.call<{ threads: Record<string, { threadId: string }>; tasks: unknown[] }>(
        'bots.groups.read', { groupId: w.groupId, optionalAdmin: true });
      const member = Object.values(threads)[0];
      if (member) {
        const { events } = await client.call<{ events: { type: string; name?: string; options?: string[] }[] }>(
          'threads.events', { threadId: member.threadId });
        const card = events.find(event => event.type === 'approval.requested' && event.name === 'group_task_work_folder');
        if (card) {
          assert.deepEqual(card.options, ['deny']);
          assert.ok(!JSON.stringify(events).includes(child));
          assert.ok(!JSON.stringify(events).includes(BOT_GROUP_TASK_FOLDER_APPROVAL_TITLE));
          assert.deepEqual(tasks, []);
          return member;
        }
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    return assert.fail('The Group Task never reached its native folder approval.');
  });
  w.folderApproval = { threadId, cwd: realpathSync.native(child) };
  await click(w, 'Open thread');
  await w.until('the parent conversation opens', d => d.selection?.id === threadId && d.transcript.state === 'loaded');
}

When('I review and approve the Group Task folder', async function (this: GroupWorld) {
  await click(this, 'Allow');
});

Then('the approved Group Task runs exactly once in the shown directory', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.folderApproval);
  const deadline = Date.now() + 10_000;
  do {
    const trace = await this.app.managedGroupFolderInputs().catch(() => []);
    if (trace.length) {
      assert.equal(trace.length, 1);
      assert.equal(trace[0].cwd, this.folderApproval.cwd);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail('The approved Group Task did not reach its work folder.');
});

When('I clear the Group work folder', async function (this: GroupWorld) {
  await click(this, 'Clear folder');
});

Then("Group settings uses each Bot's own folder", async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.groupId);
  const app = this.app;
  await app.withManagedRunner(async client => {
    await client.call('hello', { client: 'threadbear-desktop' });
    const { id: editor } = await client.call<{ id: string }>('bots.profilePanel.open', { groupSettings: { groupId: this.groupId } });
    const deadline = Date.now() + 10_000;
    do {
      const { folder } = await client.call<{ folder: string | null }>('bots.groups.workFolder', { action: 'read', groupId: this.groupId, editor });
      if (folder === null) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail('The Group folder was not cleared.');
  });
});

When('I start a Group Task without overriding its work folder', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.groupId);
  this.groupTaskId = await this.app.withManagedRunner(async client => {
    const group = await client.call<{ round?: { slots: { threadId?: string; status: string }[] } }>(
      'bots.groups.read', { groupId: this.groupId, optionalAdmin: true });
    const active = group.round?.slots.find(slot => slot.status === 'speaking');
    assert.ok(active?.threadId);
    const { task } = await client.call<{ task: { id: string } }>('bots.tasks.start', {
      threadId: active.threadId, title: 'Folder verification', brief: BOT_GROUP_FOLDER_PROBE, operationId: randomUUID(),
    });
    return task.id;
  });
});

Then('only the Task CLI receives that input in the selected work folder', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.groupFolder && this.groupTaskId);
  const app = this.app;
  await app.withManagedRunner(async client => {
    const deadline = Date.now() + 10_000;
    do {
      const { result } = await client.call<{ result?: { whole: boolean } }>('bots.tasks.read', { taskId: this.groupTaskId });
      if (result?.whole) {
        const rows = await app.managedGroupFolderInputs();
        assert.deepEqual(rows, [{ id: `bot-task-input:${this.groupTaskId}`, cwd: this.groupFolder }]);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail('The Group Task did not finish in the working directory.');
  });
});

When('I start a Task that needs approval from the current Group call', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.groupId);
  this.groupTaskId = await this.app.withManagedRunner(async client => {
    const group = await client.call<{ round?: { slots: { threadId?: string; status: string }[] } }>(
      'bots.groups.read', { groupId: this.groupId, optionalAdmin: true });
    const slot = group.round?.slots.find(slot => slot.status === 'speaking');
    assert.ok(slot?.threadId);
    const { task } = await client.call<{ task: { id: string } }>('bots.tasks.start', {
      threadId: slot.threadId, title: 'Group Task to approve', brief: BOT_TASK_APPROVAL_TRIGGER, operationId: 'group-fixture-approval',
    });
    return task.id;
  });
});

When('I open the Task Reader in this Group', async function (this: GroupWorld) {
  await click(this, 'Task Reader');
  this.profileUrl = await this.until('the Group Reader page loaded', dump =>
    profilePages(dump).find(page => page.key.includes('/task-view?') && !page.hidden && page.loading === false)?.key, 75_000);
  await waitForOriginalMemory(this, '.bt-btasks', 'Group Task to approve');
});

Then('the Group Task receives its approval in the same Group', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.groupTaskId);
  await this.app.withManagedRunner(async client => {
    for (let attempt = 0; attempt < 80; attempt++) {
      const { result } = await client.call<{ result?: { whole: boolean; text: string } }>(
        'bots.tasks.read', { taskId: this.groupTaskId });
      if (result?.whole && result.text === BOT_TASK_APPROVAL_REPLY) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.fail('The Group Task did not receive its approval.');
  });
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
  assert.ok(labels.some(row => row.label === 'Group message'));
});

When('I open the original cards from Group settings', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const status = await this.app.withManagedRunner(client => client.call<{ groupSettingsPanel?: boolean }>('bots.status', {}));
  assert.equal(status.groupSettingsPanel, true, 'The owning Runner must advertise Group settings');
  await click(this, 'Group settings');
  this.profileUrl = await this.until('the original Group settings view loaded', dump =>
    profilePages(dump).find(page => page.key.includes('/group-settings?lang=') && !page.hidden && page.loading === false)?.key, 75_000);
  await waitForOriginalMemory(this, '[aria-label="Group notice"]', '');
});

When('I set the original Group notice to {string}', async function (this: GroupWorld, notice: string) {
  const field = profileField('Group notice');
  await profileValue(this, field + '.focus();' + field + '.select()');
  await this.app.do({ cmd: 'webPanel', do: 'focus', key: this.profileUrl });
  await this.until('the Group settings has the keyboard', dump => profilePages(dump).some(page => page.key === this.profileUrl && page.hasKeyboard));
  await this.app.do({ cmd: 'native-keys', text: notice });
  assert.equal(await profileValue(this, field + '.value'), notice);
  await profileValue(this, profileField('Group name') + '.focus()');
});

Then('the saved Group notice is {string}', async function (this: GroupWorld, notice: string) {
  assert.ok(this.app instanceof GpuiDriver);
  for (let attempt = 0; attempt < 80; attempt++) {
    const { groups } = await this.app.withManagedRunner(client =>
      client.call<{ groups: { id: string; title: string; notice?: string }[] }>('bots.groups.list', { optionalAdmin: true }));
    if (groups.find(row => row.title === 'Editorial')?.notice === notice) return;
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  assert.fail('The Runner did not save the original Group notice');
});

When('I open Group memory from its settings', async function (this: GroupWorld) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '[aria-label="Manage Editorial\'s memory"]' }));
  await waitForOriginalMemory(this, '.bt-mem-head h2', 'Memory summary');
});

Then('Group memory can return to the same settings and saved notice {string}', async function (this: GroupWorld, notice: string) {
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: '.bt-mem-head [aria-label="Close memory"]' }));
  assert.equal(await profileValue(this, profileField('Group notice') + '.value'), notice);
  assert.equal(await profileValue(this, profileField('Group name') + '.value'), 'Editorial');
});

When('I close the original Group settings', async function (this: GroupWorld) {
  await click(this, 'Close settings');
});

When('I go to the Groups list from its settings', async function (this: GroupWorld) {
  await click(this, 'Groups');
});

Then('the open Group settings can no longer read or save', async function (this: GroupWorld) {
  assert.ok(this.profileUrl);
  const old = new URL(this.profileUrl);
  const lease = old.hash.slice(1);
  assert.ok(/^[0-9a-f]{64}$/.test(lease) && old.hostname === '127.0.0.1');
  await this.until('the old Group editor closes', dump => !profilePages(dump).some(page => page.key === this.profileUrl && !page.hidden));
  const post = (path: string, input: object) => fetch(new URL(path, old), {
    method: 'POST', headers: { Origin: old.origin, 'Content-Type': 'application/json', 'X-Threadbear-Profile': lease },
    body: JSON.stringify(input),
  });
  for (let attempt = 0; attempt < 60; attempt++) {
    const read = await post('/api/group-settings', {});
    assert.ok(read.status === 200 || read.status === 403);
    if (read.status === 403) {
      await read.body?.cancel();
      const save = await post('/api/group-settings/save', {
        expectedRevision: 1, operationId: randomUUID(), changes: { notice: 'This closed editor must not save.' },
      });
      assert.equal(save.status, 403);
      await save.body?.cancel();
      return;
    }
    await read.body?.cancel();
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  assert.fail('The old Group editor still had a live Runner lease after switching.');
});

Then('the original settings is for {string}', async function (this: GroupWorld, groupName: string) {
  assert.equal(await profileValue(this, profileField('Group name') + '.value'), groupName);
});

When('I prepare the other Group for the Group search', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { teams } = await client.call<{ teams: { id: string; memberIds: string[] }[] }>(
      'bots.groups.list', { optionalAdmin: true });
    assert.ok(teams[0]?.memberIds[0]);
    await client.call('bots.groups.create', { title: 'Analysis', teamId: teams[0].id,
      memberIds: [teams[0].memberIds[0]], adminId: teams[0].memberIds[0], operationId: 'flags-other-group' });
  });
});

When('I pin and hide this Group in its settings', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  for (const field of ['Pin', 'Hide from sidebar']) {
    okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key: this.profileUrl, selector: `[aria-label="${field}"]` }));
    await waitForOriginalSettings(this, field + ' was not saved',
      `document.querySelector('[aria-label="${field}"]')?.getAttribute('aria-checked') === "true"`);
  }
  const { groups } = await this.app.withManagedRunner(client =>
    client.call<{ groups: { id: string; title: string; pinned?: boolean; hidden?: boolean }[] }>(
      'bots.groups.list', { optionalAdmin: true }));
  const group = groups.find(row => row.title === 'Editorial');
  assert.ok(group?.pinned && group.hidden);
  this.groupId = group.id;
});

When('I switch to the other Group', async function (this: GroupWorld) {
  await click(this, 'Analysis');
});

async function groupFromList(world: GroupWorld, title: string) {
  assert.ok(world.app instanceof GpuiDriver);
  await click(world, title);
  const { groups } = await world.app.withManagedRunner(client =>
    client.call<{ groups: { id: string; title: string }[] }>('bots.groups.list', { optionalAdmin: true }));
  const group = groups.find(row => row.title === title);
  assert.ok(group, `Could not find Group ${title}`);
  world.groupId = group.id;
}

When('I post {string} to {string} from the Group list', async function (this: GroupWorld, body: string, title: string) {
  await groupFromList(this, title);
  await postGroupMessage(this, body);
});

When('I return to {string} and release its pending Group reply', async function (this: GroupWorld, title: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await groupFromList(this, title);
  await this.app.releaseManagedGroupStep();
});

Then('{string} appears above {string} in the Group list', async function (this: GroupWorld, first: string, second: string) {
  const deadline = Date.now() + 10_000;
  do {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
    const earlier = labels.findIndex(row => row.label === first);
    const later = labels.findIndex(row => row.label === second);
    if (earlier >= 0 && later > earlier) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`${first} was not above ${second} in the Group list.`);
});

Then('the hidden Group is absent in the normal list', async function (this: GroupWorld) {
  const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string }[];
  assert.ok(labels.some(row => row.label === 'Analysis'));
  assert.ok(!labels.some(row => row.label.startsWith('Editorial')));
});

When('I find and open the hidden Group', async function (this: GroupWorld) {
  await click(this, 'Find a group');
  await this.app.do({ cmd: 'type', here: true, text: 'Editorial' });
  await click(this, 'Editorial · Pinned · Hidden');
});

Then('the same Group is visible and pinned again', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver && this.groupId);
  const { groups } = await this.app.withManagedRunner(client =>
    client.call<{ groups: { id: string; title: string; pinned?: boolean; hidden?: boolean }[] }>(
      'bots.groups.list', { optionalAdmin: true }));
  const group = groups.find(row => row.id === this.groupId);
  assert.ok(group?.pinned && group.hidden === false && group.title === 'Editorial');
  for (let attempt = 0; attempt < 80; attempt++) {
    const labels = JSON.parse(await this.app.do({ cmd: 'labels' })) as { label: string; x: number; y: number }[];
    const first = labels.find(row => row.label === 'Editorial · Pinned');
    const other = labels.find(row => row.label === 'Analysis');
    if (first && other && (first.y < other.y || first.y === other.y && first.x < other.x)) return;
    await new Promise(resolve => setTimeout(resolve, 80));
  }
  assert.fail('The revealed Group was not placed first.');
});

Then('the original Group notice field is {string}', async function (this: GroupWorld, notice: string) {
  assert.equal(await profileValue(this, profileField('Group notice') + '.value'), notice);
});

When('I edit members and the permission limit from Group settings', async function (this: GroupWorld) {
  await click(this, 'Close settings');
  await click(this, 'Edit members and permission limit');
});

Then('the native Group editor is available', async function (this: GroupWorld) {
  await click(this, 'Group name');
});

When('I create a Group called {string} with {string}', async function (this: GroupWorld, title: string, bot: string) {
  await click(this, 'Groups');
  await click(this, 'New group');
  await this.app.do({ cmd: 'type', here: true, text: title });
  await click(this, `Add ${bot}`);
  await click(this, 'Save group');
});

When('I unset the admin in Group settings', async function (this: GroupWorld) {
  await click(this, process.platform === 'darwin' ? 'Edit members and permission limit' : 'Group settings');
  await click(this, 'Unset admin');
  await click(this, 'Save group');
});

Then("the Group's saved admin is cleared and its reply mode is unchanged", async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    let saved = false;
    for (let tries = 0; tries < 80 && !saved; tries++) {
      const { groups } = await client.call<{ groups: { id: string; adminId: string | null; mode: string }[] }>(
        'bots.groups.list', { optionalAdmin: true });
      const group = groups[0];
      saved = !!group && group.adminId === null && group.mode === 'admin';
      if (saved) this.groupId = group.id;
      else await new Promise(resolve => setTimeout(resolve, 75));
    }
    assert.ok(saved, 'The admin was not cleared or the stored reply mode changed.');
  });
});

When("I appoint the Group's admin again in settings", async function (this: GroupWorld) {
  await click(this, process.platform === 'darwin' ? 'Edit members and permission limit' : 'Group settings');
  await click(this, 'Make admin');
  await click(this, 'Save group');
});

Then('{string} is the saved Group admin', async function (this: GroupWorld, name: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { bots } = await client.call<{ bots: { id: string; name: string }[] }>('bots.list', {});
    const bot = bots.find(row => row.name === name);
    assert.ok(bot);
    for (let tries = 0; tries < 80; tries++) {
      const { groups } = await client.call<{ groups: { id: string; adminId: string | null }[] }>(
        'bots.groups.list', { optionalAdmin: true });
      if (groups.find(row => row.id === this.groupId)?.adminId === bot.id) return;
      await new Promise(resolve => setTimeout(resolve, 75));
    }
    assert.fail('The selected Group did not save the newly appointed admin.');
  });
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

async function postGroupMessage(world: GroupWorld, body: string) {
  await click(world, 'Group message');
  await world.app.do({ cmd: 'type', here: true, text: body });
  await click(world, 'Post to group');
}

When('I post {string} to the Group', async function (this: GroupWorld, body: string) {
  assert.ok(this.app instanceof GpuiDriver);
  await postGroupMessage(this, body);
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
      const { events } = await client.call<{ events: { kind: string; seq: number; outcome?: string }[] }>(
        'bots.groups.read', { groupId: this.groupId, optionalAdmin: true });
      const result = events.find(event => event.kind === 'result' && event.outcome !== 'step');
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

Then('a missing full Group reply can be retried from its preview', async function (this: GroupWorld) {
  const driver = this.app;
  assert.ok(driver instanceof GpuiDriver);
  assert.ok(this.groupId);
  const waitForLabels = async (check: (labels: string[]) => boolean) => {
    const deadline = Date.now() + 10_000;
    do {
      const labels = JSON.parse(await driver.do({ cmd: 'labels' })) as { label: string }[];
      if (check(labels.map(row => row.label))) return;
      await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < deadline);
    assert.fail('The Group did not render the expected full reply or retry state.');
  };
  await driver.withoutManagedGroupReply(this.groupId, async () => {
    await click(this, 'Open full result');
    await waitForLabels(labels => labels.includes('Could not load the full result.') && labels.includes('Retry full result') &&
      labels.some(label => label.startsWith(BOT_FIXTURE_REPLY.slice(0, 50)) && label.length < BOT_FIXTURE_REPLY.length));
  });
  await click(this, 'Retry full result');
  await waitForLabels(labels => !labels.includes('Retry full result') && !labels.includes('Could not load the full result.'));
  await driver.do({ cmd: 'a11y', label: BOT_FIXTURE_REPLY });
});

Then('the Group shows the intermediate line before its final reply', async function (this: GroupWorld) {
  const driver = this.app;
  assert.ok(driver instanceof GpuiDriver);
  assert.ok(this.groupId);
  const deadline = Date.now() + 15_000;
  let visible = false;
  let confirmed = false;
  while (Date.now() < deadline) {
    const labels = JSON.parse(await driver.do({ cmd: 'labels' })) as { label: string }[];
    visible = labels.some(row => row.label.includes(BOT_GROUP_FIXTURE_STEP));
    confirmed = await driver.managedGroupReadConfirmed(this.groupId);
    if (visible && confirmed) {
      await driver.withManagedRunner(async client => {
        const { events } = await client.call<{ events: { kind: string; text?: string; outcome?: string }[] }>(
          'bots.groups.read', { groupId: this.groupId });
        assert.equal(events.filter(row => row.kind === 'result' && row.outcome === 'step' && row.text === BOT_GROUP_FIXTURE_STEP).length, 1);
        assert.equal(events.some(row => row.kind === 'result' && row.outcome !== 'step'), false);
      });
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail(`The open Group did not show the committed intermediate line and saved read position (visible=${visible}, confirmed=${confirmed}).`);
});

When('the isolated Group member continues to its final reply', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.releaseManagedGroupStep();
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

When('I move the only original note to {string}', async function (this: GroupWorld, destination: string) {
  assert.ok(this.app instanceof GpuiDriver);
  const scope = { kind: 'group', id: this.groupId };
  this.movedNote = await this.app.withManagedRunner(async client => {
    const { notes } = await client.call<{ notes: { id: string; text: string }[] }>('bots.memory.scope.read', { scope });
    assert.equal(notes.length, 1);
    return { id: notes[0].id, text: notes[0].text };
  });
  assert.equal(await profileValue(this, 'document.querySelectorAll(\'button[aria-label="Move to…"]\').length'), 1);
  await scheduleClick(this, 'button[aria-label="Move to…"]');
  await scheduleClick(this, `.bt-mem-move [role=menuitem][title=${JSON.stringify(destination)}]`);
});

Then("the moved note keeps its identity in Team memory and the Bot's own note still exists", async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  assert.ok(this.movedNote);
  await this.app.withManagedRunner(async client => {
    const { scopes } = await client.call<{ scopes: { kind: string; id: string }[] }>('bots.memory.scopes', {});
    const team = scopes.find(scope => scope.kind === 'team');
    const bot = scopes.find(scope => scope.kind === 'bot');
    assert.ok(team && bot);
    const notes = async (scope: { kind: string; id: string | undefined }) =>
      (await client.call<{ notes: { id: string; text: string }[] }>('bots.memory.scope.read', { scope })).notes.map(({ id, text }) => ({ id, text }));
    assert.deepEqual(await notes(team), [this.movedNote]);
    assert.deepEqual(await notes({ kind: 'group', id: this.groupId }), []);
    assert.deepEqual((await notes(bot)).map(row => row.text), ['残しておく覚書']);
  });
});

When('I schedule a new Bot conversation saying {string}', async function (this: BotWorld, body: string) {
  await click(this, 'Schedule a new conversation');
  await this.app.do({ cmd: 'type', here: true, text: body });
  await click(this, 'Save the schedule (Return)');
});

When('I open the original Scheduled Tasks for the Group', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  const status = await this.app.withManagedRunner(client => client.call<{ schedulePanel?: boolean }>('bots.status', {}));
  assert.equal(status.schedulePanel, true, 'the isolated Runner offers the local schedule panel');
  await click(this, 'Scheduled Tasks');
  this.profileUrl = 'bot-schedule-panel';
  for (let attempt = 0; attempt < 100; attempt += 1) {
    // The isolated, background app renders on demand. Give it a frame to
    // mount the native page and place it while the lease response arrives.
    await reviewLabels(this);
    try {
      const answer = await this.app.do({ cmd: 'webPanel', key: this.profileUrl, do: 'eval', wait: 0,
        js: 'document.querySelector(".schedule-target")?.textContent' });
      if ((JSON.parse(okValue(answer)) as { value?: string }).value === 'Editorial') return;
    } catch (error) {
      if (!(error instanceof Error) || !/no panel page|navigated or closed/.test(error.message)) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  const dump = await this.app.dump() as { webRuntime?: unknown };
  assert.fail(`Schedule panel not ready. Runtime ${JSON.stringify(dump.webRuntime)}. Controls ${JSON.stringify(await reviewLabels(this))}`);
});

When('I close the original Scheduled Tasks', async function (this: GroupWorld) {
  await click(this, 'Close Scheduled Tasks');
  assert.ok(!(await reviewLabels(this)).some(row => row.label === 'Close Scheduled Tasks'));
});

async function scheduleClick(world: GroupWorld, selector: string) {
  okValue(await world.app.do({ cmd: 'webPanel', do: 'click', key: world.profileUrl, selector }));
}

async function scheduleField(world: GroupWorld, label: string, value: string) {
  const query = `[aria-label=${JSON.stringify(label)}]`;
  assert.equal(await profileValue(world, `(() => {
    const field = document.querySelector(${JSON.stringify(query)});
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, ${JSON.stringify(value)});
    field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
    return field.value;
  })()`), value);
}

async function newSchedule(world: GroupWorld, title: string) {
  if (!await profileValue(world, 'Boolean(document.querySelector(".bt-task-form"))')) {
    await scheduleClick(world, 'button[title="New task"]');
  }
  await scheduleField(world, 'Name', title);
  await scheduleField(world, 'What to do', '原稿の進捗を確認する。');
}

When('I add an original daily schedule at {string} in {string}', async function (this: GroupWorld, time: string, zone: string) {
  await newSchedule(this, 'Daily seconds');
  await scheduleField(this, 'Time', time);
  await scheduleField(this, 'Time zone', zone);
  await scheduleClick(this, '.bt-task-form button[type=submit]');
  await waitForOriginalMemory(this, '.bt-task-title', 'Daily seconds');
});

When('I add an original schedule that repeats every {int} minutes', async function (this: GroupWorld, minutes: number) {
  await newSchedule(this, 'Fixed interval');
  await scheduleClick(this, 'button[aria-label="Repeat"]');
  await scheduleField(this, 'How many', String(minutes));
  await scheduleField(this, 'Unit', 'minutes');
  await scheduleClick(this, '.bt-task-form button[type=submit]');
  await waitForOriginalMemory(this, '.bt-task-title', 'Fixed interval');
});

When('I pause the original schedule {string}', async function (this: GroupWorld, title: string) {
  assert.equal(await profileValue(this, `Array.from(document.querySelectorAll('.bt-task-title'), e => e.textContent).join()`), title);
  await scheduleClick(this, 'button[aria-label="Pause task"]');
  await waitForOriginalMemory(this, '.bt-task-next', 'Paused');
});

Then('the original schedule {string} is {word}', async function (this: GroupWorld, title: string, state: string) {
  assert.ok(state === 'paused' || state === 'active');
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const shown = await profileValue(this, `Array.from(document.querySelectorAll('.bt-task'))
      .find(row => row.querySelector('.bt-task-title')?.textContent === ${JSON.stringify(title)})
      ?.querySelector('.bt-task-next')?.textContent`);
    if (typeof shown === 'string' && (state === 'paused' ? shown === 'Paused' : shown.startsWith('Next:'))) return;
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  assert.fail(`Expected ${title} to be ${state}`);
});

When('I confirm deleting the original schedule {string}', async function (this: GroupWorld, title: string) {
  assert.equal(await profileValue(this, `(() => {
    const row = [...document.querySelectorAll('.bt-task')].find(item =>
      item.querySelector('.bt-task-title')?.textContent === ${JSON.stringify(title)});
    if (row) row.dataset.featureDelete = 'selected';
    return Boolean(row);
  })()`), true);
  const row = '.bt-task[data-feature-delete="selected"]';
  await scheduleClick(this, `${row} button[aria-label="Delete task"]`);
  assert.equal(await profileValue(this, `Boolean(document.querySelector('${row} button[aria-label="Click again to delete"]'))`), true);
  await scheduleClick(this, `${row} button[aria-label="Click again to delete"]`);
});

Then('the original Scheduled Tasks shows only {string}', async function (this: GroupWorld, title: string) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const shown = await profileValue(this, 'Array.from(document.querySelectorAll(".bt-task-title"), node => node.textContent).join()');
    if (shown === title) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.fail(`The expected task ${title} did not remain on its own`);
});

Then('both original schedules still name the same Group and retain their exact timing', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { groups } = await client.call<{ groups: { id: string }[] }>('bots.groups.list', {});
    assert.equal(groups.length, 1);
    const { schedules } = await client.call<{ schedules: { title: string; paused: boolean; botTarget: unknown; botTiming: unknown; cron?: string }[] }>('bots.schedules.list', {});
    assert.deepEqual(schedules.sort((a, b) => a.title.localeCompare(b.title))
      .map(({ title, paused, botTiming, botTarget, cron }) => ({ title, paused, botTiming, botTarget, cron })), [
      { title: 'Daily seconds', paused: true, botTiming: { kind: 'daily', time: '08:25:37.000', timeZone: 'Asia/Tokyo' }, botTarget: { kind: 'group', groupId: groups[0].id }, cron: undefined },
      { title: 'Fixed interval', paused: false, botTiming: { kind: 'every', everySeconds: 420 }, botTarget: { kind: 'group', groupId: groups[0].id }, cron: undefined },
    ]);
  });
});

When('the next scheduled run response is lost after acceptance', async function (this: GroupWorld) {
  assert.equal(await profileValue(this, `(() => {
    const original = globalThis.fetch;
    const marker = document.documentElement.dataset;
    let first;
    globalThis.fetch = async (input, init) => {
      const response = await original(input, init);
      if (input !== '/api/schedule-panel/run' || !response.ok) return response;
      if (first !== undefined) {
        globalThis.fetch = original;
        marker.scheduleRetry = first === init.body ? 'same' : 'different';
        return response;
      }
      const operation = JSON.parse(init.body);
      first = operation.operationId && operation.expectedUpdatedAt ? init.body : '';
      throw new TypeError('Synthetic lost response after acceptance');
    };
    return true;
  })()`), true);
});

Then('the task row shows the lost response', async function (this: GroupWorld) {
  await waitForOriginalMemory(this, '.bt-task-failed[role="alert"]', 'Could not reach Scheduled Tasks. Check the list before trying again.');
});

Then('both requests used the same Run now operation and revision', async function (this: GroupWorld) {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const retried = await profileValue(this, 'document.documentElement.dataset.scheduleRetry');
    if (typeof retried === 'string') {
      assert.equal(retried, 'same');
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail('No second acknowledged Run now response');
});

When('I run the original interval from its task row', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  this.nextInterval ??= await this.app.withManagedRunner(async client => {
    const { schedules } = await client.call<{ schedules: { title: string; nextRunAt?: string }[] }>('bots.schedules.list', {});
    return schedules.find(row => row.title === 'Fixed interval')?.nextRunAt;
  });
  assert.ok(this.nextInterval);
  assert.equal(await profileValue(this, `(() => {
    const title = Array.from(document.querySelectorAll('.bt-task-title')).find(row => row.textContent === 'Fixed interval');
    const button = title?.closest('.bt-task')?.querySelector('button[aria-label="Run now"]');
    if (!button) return false;
    button.dataset.featureRun = 'fixed-interval';
    return true;
  })()`), true);
  await scheduleClick(this, 'button[data-feature-run="fixed-interval"]');
});

Then('the Group receives one scheduled input and its next interval is unchanged', async function (this: GroupWorld) {
  assert.ok(this.app instanceof GpuiDriver);
  await this.app.withManagedRunner(async client => {
    const { groups } = await client.call<{ groups: { id: string }[] }>('bots.groups.list', {});
    assert.equal(groups.length, 1);
    const deadline = Date.now() + 10_000;
    do {
      const { schedules } = await client.call<{ schedules: { title: string; runs: number; nextRunAt?: string; lastRun?: { outcome: string } }[] }>('bots.schedules.list', {});
      const interval = schedules.find(row => row.title === 'Fixed interval');
      if (interval?.lastRun?.outcome === 'sent') {
        const { events } = await client.call<{ events: { kind: string; text?: string }[] }>('bots.groups.read', { groupId: groups[0].id });
        assert.equal(events.filter(event => event.kind === 'post' && event.text?.includes('原稿の進捗を確認する。')).length, 1);
        assert.equal(interval.runs, 1);
        assert.equal(interval.nextRunAt, this.nextInterval);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 80));
    } while (Date.now() < deadline);
    assert.fail('The selected Group did not receive a schedule receipt');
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

// The Browser pane's own tab strip and page controls (browser-tab-controls.feature):
// opening, choosing, closing, reopening, duplicating, moving and cycling tabs, its
// History, Find in the page and the page's editing commands.
//
// These are the GPUI app's tabs inside the web runtime, not BrowserBear's agent
// tabs (browser-pane.feature). The dump's `panels.browser.tabs` is what the
// strip draws, in the order it draws them.
import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { okValue, sleep, type Dump } from '../support/driver.ts';
import { pane } from '../support/pane.ts';
import { sites } from '../support/web-runtime.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Tab = { id: string; title: string; url: string; loading?: boolean; selected: boolean; pinned?: boolean };
type Browser = {
  tabs?: Tab[];
  selectedTab?: string | null;
  history?: { title: string; url: string }[];
  historyOpen?: boolean;
  find?: string;
};
type Route = { inspectable: boolean; reason?: string };
type PipRoute = { available: boolean; reason?: string };
type PipSample = { format: string; width: number; height: number; bytes: number; quality: number };
type PipBefore = {
  selected: string | null | undefined;
  tabs: Pick<Tab, 'id' | 'title' | 'url' | 'selected' | 'pinned'>[];
};
type ControlsWorld = ThreadbearWorld & {
  controlThread?: string;
  inspectorKey?: string;
  pipKey?: string;
  pipBackgroundKey?: string;
  pipBefore?: PipBefore;
  pipSample?: PipSample;
};

const browser = (d: Dump): Browser | undefined =>
  (d as Dump & { panels?: { browser?: Browser } }).panels?.browser;
const tabs = (d: Dump): Tab[] => browser(d)?.tabs ?? [];
const selectedTab = (d: Dump): Tab | undefined => tabs(d).find((tab) => tab.selected);
const tab = (d: Dump, title: string): Tab | undefined => tabs(d).find((t) => t.title === title);

function sameUrl(one: string, other: string): boolean {
  try {
    return new URL(one).href === new URL(other).href;
  } catch {
    return one === other;
  }
}

async function clickTip(world: ThreadbearWorld, tip: string): Promise<void> {
  await world.app.do({ cmd: 'click', tip });
}

async function ensureBrowser(world: ControlsWorld): Promise<void> {
  const thread = await world.open('Morning brief');
  world.controlThread = thread.id;
  const existing = pane(await world.app.dump());
  if (existing?.section !== 'threadbear.browser') {
    await world.app.do({ cmd: 'click', tipPrefix: "This thread's browser" });
  }
  await world.until('the Browser pane and its strip', (d) => browser(d) !== undefined);
}

/** A new tab at `url`, its page loaded and titled `title`. */
async function openPage(world: ControlsWorld, url: string, title: string): Promise<void> {
  const before = tabs(await world.app.dump()).length;
  await world.app.do({ cmd: 'click', tipPrefix: 'New Browser tab' });
  await world.app.do({ cmd: 'type', text: url, here: true });
  await world.app.do({ cmd: 'return' });
  await world.until(`a Browser tab at ${url}`, (d) => {
    const shown = tabs(d);
    return shown.length === before + 1 &&
      shown.some((t) => sameUrl(t.url, url) && t.title === title && t.loading === false);
  }, 25_000);
}

async function pageId(world: ControlsWorld): Promise<{ id: string; title: string }> {
  const d = await world.app.dump();
  const shown = selectedTab(d);
  assert.ok(shown, 'the Browser has no selected tab');
  assert.ok(world.controlThread, 'the Browser was not opened for a thread');
  return { id: shown.id, title: shown.title };
}

async function evalPage(world: ControlsWorld, js: string): Promise<void> {
  const shown = await pageId(world);
  const thread = world.controlThread;
  assert.ok(thread, 'the Browser was not opened for a thread');
  await world.app.do({
    cmd: 'webPanel',
    do: 'eval',
    key: `browser:${thread}:${shown.id}`,
    js,
  });
}

Given('the Browser has two pages open in this thread', async function (this: ControlsWorld) {
  await ensureBrowser(this);
  await openPage(this, sites().home, 'Panel home');
  await openPage(this, `${sites().other}/video`, 'Video');
});

Given('the Browser has one page open in this thread', async function (this: ControlsWorld) {
  await ensureBrowser(this);
  await openPage(this, sites().home, 'Panel home');
});

Given('the Browser page says {string}', async function (this: ControlsWorld, words: string) {
  await ensureBrowser(this);
  await openPage(this, sites().home, 'Panel home');
  await evalPage(this, `document.body.textContent = ${JSON.stringify(words)}; true`);
});

Given('the Browser page has {string} selected', async function (this: ControlsWorld, words: string) {
  await ensureBrowser(this);
  await openPage(this, sites().home, 'Panel home');
  await evalPage(this, `(() => {
    document.body.textContent = ${JSON.stringify(words)};
    const range = document.createRange();
    range.selectNodeContents(document.body);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  })()`);
});

Then('the Browser tab strip shows {int} tab(s) with {string} selected', async function (this: ThreadbearWorld, count: number, title: string) {
  await this.until(`the Browser strip with ${count} tab(s) and ${title} selected`, (d) =>
    tabs(d).length === count && selectedTab(d)?.title === title);
});

Then('the Browser tab strip shows {int} tab(s) at {string}', async function (this: ThreadbearWorld, count: number, title: string) {
  await this.until(`the Browser strip with ${count} tab(s) at ${title}`, (d) =>
    tabs(d).length === count && tabs(d).every((t) => t.title === title));
});

Then('the Browser tab strip shows {int} tab(s)', async function (this: ThreadbearWorld, count: number) {
  await this.until(`the Browser strip with ${count} tab(s)`, d =>
    browser(d) !== undefined && tabs(d).length === count);
});

Then('the Browser tab strip shows {string} selected', async function (this: ThreadbearWorld, title: string) {
  await this.until(`${title} selected in the Browser strip`, (d) => selectedTab(d)?.title === title);
});

When('I choose the Browser tab {string}', async function (this: ThreadbearWorld, title: string) {
  await clickTip(this, `Show Browser tab ${title}`);
});

When('I close the Browser tab {string}', async function (this: ThreadbearWorld, title: string) {
  await clickTip(this, `Close Browser tab ${title}`);
});

When('I close the selected Browser tab', async function (this: ThreadbearWorld) {
  const shown = selectedTab(await this.app.dump());
  assert.ok(shown, 'the Browser has no selected tab to close');
  await clickTip(this, `Close Browser tab ${shown.title}`);
});

// The human inspector's route only. This must never click Inspect: the real
// DevTools window would take a screen and is a manual check.
Then('the inspector route accepts the selected Browser page', async function (this: ControlsWorld) {
  const shown = selectedTab(await this.app.dump());
  assert.ok(shown, 'the Browser has no selected page');
  assert.ok(this.controlThread, 'the Browser was not opened for a thread');
  const key = `browser:${this.controlThread}:${shown.id}`;
  this.inspectorKey = key;
  const result = JSON.parse(okValue(await this.app.do({ cmd: 'webPanel', do: 'inspect-route', key }))) as Route;
  assert.equal(result.inspectable, true, result.reason ?? '');
});

Then('the inspector route refuses the closed Browser tab', async function (this: ControlsWorld) {
  const key = this.inspectorKey;
  assert.ok(key, 'no Browser tab was remembered for the inspector route');
  const result = JSON.parse(okValue(await this.app.do({ cmd: 'webPanel', do: 'inspect-route', key }))) as Route;
  assert.equal(result.inspectable, false);
  assert.equal(result.reason, 'NoSuchTab');
});

Then('the inspector route refuses a page outside the Browser', async function (this: ControlsWorld) {
  const result = JSON.parse(okValue(await this.app.do({ cmd: 'webPanel', do: 'inspect-route', key: 'convex:not-a-browser-page' }))) as Route;
  assert.equal(result.inspectable, false);
  assert.equal(result.reason, 'NotBrowserPage');
});

When('I open an empty Browser tab', async function (this: ControlsWorld) {
  const before = tabs(await this.app.dump()).length;
  await this.app.do({ cmd: 'click', tipPrefix: 'New Browser tab' });
  await this.until('an empty Browser tab selected', (d) => {
    const shown = selectedTab(d);
    return tabs(d).length === before + 1 && shown !== undefined && shown.url === '';
  });
});

Then('the inspector route refuses the uncommitted Browser page', async function (this: ControlsWorld) {
  const shown = selectedTab(await this.app.dump());
  assert.ok(shown, 'the Browser has no selected page');
  assert.ok(this.controlThread, 'the Browser was not opened for a thread');
  const key = `browser:${this.controlThread}:${shown.id}`;
  const result = JSON.parse(okValue(await this.app.do({ cmd: 'webPanel', do: 'inspect-route', key }))) as Route;
  assert.equal(result.inspectable, false);
  assert.equal(result.reason, 'NotReady');
});

Then('the picture-in-picture route accepts the selected Browser page', async function (this: ControlsWorld) {
  const d = await this.app.dump();
  const shown = selectedTab(d);
  assert.ok(shown, 'the Browser has no selected page');
  assert.ok(this.controlThread, 'the Browser was not opened for a thread');
  const key = `browser:${this.controlThread}:${shown.id}`;
  const other = tabs(d).find((tab) => tab.id !== shown.id);
  this.pipKey = key;
  this.pipBackgroundKey = other ? `browser:${this.controlThread}:${other.id}` : undefined;
  this.pipBefore = {
    selected: browser(d)?.selectedTab,
    tabs: tabs(d).map(({ id, title, url, selected, pinned }) => ({ id, title, url, selected, pinned })),
  };
  const result = JSON.parse(okValue(await this.app.do({
    cmd: 'webPanel', do: 'picture-in-picture', operation: 'route', key,
  }))) as PipRoute;
  assert.equal(result.available, true, result.reason ?? '');
});

Then('the picture-in-picture route refuses the background Browser tab', async function (this: ControlsWorld) {
  const key = this.pipBackgroundKey;
  assert.ok(key, 'no background Browser tab was remembered for picture in picture');
  const result = JSON.parse(okValue(await this.app.do({
    cmd: 'webPanel', do: 'picture-in-picture', operation: 'route', key,
  }))) as PipRoute;
  assert.equal(result.available, false);
  assert.equal(result.reason, 'That Browser tab is no longer selected.');
});

Then('the picture-in-picture route refuses the uncommitted Browser page', async function (this: ControlsWorld) {
  const shown = selectedTab(await this.app.dump());
  assert.ok(shown, 'the Browser has no selected page');
  assert.ok(this.controlThread, 'the Browser was not opened for a thread');
  const key = `browser:${this.controlThread}:${shown.id}`;
  const result = JSON.parse(okValue(await this.app.do({
    cmd: 'webPanel', do: 'picture-in-picture', operation: 'route', key,
  }))) as PipRoute;
  assert.equal(result.available, false);
  assert.ok(result.reason, 'the uncommitted page should say why');
});

When('I sample the selected Browser page in picture in picture', async function (this: ControlsWorld) {
  const key = this.pipKey;
  assert.ok(key, 'the picture-in-picture route was not accepted');
  this.pipSample = JSON.parse(okValue(await this.app.do({
    cmd: 'webPanel', do: 'picture-in-picture', operation: 'sample', key,
  }))) as PipSample;
});

When('the selected Browser page has a protected picture-in-picture fixture', async function (this: ControlsWorld) {
  await evalPage(this, `(() => {
    const input = document.createElement('input');
    input.type = 'password';
    input.value = 'synthetic-fixture-value';
    document.body.append(input);
    return true;
  })()`);
});

Then('the picture-in-picture route stays structurally available', async function (this: ControlsWorld) {
  const key = this.pipKey;
  assert.ok(key, 'the picture-in-picture route was not accepted');
  const result = JSON.parse(okValue(await this.app.do({
    cmd: 'webPanel', do: 'picture-in-picture', operation: 'route', key,
  }))) as PipRoute;
  assert.equal(result.available, true, result.reason ?? '');
});

Then('the picture-in-picture sample refuses the protected page', async function (this: ControlsWorld) {
  const key = this.pipKey;
  assert.ok(key, 'the picture-in-picture route was not accepted');
  await assert.rejects(
    () => this.app.do({ cmd: 'webPanel', do: 'picture-in-picture', operation: 'sample', key }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.message.split('\n', 1)[0], "webPanel: The Browser page can't be sampled.");
      assert.doesNotMatch(error.message, /jpeg|synthetic-fixture-value/i);
      return true;
    },
  );
});

Then('the picture-in-picture sample is bounded and JPEG', async function (this: ControlsWorld) {
  const sample = this.pipSample;
  assert.ok(sample, 'the picture-in-picture sample is missing');
  assert.equal(sample.format, 'jpeg');
  assert.ok(sample.width > 0 && sample.width <= 8192, `width ${sample.width}`);
  assert.ok(sample.height > 0 && sample.height <= 8192, `height ${sample.height}`);
  assert.ok(sample.bytes > 0 && sample.bytes <= 2 * 1024 * 1024, `bytes ${sample.bytes}`);
  assert.ok(sample.width * sample.height <= 16 * 1024 * 1024, 'the sample exceeds 16 MP');
  assert.ok(sample.quality === 70 || sample.quality === 40, `quality ${sample.quality}`);
});

Then('the Browser tabs and selection are unchanged', async function (this: ControlsWorld) {
  const before = this.pipBefore;
  assert.ok(before, 'no Browser tab state was remembered');
  const d = await this.app.dump();
  assert.equal(browser(d)?.selectedTab, before.selected);
  const after = tabs(d).map(({ id, title, url, selected, pinned }) => ({ id, title, url, selected, pinned }));
  assert.deepEqual(after, before.tabs);
});

When('I reopen the last closed Browser tab', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tipPrefix: 'Reopen' });
});

When('I duplicate the selected Browser tab', async function (this: ThreadbearWorld) {
  await clickTip(this, 'Open this page in another Browser tab');
});

When('I move the selected Browser tab left', async function (this: ThreadbearWorld) {
  await clickTip(this, 'Move this Browser tab left');
});

When('I pin the selected Browser tab', async function (this: ThreadbearWorld) {
  await clickTip(this, 'Keep this Browser tab first and open');
});

Then('the Browser tab strip shows {string} pinned', async function (this: ThreadbearWorld, title: string) {
  await this.until(`${title} pinned in the Browser strip`, (d) => tab(d, title)?.pinned === true);
});

Then('the Browser tab strip lists {string} then {string}', async function (this: ThreadbearWorld, first: string, second: string) {
  await this.until(`${first} then ${second} in the Browser strip`, (d) => {
    const shown = tabs(d);
    return shown.length === 2 && shown[0]?.title === first && shown[1]?.title === second;
  });
});

When('I switch to the next Browser tab', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'menu-key', modifiers: ['ctrl'], key: 'tab' });
});

Then('the page at {string} is showing', async function (this: ThreadbearWorld, title: string) {
  await this.until(`${title} showing`, (d) => selectedTab(d)?.title === title);
});

Then('the Browser page is still showing', async function (this: ThreadbearWorld) {
  await this.until('a Browser page still selected', (d) => selectedTab(d) !== undefined);
});

When('I open Browser history', async function (this: ThreadbearWorld) {
  await clickTip(this, "Pages this thread's Browser has visited");
});

Then('Browser history lists {string} and {string}', async function (this: ThreadbearWorld, first: string, second: string) {
  await this.until(`Browser history with ${first} and ${second}`, (d) => {
    const rows = browser(d)?.history ?? [];
    return rows.some((row) => row.title === first) && rows.some((row) => row.title === second);
  });
});

When('I choose the Browser history page {string}', async function (this: ThreadbearWorld, title: string) {
  const row = (browser(await this.app.dump())?.history ?? []).find((visit) => visit.title === title);
  assert.ok(row, `Browser history has no ${title}`);
  await clickTip(this, `Open ${row.url}`);
});

Then('Browser history is closed', async function (this: ThreadbearWorld) {
  await this.until('Browser history closed', (d) => browser(d)?.historyOpen === false);
});

When('I find {string} in the page', async function (this: ThreadbearWorld, query: string) {
  const draft = (await this.app.dump()).composer.text;
  await clickTip(this, 'Find in this page');
  await this.app.do({ cmd: 'type', text: query, here: true });
  assert.equal((await this.app.dump()).composer.text, draft);
});

Then('the Browser find bar says {string}', async function (this: ThreadbearWorld, line: string) {
  let actual: string | undefined;
  try {
    await this.until(`the Browser find bar saying ${line}`, (d) => {
      actual = browser(d)?.find;
      return actual === line;
    });
  } catch (error) {
    throw new Error(`Expected Browser find ${JSON.stringify(line)}, got ${JSON.stringify(actual)}`, { cause: error });
  }
});

When('I press Enter in the Browser find bar', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'menu-key', key: 'enter' });
});

When('I press Escape in the Browser find bar', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'menu-key', key: 'escape' });
});

Then('the Browser find bar is closed', async function (this: ThreadbearWorld) {
  await this.until('the Browser find bar closed', (d) => browser(d)?.find === undefined);
});

When('I open the Browser editing controls', async function (this: ThreadbearWorld) {
  await clickTip(this, 'Cut, copy, paste and select in this page');
});

When('I copy from the Browser page', async function (this: ThreadbearWorld) {
  await clickTip(this, "Copy the page's selection");
});

Then('the Browser clipboard holds {string}', async function (this: ThreadbearWorld, words: string) {
  let held = '';
  for (let i = 0; i < 30; i += 1) {
    held = String(JSON.parse(okValue(await this.app.do({ cmd: 'clipboard' }))));
    if (held === words) return;
    await sleep(100);
  }
  assert.equal(held, words);
});

// The Browser pane and BrowserBear's handoff (browser-pane.feature), against
// the stand-in BrowserBear in support/browserbear.ts.
import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { okValue, sleep, type Dump } from '../support/driver.ts';
import { pane } from '../support/pane.ts';
import { sites } from '../support/web-runtime.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Page = { title: string; host: string; buttons: string[] };
type BrowserWorld = ThreadbearWorld & { pages?: Map<string, number> };

const bear = (world: ThreadbearWorld) => {
  assert.ok(world.bear, 'the scenario has no stand-in BrowserBear (tag it @browserbear)');
  return world.bear;
};

const tabOf = (world: BrowserWorld, title: string): number => {
  const tab = world.pages?.get(title);
  assert.ok(tab, `no page called "${title}"`);
  return tab;
};

Given('BrowserBear has {string} at {string} open for {string}', async function (this: BrowserWorld, title: string, url: string, threadTitle: string) {
  const thread = await this.until(`a thread called "${threadTitle}"`, (d) => this.thread(d, threadTitle));
  this.pages ??= new Map();
  const tabId = 1000 + this.pages.size;
  this.pages.set(title, tabId);
  bear(this).open({ tabId, url, title, thread: thread.id, state: 'working', action: 'reading the page', openedAt: Date.now() });
});

When('the agent hands {string} to me', function (this: BrowserWorld, title: string) {
  bear(this).handOver(tabOf(this, title));
});

const browserButton = (d: Dump) => d.rails?.right.find((b) => b.title === 'Browser');

Then("the right rail's Browser button shows {int} page(s)", async function (this: ThreadbearWorld, pages: number) {
  await this.until(`the Browser button counting ${pages}`, (d) => browserButton(d)?.badge === pages);
});

When("I click the right rail's Browser button", async function (this: ThreadbearWorld) {
  await this.until('the Browser button on the right rail', browserButton);
  await this.app.do({ cmd: 'click', tipPrefix: "This thread's browser" });
});

// The pane's pages while it's on show (GPUI's dump has them as `panels.browser`).
const listed = (d: Dump): Page[] | undefined => {
  const b = (d as Dump & { panels?: { browser?: { pages?: Page[] } } }).panels?.browser;
  return b ? b.pages ?? [] : undefined;
};

Then('the Browser pane lists {string} from {string} with {string}', async function (this: ThreadbearWorld, title: string, host: string, buttons: string) {
  await this.until(`"${title}" (${host}) in the Browser pane with ${buttons}`, (d) => listed(d)?.some((p) => p.title === title && p.host === host && p.buttons.join(', ') === buttons));
});

const tips: Record<string, string> = {
  'Show window': "Bring this page's window to the front",
  Done: "Tell the agent you've finished here",
};

When('I press {string} on {string}', async function (this: ThreadbearWorld, button: string, title: string) {
  await this.until(`"${title}" with ${button} in the Browser pane`, (d) => listed(d)?.some((p) => p.title === title && p.buttons.includes(button)));
  await this.app.do({ cmd: 'click', tipPrefix: tips[button] });
});

When('I press the Japanese browser window control', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'click', tip: 'Heliumでこのページのウインドウを前面に表示する' });
});

async function heard(world: ThreadbearWorld, what: string, check: (h: { cmd: string; args: Record<string, unknown>; thread?: string }) => boolean): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (bear(world).heard.some(check)) return;
    await sleep(100);
  }
  assert.fail(`BrowserBear never heard ${what}; it heard ${JSON.stringify(bear(world).heard)}`);
}

Then('BrowserBear was asked to show that page for {string}', async function (this: BrowserWorld, threadTitle: string) {
  const thread = this.thread(await this.app.dump(), threadTitle);
  const tab = [...(this.pages?.values() ?? [])][0];
  await heard(this, `panelShow for tab ${tab}`, (h) => h.cmd === 'panelShow' && h.args.tab === tab && h.args.profile === 'agent-chrome' && h.thread === thread?.id);
});

Then("BrowserBear was told I'm done with {string}", async function (this: BrowserWorld, title: string) {
  const tab = tabOf(this, title);
  await heard(this, `markDone for tab ${tab}`, (h) => h.cmd === 'markDone' && h.args.tab === tab);
});

Then('BrowserBear was asked to hand over {string}', async function (this: ThreadbearWorld, url: string) {
  await heard(this, `a handoff of ${url}`, (h) => h.cmd === 'handoff' && h.args.tab === url);
  // Its answer is back by now; a beat for the app to have opened nothing.
  await sleep(500);
});

Then('BrowserBear was asked to open {string} in window {int} of {string}', async function (this: ThreadbearWorld, url: string, windowId: number, profile: string) {
  await heard(this, `${url} opened in window ${windowId}`, (h) => h.cmd === 'panelChromeOpen' && h.args.url === url && h.args.windowId === windowId && h.args.profile === profile);
});

Then('{string} was opened in the browser', async function (this: ThreadbearWorld, url: string) {
  const seen: string[] = [];
  for (let i = 0; i < 60; i += 1) {
    seen.push(...(JSON.parse(okValue(await this.app.do({ cmd: 'opened' }))) as string[]));
    if (seen.includes(url)) return;
    await sleep(100);
  }
  assert.fail(`${url} wasn't opened; what was: ${JSON.stringify(seen)}`);
});

// The GPUI app's own Browser tabs, for the normal-quit restoration scenario.
// They are the same dump shape browser-tab-controls.steps.ts drives; the
// restored non-selected tabs have no page yet, so their dump title falls back
// to the address and these steps compare addresses.
type EmbeddedTab = { id: string; title: string; url: string; loading?: boolean; selected: boolean; pinned?: boolean };
type RestartWorld = ThreadbearWorld & { restartTabIds?: Record<string, string> };

const embedded = (d: Dump): EmbeddedTab[] =>
  (d as Dump & { panels?: { browser?: { tabs?: EmbeddedTab[] } } }).panels?.browser?.tabs ?? [];
const selectedEmbedded = (d: Dump): EmbeddedTab | undefined => embedded(d).find((tab) => tab.selected);

function sameUrl(one: string, other: string): boolean {
  try {
    return new URL(one).href === new URL(other).href;
  } catch {
    return one === other;
  }
}

/** The synthetic fixture's three pages, by the name the scenario uses. */
function pageNames(): [string, string][] {
  return [
    ['Panel home', sites().home],
    ['Video', `${sites().other}/video`],
    ['Docs', `${sites().other}/docs`],
  ];
}

function pageUrl(name: string): string {
  const found = pageNames().find(([known]) => known === name);
  if (!found) throw new Error(`no fixture page called "${name}"`);
  return found[1];
}

async function ensureEmbeddedBrowser(world: ThreadbearWorld): Promise<void> {
  await world.open('Morning brief');
  if (pane(await world.app.dump())?.section !== 'threadbear.browser') {
    await world.app.do({ cmd: 'click', tipPrefix: "This thread's browser" });
  }
  await world.until('the Browser pane and its strip', (d) => (d as Dump & { panels?: { browser?: unknown } }).panels?.browser !== undefined);
}

async function openEmbeddedPage(world: ThreadbearWorld, url: string, title: string): Promise<void> {
  const before = embedded(await world.app.dump()).length;
  await world.app.do({ cmd: 'click', tipPrefix: 'New Browser tab' });
  await world.app.do({ cmd: 'type', text: url, here: true });
  await world.app.do({ cmd: 'return' });
  await world.until(`a Browser tab at ${url}`, (d) => {
    const shown = embedded(d);
    return shown.length === before + 1 &&
      shown.some((tab) => sameUrl(tab.url, url) && tab.title === title && tab.loading === false);
  }, 25_000);
}

Given('the Browser has three pages open in this thread', async function (this: ThreadbearWorld) {
  await ensureEmbeddedBrowser(this);
  await openEmbeddedPage(this, pageUrl('Panel home'), 'Panel home');
  await openEmbeddedPage(this, pageUrl('Video'), 'Video');
  await openEmbeddedPage(this, pageUrl('Docs'), 'Docs');
});

When('I show the restored embedded Browser pane', async function (this: ThreadbearWorld) {
  await ensureEmbeddedBrowser(this);
});

When('I remember the Browser tab ids', async function (this: RestartWorld) {
  const shown = embedded(await this.app.dump());
  const ids: Record<string, string> = {};
  for (const [name] of pageNames()) {
    const tab = shown.find((candidate) => sameUrl(candidate.url, pageUrl(name)));
    assert.ok(tab, `the ${name} tab is open`);
    ids[name] = tab.id;
  }
  this.restartTabIds = ids;
});

Then('the Browser tab strip lists {string}, {string} and {string} in order', async function (this: ThreadbearWorld, first: string, second: string, third: string) {
  const names = [first, second, third];
  await this.until(`the Browser strip in order ${names.join(', ')}`, (d) => {
    const shown = embedded(d);
    return shown.length === 3 && names.every((name, index) => sameUrl(shown[index]?.url ?? '', pageUrl(name)));
  });
});

Then('the Browser tab strip has {string} selected', async function (this: ThreadbearWorld, name: string) {
  const url = pageUrl(name);
  await this.until(`${name} selected in the Browser strip`, (d) => {
    const shown = selectedEmbedded(d);
    return shown !== undefined && sameUrl(shown.url, url);
  });
});

Then('the Browser tab strip has {string} pinned', async function (this: ThreadbearWorld, name: string) {
  const url = pageUrl(name);
  await this.until(`${name} pinned in the Browser strip`, (d) =>
    embedded(d).some((tab) => sameUrl(tab.url, url) && tab.pinned === true));
});

Then('the Browser tab ids are fresh', async function (this: RestartWorld) {
  const before = this.restartTabIds;
  assert.ok(before, 'the Browser tab ids were not remembered before the restart');
  const shown = embedded(await this.app.dump());
  for (const [name] of pageNames()) {
    const tab = shown.find((candidate) => sameUrl(candidate.url, pageUrl(name)));
    assert.ok(tab, `the ${name} tab came back`);
    assert.notEqual(tab.id, before[name], `the ${name} tab kept its old id`);
  }
});

// Restored non-selected tabs stay lazy: no CEF page is made for them until
// one is chosen. `webPanels.pages` is every page the app keeps.
Then('only the selected Browser tab has a page', async function (this: ThreadbearWorld) {
  await this.until('only the selected Browser tab with a page', (d) => {
    const shown = selectedEmbedded(d);
    const thread = d.selection?.id;
    if (!shown || !thread) return false;
    const prefix = `browser:${thread}:`;
    const keys = ((d as Dump & { webPanels?: { pages?: { key: string }[] } }).webPanels?.pages ?? [])
      .map((page) => page.key)
      .filter((key) => key.startsWith(prefix));
    return keys.length === 1 && keys[0] === `${prefix}${shown.id}`;
  });
});

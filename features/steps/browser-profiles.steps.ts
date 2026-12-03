// The Browser pane's new-tab menu and its named profiles (browser-profiles.feature).
// No real profile files or credentials: the feature uses the demo threads and
// the synthetic web-runtime fixture.
import assert from 'node:assert/strict';
import { Given, Then, When } from '@cucumber/cucumber';
import { sites } from '../support/web-runtime.ts';
import { SITE_DATA_WORKER } from '../support/web-pages.ts';
import type { ThreadbearWorld } from '../support/world.ts';
import { okValue, sleep, type Dump } from '../support/driver.ts';

type BrowserTab = { id: string; title?: string; url?: string; profile?: string | null; selected?: boolean; loading?: boolean };
type PopupDump = {
  pending?: number;
  active?: number;
  created?: number;
  native?: number;
  popup?: boolean;
  windowed?: boolean;
};
type BrowserDump = Dump & {
  panels?: { browser?: { tabs?: BrowserTab[]; selectedTab?: string | null; notice?: string } };
  composer?: { text?: string };
  webPanels?: {
    pages?: { key?: string; popups?: PopupDump }[];
    browserPopups?: { active?: number; created?: number };
  };
};
type ProfileWorld = ThreadbearWorld & {
  rememberedBrowserTabs?: { id: string; profile?: string | null }[];
  profileMenu?: string[];
  profileOpenBefore?: number;
  directThread?: string;
  cloneSourceId?: string;
  cloneSourceUrl?: string;
  cloneDraft?: string;
  siteTabs?: Record<string, string>;
  humanDefaultTab?: string;
  humanDefaultUrl?: string;
  agentOrdinaryTab?: string;
  agentOrdinaryUrl?: string;
};

const browserTabs = (d: Dump): BrowserTab[] =>
  (d as BrowserDump).panels?.browser?.tabs ?? [];

const selectedTab = (d: Dump): BrowserTab | undefined =>
  browserTabs(d).find(tab => tab.selected) ??
  browserTabs(d).find(tab => tab.id === (d as BrowserDump).panels?.browser?.selectedTab);

async function selectProfileTab(world: ProfileWorld, id: string): Promise<void> {
  const dump = await world.app.dump();
  const tabs = browserTabs(dump);
  const target = tabs.findIndex(tab => tab.id === id);
  const selected = tabs.findIndex(tab => tab.id === selectedTab(dump)?.id);
  assert.ok(target >= 0 && selected >= 0, 'both Browser tabs are in the strip');
  if (target !== selected) {
    // Tabs without a live CEF page have a numbered label. Use the Browser's
    // tab shortcut so lazy and horizontally scrolled tabs can both be reached.
    const current = tabs[selected];
    const title = current.title && current.title !== current.url ? current.title : `Tab ${selected + 1}`;
    await world.app.do({ cmd: 'click', tip: `Show Browser tab ${[...title].slice(0, 32).join('')}` });
    const focused = selectedTab(await world.app.dump());
    const from = tabs.findIndex(tab => tab.id === focused?.id);
    assert.ok(from >= 0, 'the focused Browser tab is in the strip');
    const forward = (target - from + tabs.length) % tabs.length;
    const back = tabs.length - forward;
    const modifiers = forward <= back ? ['ctrl'] : ['ctrl', 'shift'];
    for (let i = 0; i < Math.min(forward, back); i += 1) {
      await world.app.do({ cmd: 'menu-key', key: 'tab', modifiers });
    }
  }
  await world.until('the requested profile tab is selected and loaded', d => {
    const tab = selectedTab(d);
    return tab?.id === id && tab.loading === false ? d : undefined;
  }, 25_000);
}

async function evalSelected(world: ProfileWorld, js: string): Promise<unknown> {
  const tab = selectedTab(await world.app.dump() as BrowserDump);
  assert.ok(tab, 'the Browser has no selected tab');
  assert.ok(world.directThread, 'the Browser was not opened for a thread');
  const raw = okValue(await world.app.do({
    cmd: 'webPanel',
    do: 'eval',
    key: `browser:${world.directThread}:${tab.id}`,
    js,
  }));
  return (JSON.parse(raw) as { value?: unknown }).value;
}

async function evalTab(world: ProfileWorld, id: string, js: string): Promise<unknown> {
  assert.ok(world.directThread, 'the Browser was not opened for a thread');
  const raw = okValue(await world.app.do({
    cmd: 'webPanel',
    do: 'eval',
    key: `browser:${world.directThread}:${id}`,
    js,
  }));
  return (JSON.parse(raw) as { value?: unknown }).value;
}

async function agentDirect(world: ProfileWorld, command: Record<string, unknown>): Promise<Record<string, unknown>> {
  assert.ok(world.directThread, 'the Browser was not opened for a thread');
  return JSON.parse(okValue(await world.app.do({
    cmd: 'mock', method: 'browserDirect', params: { threadId: world.directThread, command },
  }))) as Record<string, unknown>;
}

const humanDataScript = `({
  local: localStorage.getItem('tb-human-login'),
  persistentCookie: document.cookie.split('; ').find(part => part.startsWith('tb-human-persistent=')) ?? null,
  sessionCookie: document.cookie.split('; ').find(part => part.startsWith('tb-human-session=')) ?? null
})`;

async function ensureBrowser(world: ProfileWorld, title: string): Promise<void> {
  // A profile menu from the conversation we are leaving is not this one's.
  await world.app.do({ cmd: 'escape' });
  const thread = await world.open(title);
  world.directThread = thread.id;
  const before = await world.app.dump() as BrowserDump;
  if (!before.panels?.browser) {
    await world.app.do({ cmd: 'click', tipPrefix: "This thread's browser" });
  }
  await world.until(`the Browser pane for ${title}`, d => (d as BrowserDump).panels?.browser !== undefined);
}

async function profileMenuLines(world: ProfileWorld): Promise<string[]> {
  const raw = okValue(await world.app.do({ cmd: 'context-menus' }));
  return (JSON.parse(raw) as string[][]).flat();
}

async function openProfileMenu(world: ProfileWorld): Promise<string[]> {
  let lines = await profileMenuLines(world);
  if (!lines.includes('Normal tab')) {
    await world.app.do({ cmd: 'click', title: 'Profiles' });
    lines = [];
  }
  for (let tries = 0; tries < 60 && !lines.includes('Normal tab'); tries += 1) {
    await sleep(100);
    lines = await profileMenuLines(world);
  }
  assert.ok(lines.includes('Normal tab'), `the profile menu did not open: ${JSON.stringify(lines)}`);
  world.profileMenu = lines;
  return lines;
}

async function rememberTabs(world: ProfileWorld): Promise<void> {
  world.rememberedBrowserTabs = browserTabs(await world.app.dump() as BrowserDump)
    .map(tab => ({ id: tab.id, profile: tab.profile }));
}

Given('I remember the open Browser tabs', async function (this: ProfileWorld) {
  await rememberTabs(this);
  assert.ok(this.rememberedBrowserTabs && this.rememberedBrowserTabs.length >= 2);
});

When('I open the profile menu', async function (this: ProfileWorld) {
  await openProfileMenu(this);
});

Then('the profile menu offers {string}', async function (this: ProfileWorld, item: string) {
  assert.ok(this.profileMenu?.includes(item), `${item} in ${JSON.stringify(this.profileMenu)}`);
});

Then('the profile menu lists {string}', async function (this: ProfileWorld, item: string) {
  assert.ok(this.profileMenu?.includes(item), `${item} in ${JSON.stringify(this.profileMenu)}`);
});

Then('the profile menu does not list {string}', async function (this: ProfileWorld, item: string) {
  assert.ok(!this.profileMenu?.includes(item), `${item} in ${JSON.stringify(this.profileMenu)}`);
});

When('I create a named Browser profile {string}', async function (this: ProfileWorld, name: string) {
  await openProfileMenu(this);
  await this.app.do({ cmd: 'click', title: 'New named profile…' });
  let dialogReady = false;
  for (let tries = 0; tries < 60 && !dialogReady; tries += 1) {
    const labels = JSON.parse(okValue(await this.app.do({ cmd: 'labels' }))) as { label: string }[];
    dialogReady = labels.some(label => label.label === 'Create');
    if (!dialogReady) await sleep(50);
  }
  assert.ok(dialogReady, 'the named profile dialog opened');
  await this.app.do({ cmd: 'type', text: name, here: true });
  await this.app.do({ cmd: 'click', title: 'Create' });
  await this.until(`a Browser tab in the new profile ${name}`, d => {
    const tab = selectedTab(d);
    return tab?.profile ? d : undefined;
  });
});

When('I open a named Browser tab in {string}', async function (this: ProfileWorld, name: string) {
  await openProfileMenu(this);
  this.profileOpenBefore = browserTabs(await this.app.dump() as BrowserDump).length;
  await this.app.do({ cmd: 'click', title: name });
  await this.until(`a named Browser tab in ${name}`, d => {
    const tab = selectedTab(d);
    return tab?.profile && browserTabs(d).length > (this.profileOpenBefore ?? 0) ? d : undefined;
  });
});

Then('a new selected Browser tab is bound to a named profile', async function (this: ProfileWorld) {
  const d = await this.app.dump() as BrowserDump;
  const tabs = browserTabs(d);
  const tab = selectedTab(d);
  assert.ok(tab, 'the named tab is selected');
  assert.ok(tab.profile, 'the selected tab has a named profile');
  assert.equal(tabs.length, (this.profileOpenBefore ?? 0) + 1);
  assert.ok(!this.rememberedBrowserTabs?.some(old => old.id === tab.id));
});

Then('the selected named tab can load a page', async function (this: ProfileWorld) {
  const tab = selectedTab(await this.app.dump());
  assert.ok(tab?.profile, 'a named tab is selected');
  await this.app.do({ cmd: 'type', text: sites().home, here: true });
  await this.app.do({ cmd: 'return' });
  await this.until('the selected named tab displays the fixture site', d => {
    const loaded = selectedTab(d);
    return loaded?.id === tab.id && loaded.profile === tab.profile &&
      loaded.title === 'Panel home' && loaded.loading === false;
  }, 25_000);
});

Then('the remembered Browser tabs are unchanged', async function (this: ProfileWorld) {
  const now = browserTabs(await this.app.dump() as BrowserDump);
  for (const old of this.rememberedBrowserTabs ?? []) {
    const tab = now.find(candidate => candidate.id === old.id);
    assert.ok(tab, `Browser tab ${old.id} is still open`);
    assert.equal(tab.profile, old.profile, `Browser tab ${old.id} kept its context`);
  }
});

When('I open the conversation {string} in its Browser', async function (this: ProfileWorld, title: string) {
  await ensureBrowser(this, title);
});

async function waitForButton(world: ProfileWorld, title: string): Promise<void> {
  for (let tries = 0; tries < 60; tries += 1) {
    const labels = JSON.parse(okValue(await world.app.do({ cmd: 'labels' }))) as { label: string }[];
    if (labels.some(label => label.label === title)) return;
    await sleep(50);
  }
  assert.fail(`the ${title} button appeared`);
}

async function openManageProfiles(world: ProfileWorld): Promise<void> {
  await openProfileMenu(world);
  await world.app.do({ cmd: 'click', title: 'Manage named profiles' });
  for (let tries = 0; tries < 60; tries += 1) {
    const lines = await profileMenuLines(world);
    if (lines.some(line => line.startsWith('Rename "'))) return;
    await sleep(50);
  }
  assert.fail('the manage named profiles menu opened');
}

async function closeProfileDialog(world: ProfileWorld, action: 'Cancel' | 'Remove' | 'Rename'): Promise<void> {
  await waitForButton(world, action);
  await world.app.do({ cmd: 'click', title: action });
}

When('I close every Browser tab in this thread', async function (this: ProfileWorld) {
  for (let tries = 0; tries < 40; tries += 1) {
    if (browserTabs(await this.app.dump() as BrowserDump).length === 0) return;
    await this.app.do({ cmd: 'click', tipPrefix: 'Close Browser tab' });
  }
  assert.fail('every Browser tab closed');
});

When('I rename the named Browser profile {string} to {string}', async function (this: ProfileWorld, oldName: string, newName: string) {
  await openManageProfiles(this);
  await this.app.do({ cmd: 'click', title: `Rename "${oldName}"…` });
  await waitForButton(this, 'Rename');
  await this.app.do({ cmd: 'type', text: newName, here: true });
  await closeProfileDialog(this, 'Rename');
});

When('I use the named Browser profile {string} for new tabs', async function (this: ProfileWorld, name: string) {
  await openManageProfiles(this);
  await this.app.do({ cmd: 'click', title: `Use "${name}" for new tabs` });
});

When('I stop using the named Browser profile {string} for new tabs', async function (this: ProfileWorld, name: string) {
  await openManageProfiles(this);
  await this.app.do({ cmd: 'click', title: `Stop using "${name}" for new tabs` });
});

When('I open a new Browser tab with the plus button', async function (this: ProfileWorld) {
  await this.app.do({ cmd: 'escape' });
  const before = browserTabs(await this.app.dump() as BrowserDump).length;
  await this.app.do({ cmd: 'click', tip: 'New Browser tab' });
  await this.until('a new Browser tab', d => browserTabs(d).length > before ? d : undefined);
});

Then('the selected Browser tab is bound to a named profile', async function (this: ProfileWorld) {
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab, 'a Browser tab is selected');
  assert.ok(tab.profile, 'the selected tab has a named profile');
});

Then('the selected Browser tab is not bound to a named profile', async function (this: ProfileWorld) {
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab, 'a Browser tab is selected');
  assert.equal(tab.profile ?? null, null, 'the selected tab has no named profile');
});

When('I choose to remove the named Browser profile {string}', async function (this: ProfileWorld, name: string) {
  await openManageProfiles(this);
  await this.app.do({ cmd: 'click', title: `Remove "${name}"…` });
  await waitForButton(this, 'Remove');
});

When('I cancel removing the Browser profile', async function (this: ProfileWorld) {
  await closeProfileDialog(this, 'Cancel');
});

When('I confirm removing the Browser profile', async function (this: ProfileWorld) {
  await closeProfileDialog(this, 'Remove');
  for (let tries = 0; tries < 60; tries += 1) {
    const labels = JSON.parse(okValue(await this.app.do({ cmd: 'labels' }))) as { label: string }[];
    if (!labels.some(label => label.label === 'Remove')) return;
    await sleep(50);
  }
  const notice = (await this.app.dump() as BrowserDump).panels?.browser?.notice;
  assert.fail(`the remove dialog closed; Browser notice: ${notice ?? 'none'}`);
});

function sameUrl(one?: string, other?: string): boolean {
  if (!one || !other) return false;
  try {
    return new URL(one).href === new URL(other).href;
  } catch {
    return one === other;
  }
}

When('I remember the Browser thread draft', async function (this: ProfileWorld) {
  this.cloneDraft = (await this.app.dump() as BrowserDump).composer?.text ?? '';
  assert.ok(this.cloneDraft.length > 0, 'the Browser thread has a draft');
});

When('the visible Browser page has synthetic site data', async function (this: ProfileWorld) {
  await evalSelected(this, `
    localStorage.setItem('tb-clone-fixture', 'source');
    document.cookie = 'tb-clone-fixture=source; Path=/';
    true
  `);
});

When('I clone this tab into {string}', async function (this: ProfileWorld, name: string) {
  await openProfileMenu(this);
  const source = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(source?.url, 'the source Browser tab has an address');
  this.cloneSourceId = source.id;
  this.cloneSourceUrl = source.url;

  await this.app.do({ cmd: 'click', title: 'Clone this tab to…' });
  let lines: string[] = [];
  for (let tries = 0; tries < 60; tries += 1) {
    lines = await profileMenuLines(this);
    if (lines.includes(`Clone to "${name}"`)) break;
    await sleep(50);
  }
  assert.ok(lines.includes(`Clone to "${name}"`), `the clone submenu did not open: ${JSON.stringify(lines)}`);
  await this.app.do({ cmd: 'click', title: `Clone to "${name}"` });

  await this.until(`a clone of the Browser tab in ${name}`, d => {
    const tab = selectedTab(d);
    return tab &&
      tab.id !== this.cloneSourceId &&
      Boolean(tab.profile) &&
      sameUrl(tab.url, this.cloneSourceUrl) &&
      tab.loading === false
      ? d
      : undefined;
  }, 25_000);
});

Then('a clone of {string} is selected in a different profile', async function (this: ProfileWorld, title: string) {
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab, 'the cloned Browser tab is selected');
  assert.equal(tab.title, title);
  assert.ok(tab.profile, 'the cloned Browser tab has a named profile');
  assert.notEqual(tab.id, this.cloneSourceId);
});

Then('the clone shows the same page address as {string}', async function (this: ProfileWorld, title: string) {
  const tabs = browserTabs(await this.app.dump() as BrowserDump);
  const clone = selectedTab(await this.app.dump() as BrowserDump);
  const source = tabs.find(tab => tab.id === this.cloneSourceId) ??
    tabs.find(tab => tab.title === title && !tab.profile);
  assert.ok(source, `the original ${title} tab is still open`);
  assert.ok(clone, 'the cloned Browser tab is selected');
  assert.ok(sameUrl(clone.url, source.url), `clone ${clone.url} vs source ${source.url}`);
});

Then('the original {string} tab is still open', async function (this: ProfileWorld, title: string) {
  const tabs = browserTabs(await this.app.dump() as BrowserDump);
  const source = tabs.find(tab => tab.id === this.cloneSourceId);
  assert.ok(source, `the original ${title} tab is still open`);
  assert.equal(source.title, title);
  assert.equal(source.profile ?? null, null, 'the original tab did not enter the clone profile');
  assert.ok(sameUrl(source.url, this.cloneSourceUrl), 'the original tab kept its address');
});

Then('the Browser thread draft is unchanged', async function (this: ProfileWorld) {
  assert.equal((await this.app.dump() as BrowserDump).composer?.text ?? '', this.cloneDraft);
});

Then('the cloned Browser tab has no source site data', async function (this: ProfileWorld) {
  const data = await evalSelected(this, `({
    local: localStorage.getItem('tb-clone-fixture'),
    cookie: document.cookie.split('; ').find(part => part.startsWith('tb-clone-fixture=')) ?? null
  })`);
  assert.deepEqual(data, { local: null, cookie: null });
});


type SiteDataRoute = {
  available?: boolean;
  busy?: boolean;
  reason?: string;
  origin?: string;
  profile?: string;
};
type SiteDataValues = {
  local: string | null;
  session: string | null;
  indexeddb: string | null;
  cache: string | null;
  cookie: string | null;
};
type WorkerView = { scope: string; scriptURL: string };

function rememberedTab(world: ProfileWorld, name: string): string {
  const id = world.siteTabs?.[name];
  assert.ok(id, `the ${name} Browser tab was remembered`);
  return id;
}

async function siteDataRoute(world: ProfileWorld, tabId: string): Promise<SiteDataRoute> {
  assert.ok(world.directThread, 'the Browser was opened for a thread');
  const raw = okValue(await world.app.do({
    cmd: 'webPanel',
    do: 'site-data-route',
    key: `browser:${world.directThread}:${tabId}`,
  }));
  return JSON.parse(raw) as SiteDataRoute;
}

async function siteDataValues(world: ProfileWorld): Promise<SiteDataValues> {
  return await evalSelected(world, `(async () => {
    const local = localStorage.getItem('tb-site-data-fixture');
    const session = sessionStorage.getItem('tb-site-data-fixture');
    const indexeddb = await new Promise((resolve, reject) => {
      const request = indexedDB.open('tb-site-data-fixture');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('kv')) { db.close(); resolve(null); return; }
        const get = db.transaction('kv', 'readonly').objectStore('kv').get('value');
        get.onsuccess = () => { db.close(); resolve(get.result ?? null); };
        get.onerror = () => reject(get.error);
      };
    });
    const cache = await caches.open('tb-site-data-fixture');
    const response = await cache.match('/fixture');
    const cached = response ? await response.text() : null;
    const cookie = document.cookie.split('; ').find(part => part.startsWith('tb-site-data-fixture='))?.split('=')[1] ?? null;
    return { local, session, indexeddb, cache: cached, cookie: cookie === null ? null : decodeURIComponent(cookie) };
  })()`) as SiteDataValues;
}

async function serviceWorkers(world: ProfileWorld): Promise<WorkerView[]> {
  return await evalSelected(world, `(async () => {
    if (!('serviceWorker' in navigator)) {
      throw new Error('service workers are unavailable in this Browser page');
    }
    const registrations = await navigator.serviceWorker.getRegistrations();
    return registrations.map(registration => ({
      scope: registration.scope,
      scriptURL: registration.active?.scriptURL ?? registration.installing?.scriptURL ?? registration.waiting?.scriptURL ?? '',
    }));
  })()`) as WorkerView[];
}

async function selectedSiteDataWorkers(world: ProfileWorld): Promise<WorkerView[]> {
  const tab = selectedTab(await world.app.dump() as BrowserDump);
  assert.ok(tab?.url, 'the selected Browser tab has an address');
  const origin = new URL(tab.url).origin;
  const workers = await serviceWorkers(world);
  return workers.filter(worker =>
    worker.scope === `${origin}${SITE_DATA_WORKER.scope}` &&
    worker.scriptURL === `${origin}${SITE_DATA_WORKER.path}`);
}

async function loadAddress(world: ProfileWorld, url: string, title: string): Promise<void> {
  await world.app.do({ cmd: 'click', tip: 'Enter a URL or search' });
  await world.app.do({ cmd: 'type', text: url, here: true });
  await world.app.do({ cmd: 'return' });
  await world.until(`the selected Browser tab at ${title}`, d => {
    const tab = selectedTab(d);
    return tab && sameUrl(tab.url, url) && tab.title === title && tab.loading === false ? d : undefined;
  }, 25_000);
}

async function waitForSiteDataNotice(world: ProfileWorld, text: string): Promise<string> {
  for (let tries = 0; tries < 80; tries += 1) {
    const notice = (await world.app.dump() as BrowserDump).panels?.browser?.notice ?? '';
    if (notice.includes(text)) return notice;
    await sleep(50);
  }
  const notice = (await world.app.dump() as BrowserDump).panels?.browser?.notice ?? 'none';
  assert.fail(`the Browser site-data notice contained ${JSON.stringify(text)}; notice: ${notice}`);
}

async function waitForDialogGone(world: ProfileWorld): Promise<void> {
  for (let tries = 0; tries < 60; tries += 1) {
    const labels = JSON.parse(okValue(await world.app.do({ cmd: 'labels' }))) as { label: string }[];
    if (!labels.some(label => label.label === 'Reset site data')) return;
    await sleep(50);
  }
  assert.fail('the site-data confirmation closed');
}

When('I load the second page of the home fixture in the selected Browser tab', async function (this: ProfileWorld) {
  await loadAddress(this, `${sites().home}second`, 'Second page');
});

When('I load the docs page of the other fixture in the selected Browser tab', async function (this: ProfileWorld) {
  await loadAddress(this, `${sites().other}/docs`, 'Docs');
});

When('I load the video page of the other fixture in the selected Browser tab', async function (this: ProfileWorld) {
  await loadAddress(this, `${sites().other}/video`, 'Video');
});

When('I remember the selected Browser tab as {string}', async function (this: ProfileWorld, name: string) {
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab, 'the Browser has a selected tab');
  this.siteTabs ??= {};
  this.siteTabs[name] = tab.id;
});

When('I choose the remembered profile tab {string}', async function (this: ProfileWorld, name: string) {
  await selectProfileTab(this, rememberedTab(this, name));
});

When('I seed synthetic site data in the selected Browser tab as {string}', async function (this: ProfileWorld, value: string) {
  await evalSelected(this, `(async () => {
    const value = ${JSON.stringify(value)};
    localStorage.setItem('tb-site-data-fixture', value);
    sessionStorage.setItem('tb-site-data-fixture', value);
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('tb-site-data-fixture', 1);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('kv', 'readwrite');
        tx.objectStore('kv').put(value, 'value');
        tx.oncomplete = () => { db.close(); resolve(true); };
        tx.onerror = () => reject(tx.error);
      };
    });
    const cache = await caches.open('tb-site-data-fixture');
    await cache.put('/fixture', new Response(value));
    document.cookie = 'tb-site-data-fixture=' + encodeURIComponent(value) + '; Path=/';
    if (!('serviceWorker' in navigator)) {
      throw new Error('service workers are unavailable in this Browser page');
    }
    const registration = await navigator.serviceWorker.register(${JSON.stringify(SITE_DATA_WORKER.path)}, {
      scope: ${JSON.stringify(SITE_DATA_WORKER.scope)},
    });
    // The test page is outside the narrow worker scope, so it never becomes
    // controlled by this registration. Wait for that registration itself.
    const deadline = Date.now() + 5000;
    while (registration.active?.state !== 'activated' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    if (registration.active?.state !== 'activated') {
      throw new Error('the inert site-data service worker did not activate');
    }
    return true;
  })()`);
});

Then('the selected Browser tab has synthetic site data {string}', async function (this: ProfileWorld, value: string) {
  assert.deepEqual(await siteDataValues(this), {
    local: value,
    session: value,
    indexeddb: value,
    cache: value,
    cookie: value,
  });
});

Then('the selected Browser tab has an inert service worker registration', async function (this: ProfileWorld) {
  const workers = await selectedSiteDataWorkers(this);
  assert.equal(workers.length, 1, `the selected origin has exactly the inert ${SITE_DATA_WORKER.scope} worker`);
});

Then('the selected Browser tab has no service worker registration', async function (this: ProfileWorld) {
  let workers = await selectedSiteDataWorkers(this);
  for (let tries = 0; tries < 100; tries += 1) {
    if (workers.length === 0) return;
    await sleep(50);
    workers = await selectedSiteDataWorkers(this);
  }
  assert.fail(`the selected origin still has ${workers.length} service worker registration(s): ${workers.map(worker => worker.scope).join(', ')}`);
});

Then('the selected Browser tab cleared synthetic site data {string} but keeps its cookie', async function (this: ProfileWorld, value: string) {
  let values = await siteDataValues(this);
  for (let tries = 0; tries < 40; tries += 1) {
    if (values.local === null && values.session === null && values.indexeddb === null && values.cache === null) break;
    await sleep(50);
    values = await siteDataValues(this);
  }
  assert.deepEqual(values, {
    local: null,
    session: null,
    indexeddb: null,
    cache: null,
    cookie: value,
  });
});

Then('the site-data route for the remembered {string} tab is unavailable as {string}', async function (this: ProfileWorld, name: string, reason: string) {
  const route = await siteDataRoute(this, rememberedTab(this, name));
  assert.equal(route.available, false, `the ${name} route is unavailable`);
  assert.equal(route.reason, reason);
});

Then('the site-data route for the selected Browser tab is busy', async function (this: ProfileWorld) {
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab, 'the Browser has a selected tab');
  const route = await siteDataRoute(this, tab.id);
  assert.equal(route.available, true);
  assert.equal(route.busy, true);
});

Then('the site-data route for the selected Browser tab is not busy', async function (this: ProfileWorld) {
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab, 'the Browser has a selected tab');
  const route = await siteDataRoute(this, tab.id);
  assert.equal(route.available, true);
  assert.equal(route.busy, false);
});

When('I open the Browser site-data confirmation', async function (this: ProfileWorld) {
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab, 'the Browser has a selected tab');
  const route = await siteDataRoute(this, tab.id);
  assert.equal(route.available, true, `site-data route refused: ${route.reason ?? 'unknown'}`);
  await this.app.do({ cmd: 'click', tip: 'More Browser actions' });
  await this.app.do({ cmd: 'click', title: 'Reset site data for this page' });
  await waitForButton(this, 'Reset site data');
});

When('I cancel the Browser site-data confirmation', async function (this: ProfileWorld) {
  await this.app.do({ cmd: 'click', title: 'Cancel' });
  await waitForDialogGone(this);
});

When('I confirm the Browser site-data reset', async function (this: ProfileWorld) {
  await this.app.do({ cmd: 'click', title: 'Reset site data' });
  await waitForDialogGone(this);
});

When('the selected Browser page navigates behind the confirmation to the other fixture site', async function (this: ProfileWorld) {
  await evalSelected(this, `location.href = ${JSON.stringify(`${sites().other}/video`)}; true`);
  await this.until('the selected Browser page reached the other fixture site', d => {
    const tab = selectedTab(d);
    return tab && sameUrl(tab.url, `${sites().other}/video`) && tab.loading === false ? d : undefined;
  }, 25_000);
});

When('I load the home fixture site in the selected Browser tab', async function (this: ProfileWorld) {
  await loadAddress(this, sites().home, 'Panel home');
});

Then('the Browser says the page or profile changed', async function (this: ProfileWorld) {
  await waitForSiteDataNotice(this, 'The Browser page or profile changed');
});

Then('the Browser reset notice names the selected origin', async function (this: ProfileWorld) {
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab?.url, 'the selected Browser tab has an origin');
  const origin = new URL(tab.url).origin;
  await waitForSiteDataNotice(this, `Reset site data for ${origin}`);
});


When('I open a fresh normal Browser tab at the home fixture', async function (this: ProfileWorld) {
  await openProfileMenu(this);
  const before = browserTabs(await this.app.dump() as BrowserDump).length;
  await this.app.do({ cmd: 'click', title: 'Normal tab' });
  await this.until('a fresh normal Browser tab', d => {
    const tab = selectedTab(d);
    return tab && browserTabs(d).length > before && !tab.profile ? d : undefined;
  });
  const url = new URL(sites().home).href;
  await this.app.do({ cmd: 'type', text: url, here: true });
  await this.app.do({ cmd: 'return' });
  await this.until('the normal Browser tab at the home fixture', d => {
    const tab = selectedTab(d);
    return tab?.url === url && tab.title === 'Panel home' && tab.loading === false ? d : undefined;
  }, 25_000);
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab, 'the fresh normal Browser tab is selected');
  this.humanDefaultTab = tab.id;
  this.humanDefaultUrl = url;
});

When('I seed human default sign-in data as {string}', async function (this: ProfileWorld, value: string) {
  await evalSelected(this, `(() => {
    const value = ${JSON.stringify(value)};
    localStorage.setItem('tb-human-login', value);
    document.cookie = 'tb-human-persistent=' + encodeURIComponent(value) + '; Path=/; Max-Age=3600';
    document.cookie = 'tb-human-session=' + encodeURIComponent(value) + '; Path=/';
    return true;
  })()`);
});

Then('the selected Browser tab has human default sign-in data {string}', async function (this: ProfileWorld, value: string) {
  assert.deepEqual(await evalSelected(this, humanDataScript), {
    local: value,
    persistentCookie: `tb-human-persistent=${encodeURIComponent(value)}`,
    sessionCookie: `tb-human-session=${encodeURIComponent(value)}`,
  });
});

Then('the agent cannot list or read the remembered human default tab', async function (this: ProfileWorld) {
  const id = this.humanDefaultTab;
  assert.ok(id, 'the human default tab was not remembered');
  const listed = await agentDirect(this, { action: 'list' });
  assert.equal(listed.status, 'done');
  assert.ok(!((listed.tabs as { id: string }[] | undefined) ?? []).some(tab => tab.id === id),
    'the private human tab appeared in the agent list');
  for (const action of ['snapshot', 'screenshot', 'diagnostics']) {
    const result = await agentDirect(this, { action, tab: id });
    assert.notEqual(result.status, 'done', `${action} read the private human tab: ${JSON.stringify(result)}`);
  }
});

When('the agent opens an ordinary Browser tab at the home fixture', async function (this: ProfileWorld) {
  const base = this.humanDefaultUrl ?? new URL(sites().home).href;
  const url = new URL('/second', base).href;
  const opened = await agentDirect(this, { action: 'open', url });
  assert.equal(opened.status, 'done', JSON.stringify(opened));
  this.agentOrdinaryTab = String(opened.tab);
  this.agentOrdinaryUrl = url;
  await this.until('the agent ordinary Browser tab loaded', d => {
    const tabs = browserTabs(d);
    return tabs.some(tab => tab.id === this.agentOrdinaryTab && tab.loading === false) ? d : undefined;
  }, 25_000);
  await this.app.do({ cmd: 'click', tipPrefix: 'Show Browser tab Second page' });
  await this.until('the agent ordinary Browser tab selected', d => {
    const tab = browserTabs(d).find(candidate => candidate.id === this.agentOrdinaryTab);
    return tab?.selected && tab.loading === false ? d : undefined;
  }, 25_000);
});

Then('the agent ordinary Browser tab cannot read human default sign-in data', async function (this: ProfileWorld) {
  const id = this.agentOrdinaryTab;
  assert.ok(id, 'the agent ordinary tab was not opened');
  assert.deepEqual(await evalTab(this, id, humanDataScript), {
    local: null,
    persistentCookie: null,
    sessionCookie: null,
  });
});

Then('the restored human default tab has sign-in data {string}', async function (this: ProfileWorld, value: string) {
  const old = this.humanDefaultTab;
  const url = this.humanDefaultUrl;
  assert.ok(old && url, 'the human default tab was not remembered');
  const before = await this.until('the restored human default tab entry', d => {
    const tab = browserTabs(d).find(candidate =>
      candidate.id !== old && !candidate.profile && candidate.url === url);
    return tab ? d : undefined;
  }, 25_000);
  const restored = browserTabs(before).find(candidate =>
    candidate.id !== old && !candidate.profile && candidate.url === url);
  assert.ok(restored, 'the restored human default tab is present');
  await selectProfileTab(this, restored.id);
  this.humanDefaultTab = restored.id;
  assert.deepEqual(await evalTab(this, restored.id, humanDataScript), {
    local: value,
    persistentCookie: `tb-human-persistent=${encodeURIComponent(value)}`,
    sessionCookie: `tb-human-session=${encodeURIComponent(value)}`,
  });
});


Then('the restored agent ordinary tab cannot read human default sign-in data', async function (this: ProfileWorld) {
  const oldAgent = this.agentOrdinaryTab;
  const human = this.humanDefaultTab;
  const url = this.humanDefaultUrl;
  const agentUrl = this.agentOrdinaryUrl;
  assert.ok(oldAgent && human && url && agentUrl, 'the ordinary tabs were not remembered');
  const tab = browserTabs(await this.app.dump() as BrowserDump).find(candidate =>
    candidate.id !== oldAgent && candidate.id !== human && !candidate.profile && candidate.url === agentUrl);
  assert.ok(tab, 'the restored agent ordinary tab is present');
  this.agentOrdinaryTab = tab.id;
  await selectProfileTab(this, tab.id);
  assert.deepEqual(await evalTab(this, tab.id, humanDataScript), {
    local: null,
    persistentCookie: null,
    sessionCookie: null,
  });
  const listed = await agentDirect(this, { action: 'list' });
  assert.ok(((listed.tabs as { id: string }[] | undefined) ?? []).some(entry => entry.id === tab.id),
    'the restored agent ordinary tab is absent from the agent list');
});


type PopupCounts = Required<Pick<PopupDump, 'pending' | 'active' | 'created' | 'native'>> & Pick<PopupDump, 'popup' | 'windowed'>;

function popupCounts(state?: PopupDump): PopupCounts {
  return {
    pending: state?.pending ?? 0,
    active: state?.active ?? 0,
    created: state?.created ?? 0,
    native: state?.native ?? 0,
    popup: state?.popup,
    windowed: state?.windowed,
  };
}

async function popupStateFor(world: ProfileWorld, tabId: string): Promise<PopupCounts> {
  assert.ok(world.directThread, 'the Browser was opened for a thread');
  const dump = await world.app.dump() as BrowserDump;
  const key = `browser:${world.directThread}:${tabId}`;
  const page = dump.webPanels?.pages?.find(candidate => candidate.key === key);
  return popupCounts(page?.popups);
}

async function selectedPopupState(world: ProfileWorld): Promise<{ id: string; state: PopupCounts }> {
  const tab = selectedTab(await world.app.dump() as BrowserDump);
  assert.ok(tab, 'the Browser has no selected tab');
  return { id: tab.id, state: await popupStateFor(world, tab.id) };
}

async function globalPopupState(world: ProfileWorld): Promise<{ active: number; created: number }> {
  const state = (await world.app.dump() as BrowserDump).webPanels?.browserPopups;
  return { active: state?.active ?? 0, created: state?.created ?? 0 };
}

async function openFreshTabAt(world: ProfileWorld, menuTitle: 'Normal tab' | 'Temporary tab', url: string, title: string): Promise<void> {
  await openProfileMenu(world);
  const before = browserTabs(await world.app.dump() as BrowserDump).length;
  await world.app.do({ cmd: 'click', title: menuTitle });
  await world.until(`a fresh ${menuTitle}`, d => {
    const tab = selectedTab(d);
    return tab && browserTabs(d).length > before ? d : undefined;
  });
  await world.app.do({ cmd: 'type', text: url, here: true });
  await world.app.do({ cmd: 'return' });
  await world.until(`the fresh Browser tab at ${title}`, d => {
    const tab = selectedTab(d);
    return tab?.url === url && tab.title === title && tab.loading === false ? d : undefined;
  }, 25_000);
}

When('I open a fresh normal Browser tab at the popup opener fixture', async function (this: ProfileWorld) {
  const url = new URL('/popup', sites().home).href;
  await openFreshTabAt(this, 'Normal tab', url, 'Popup opener');
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab, 'the popup opener tab is selected');
  this.humanDefaultTab = tab.id;
  this.humanDefaultUrl = url;
});

When('I load the popup opener fixture in the selected Browser tab', async function (this: ProfileWorld) {
  await loadAddress(this, new URL('/popup', sites().home).href, 'Popup opener');
});

When('I open a temporary Browser tab at the popup opener fixture', async function (this: ProfileWorld) {
  await openFreshTabAt(this, 'Temporary tab', new URL('/popup', sites().home).href, 'Popup opener');
});

When('I mark the popup opener as {string}', async function (this: ProfileWorld, mark: string) {
  await evalSelected(this, `window.popupMark = ${JSON.stringify(mark)}; true`);
});

When('I click {string} in the selected Browser page as a person', async function (this: ProfileWorld, selector: string) {
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab, 'the Browser has no selected tab');
  assert.ok(this.directThread, 'the Browser was opened for a thread');
  okValue(await this.app.do({
    cmd: 'webPanel',
    do: 'click',
    key: `browser:${this.directThread}:${tab.id}`,
    selector,
  }));
});

When('a direct script asks for a login popup', async function (this: ProfileWorld) {
  await evalSelected(this, `window.open(${JSON.stringify(`${sites().other}/popup-login/start`)}, 'tb-scripted', 'width=500,height=640'); true`);
  await sleep(500);
});

When('the agent opens an ordinary Browser tab at the popup opener fixture', async function (this: ProfileWorld) {
  const url = new URL('/popup', sites().home).href;
  const opened = await agentDirect(this, { action: 'open', url });
  assert.equal(opened.status, 'done', JSON.stringify(opened));
  this.agentOrdinaryTab = String(opened.tab);
  this.agentOrdinaryUrl = url;
  await this.until('the agent popup opener tab loaded', d =>
    browserTabs(d).some(tab => tab.id === this.agentOrdinaryTab && tab.loading === false) ? d : undefined,
  25_000);
});

When('the agent clicks the popup login button', async function (this: ProfileWorld) {
  const tab = this.agentOrdinaryTab;
  assert.ok(tab, 'the agent popup opener tab was not opened');
  const snapshot = await agentDirect(this, { action: 'snapshot', tab });
  assert.equal(snapshot.status, 'done', JSON.stringify(snapshot));
  const elements = (snapshot.elements as { ref: string; label?: string }[] | undefined) ?? [];
  const target = elements.find(element => element.label === 'Start popup login');
  assert.ok(target, `the popup login button is not in the agent snapshot: ${JSON.stringify(elements).slice(0, 400)}`);
  const clicked = await agentDirect(this, { action: 'click', tab, ref: target.ref });
  assert.equal(clicked.status, 'done', JSON.stringify(clicked));
  await sleep(700);
});

Then('the selected Browser tab created one native popup', async function (this: ProfileWorld) {
  const { id } = await selectedPopupState(this);
  let state = await popupStateFor(this, id);
  for (let tries = 0; tries < 100 && state.created !== 1; tries += 1) {
    await sleep(50);
    state = await popupStateFor(this, id);
  }
  assert.equal(state.created, 1, `selected tab popup state: ${JSON.stringify(state)}`);
  assert.equal(state.native, 1, `the created browser was not native: ${JSON.stringify(state)}`);
  assert.equal(state.popup, true, `the created browser was not a CEF popup: ${JSON.stringify(state)}`);
  assert.equal(state.windowed, true, `the created browser had no native window handle: ${JSON.stringify(state)}`);
});

Then('the selected Browser tab created no native popups', async function (this: ProfileWorld) {
  const { state } = await selectedPopupState(this);
  assert.equal(state.created, 0, `selected tab popup state: ${JSON.stringify(state)}`);
  assert.equal(state.native, 0, `selected tab popup state: ${JSON.stringify(state)}`);
});

Then('the selected Browser tab created two native popups', async function (this: ProfileWorld) {
  const { id } = await selectedPopupState(this);
  let state = await popupStateFor(this, id);
  for (let tries = 0; tries < 100 && state.created !== 2; tries += 1) {
    await sleep(50);
    state = await popupStateFor(this, id);
  }
  assert.equal(state.created, 2, `selected tab popup state: ${JSON.stringify(state)}`);
  assert.equal(state.native, 2, `selected tab popup state: ${JSON.stringify(state)}`);
});

Then('no Browser popups were created', async function (this: ProfileWorld) {
  assert.deepEqual(await globalPopupState(this), { active: 0, created: 0 });
});

Then('no Browser popups remain active', async function (this: ProfileWorld) {
  let state = await globalPopupState(this);
  for (let tries = 0; tries < 100 && state.active !== 0; tries += 1) {
    await sleep(50);
    state = await globalPopupState(this);
  }
  assert.equal(state.active, 0, `global popup state: ${JSON.stringify(state)}`);
});

Then('one Browser popup remains active', async function (this: ProfileWorld) {
  let state = await globalPopupState(this);
  for (let tries = 0; tries < 100 && state.active !== 1; tries += 1) {
    await sleep(50);
    state = await globalPopupState(this);
  }
  assert.equal(state.active, 1, `global popup state: ${JSON.stringify(state)}`);
});

Then('the nested popup created no child', async function (this: ProfileWorld) {
  const before = await selectedPopupState(this);
  const globalBefore = await globalPopupState(this);
  await sleep(700);
  const after = await selectedPopupState(this);
  const globalAfter = await globalPopupState(this);
  assert.equal(after.state.created, before.state.created, 'the nested popup created another browser');
  assert.equal(globalAfter.created, globalBefore.created, 'the nested popup changed the global created count');
  assert.equal(globalAfter.active, 1, `the parent popup did not remain active: ${JSON.stringify(globalAfter)}`);
});

Then('the selected Browser tab is still its original popup opener document', async function (this: ProfileWorld) {
  const tab = selectedTab(await this.app.dump() as BrowserDump);
  assert.ok(tab?.url, 'the selected Browser tab has an address');
  assert.equal(new URL(tab.url).pathname, '/popup');
  assert.equal(await evalSelected(this, `window.openerMarker ?? null`), 'original-document');
});

Then('the selected Browser tab reports popup result {string}', async function (this: ProfileWorld, result: string) {
  let value: unknown;
  for (let tries = 0; tries < 100; tries += 1) {
    value = await evalSelected(this, `document.getElementById('result')?.textContent ?? null`);
    if (value === result) return;
    await sleep(50);
  }
  assert.equal(value, result);
});

Then('the selected Browser tab still reports popup result {string}', async function (this: ProfileWorld, result: string) {
  assert.equal(await evalSelected(this, `document.getElementById('result')?.textContent ?? null`), result);
});

Then('the selected Browser tab has popup profile data {string}', async function (this: ProfileWorld, mark: string) {
  assert.deepEqual(await evalSelected(this, `({
    local: localStorage.getItem('tb-popup-profile'),
    cookie: document.cookie.split('; ').find(part => part.startsWith('tb-popup-profile=')) ?? null,
  })`), {
    local: mark,
    cookie: `tb-popup-profile=${encodeURIComponent(mark)}`,
  });
});

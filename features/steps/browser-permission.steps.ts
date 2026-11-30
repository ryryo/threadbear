// The signed, isolated Browser permission callback fixture:
// features/browser-permission.feature. The ordinary CEF callback is triggered
// by the page itself; only the known OS decision is injected, at the same last
// answer seam the GPUI bar uses. These steps never use a real pointer, key,
// camera, microphone or macOS prompt.
import { Given, Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import { okValue, sleep, type Dump } from '../support/driver.ts';
import { pane } from '../support/pane.ts';
import { sites } from '../support/web-runtime.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Tab = {
  id: string;
  title: string;
  url: string;
  selected: boolean;
  loading?: boolean;
};
type Permission = {
  id: number;
  origin: string;
  text: string;
  media?: number;
  prompt?: number;
};
type LastPermission = {
  id: number;
  page: number;
  document: number;
  origin: string;
  reason: string;
  granted: boolean;
};
type Page = {
  key: string;
  address?: string;
  title?: string;
  loading?: boolean;
  hidden?: boolean;
  permission?: Permission | null;
  permissionPromptSeen?: boolean;
  lastPermission?: LastPermission | null;
};
type Browser = { tabs?: Tab[] };

type PermissionWorld = ThreadbearWorld & {
  controlThread?: string;
  directThread?: string;
  permissionKey?: string;
  permissionId?: number;
};

const browser = (d: Dump): Browser | undefined =>
  (d as Dump & { panels?: { browser?: Browser } }).panels?.browser;
const tabs = (d: Dump): Tab[] => browser(d)?.tabs ?? [];
const selectedTab = (d: Dump): Tab | undefined => tabs(d).find((tab) => tab.selected);
const pages = (d: Dump): Page[] =>
  (d as Dump & { webPanels?: { pages?: Page[] } }).webPanels?.pages ?? [];
const page = (d: Dump, key: string): Page | undefined => pages(d).find((p) => p.key === key);

function sameUrl(one: string, other: string): boolean {
  try {
    return new URL(one).href === new URL(other).href;
  } catch {
    return one === other;
  }
}

function keyOf(world: PermissionWorld, tab: Tab): string {
  const thread = world.controlThread ?? world.directThread;
  assert.ok(thread, 'the Browser was not opened for a thread');
  return `browser:${thread}:${tab.id}`;
}

async function evalAt(world: PermissionWorld, key: string, js: string): Promise<unknown> {
  const out = okValue(await world.app.do({ cmd: 'webPanel', do: 'eval', key, js }));
  return (JSON.parse(out) as { value?: unknown }).value;
}

async function ensureBrowser(world: PermissionWorld): Promise<void> {
  const thread = await world.open('Morning brief');
  world.controlThread = thread.id;
  const existing = pane(await world.app.dump());
  if (existing?.section !== 'threadbear.browser') {
    await world.app.do({ cmd: 'click', tipPrefix: "This thread's browser" });
  }
  await world.until('the Browser pane and its strip', (d) => browser(d) !== undefined);
}

async function openProfileMenu(world: PermissionWorld): Promise<string[]> {
  await world.app.do({ cmd: 'escape' });
  await world.app.do({ cmd: 'click', title: 'Profiles' });
  for (let tries = 0; tries < 60; tries += 1) {
    const lines = (JSON.parse(okValue(await world.app.do({ cmd: 'context-menus' }))) as string[][]).flat();
    if (lines.includes('Temporary tab')) return lines;
    await sleep(50);
  }
  assert.fail('the Browser profile menu did not open');
}

Given('the Browser has an isolated temporary page open in this thread', async function (this: PermissionWorld) {
  await ensureBrowser(this);
  await openProfileMenu(this);
  await this.app.do({ cmd: 'click', title: 'Temporary tab' });
  await this.until('an empty temporary Browser tab selected', (d) => {
    const tab = selectedTab(d);
    return tab?.url === '' ? d : undefined;
  });
  await this.app.do({ cmd: 'type', text: sites().home, here: true });
  await this.app.do({ cmd: 'return' });
  await this.until('the temporary Browser page', (d) => {
    const tab = selectedTab(d);
    return tab && sameUrl(tab.url, sites().home) && tab.title === 'Panel home' && tab.loading === false
      ? d
      : undefined;
  }, 25_000);
});

async function currentPermission(world: PermissionWorld): Promise<Permission> {
  const key = world.permissionKey;
  assert.ok(key, 'no Browser permission request was started');
  const shown = page(await world.app.dump(), key);
  const permission = shown?.permission;
  assert.ok(permission, 'the Browser has no pending permission');
  return permission;
}

async function requestNotifications(world: PermissionWorld): Promise<{ key: string; before: unknown }> {
  const tab = selectedTab(await world.app.dump());
  assert.ok(tab, 'the Browser has no selected tab');
  const key = keyOf(world, tab);
  world.permissionKey = key;
  await world.until('the permission fixture page on show', (d) => page(d, key)?.hidden === false);
  const before = await evalAt(world, key, 'Notification.permission');
  // A synthetic button click gives Chromium the user activation a
  // Notification.requestPermission() prompt needs. It is DevTools' input,
  // not a real pointer or key.
  const point = await evalAt(
    world,
    key,
    `(() => {
       const button = document.createElement('button');
       button.id = 'tb-permission-request';
       button.textContent = 'Ask for notifications';
       button.onclick = (event) => {
         window.__tbPermissionGesture = { active: navigator.userActivation.isActive, trusted: event.isTrusted };
         window.__tbPermissionResult = 'pending';
         Notification.requestPermission().then((value) => { window.__tbPermissionResult = String(value); });
       };
       document.body.prepend(button);
       const bounds = button.getBoundingClientRect();
       return { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
     })()`,
  ) as { x: number; y: number };
  assert.ok(Number.isFinite(point.x) && Number.isFinite(point.y), 'the fixture button has a point');
  okValue(await world.app.do({
    cmd: 'webPanel',
    do: 'pointer',
    key,
    ...point,
  }));
  return { key, before };
}

When('the Browser page asks for notification permission', async function (this: PermissionWorld) {
  const { key, before } = await requestNotifications(this);
  try {
    await this.until('the Browser permission callback', (d) => {
      const permission = page(d, key)?.permission;
      return permission !== undefined && permission !== null ? d : undefined;
    });
  } catch (error) {
    const state = await evalAt(this, key, `({
      secure: window.isSecureContext,
      default: Notification.permission,
      gesture: window.__tbPermissionGesture,
      result: window.__tbPermissionResult
    })`).catch(() => null);
    const shown = page(await this.app.dump(), key);
    const diagnostic = {
      before, state, callbackSeen: shown?.permissionPromptSeen,
      lastDecision: shown?.lastPermission?.reason, loading: shown?.loading, hidden: shown?.hidden,
    };
    throw new Error(`The Browser did not expose the callback. Synthetic page state: ${JSON.stringify(diagnostic)}`, {
      cause: error,
    });
  }
  const pending = await currentPermission(this);
  this.permissionId = pending.id;
});

When('the temporary Browser page requests notification permission', async function (this: PermissionWorld) {
  await requestNotifications(this);
});

Then('Chromium denies the request without a Browser prompt', async function (this: PermissionWorld) {
  const key = this.permissionKey;
  assert.ok(key);
  for (let tries = 0; tries < 100; tries += 1) {
    if (await evalAt(this, key, 'window.__tbPermissionResult') === 'denied') {
      const shown = page(await this.app.dump(), key);
      assert.equal(shown?.permissionPromptSeen, false);
      assert.equal(shown?.permission ?? null, null);
      return;
    }
    await sleep(50);
  }
  assert.fail('Chromium did not deny notification permission for the temporary profile');
});

Then('the Browser permission bar asks to send notifications', async function (this: PermissionWorld) {
  const pending = await currentPermission(this);
  assert.ok(((pending.prompt ?? 0) & (1 << 15)) !== 0, 'the pending permission is notifications');
  assert.match(pending.origin, /^https?:\/\/127\.0\.0\.1(:\d+)?$/);
  assert.match(pending.text, /notification|通知/i);
});

When('I allow the Browser permission from its bar', async function (this: PermissionWorld) {
  await this.app.do({ cmd: 'click', tip: 'Remember permission for this site in this Browser profile' });
});

When('I block the Browser permission from its bar', async function (this: PermissionWorld) {
  await this.app.do({ cmd: 'click', tip: 'Remember to block this site in this Browser profile' });
});

Then("the selected Browser site's notification setting is {string}", async function (this: PermissionWorld, expected: string) {
  const tab = selectedTab(await this.app.dump());
  assert.ok(tab);
  const state = await evalAt(this, keyOf(this, tab), 'Notification.permission');
  assert.equal(state, expected);
});

Then('the Browser permission callback resolved {string}', async function (this: PermissionWorld, expected: string) {
  const key = this.permissionKey;
  assert.ok(key);
  for (let tries = 0; tries < 100; tries += 1) {
    const value = await evalAt(this, key, 'window.__tbPermissionResult');
    if (value === expected) return;
    await sleep(50);
  }
  assert.fail(`the Browser permission callback did not resolve ${expected}`);
});

When('I navigate the Browser page to the second page', async function (this: PermissionWorld) {
  const key = this.permissionKey;
  assert.ok(key);
  await evalAt(this, key, `location.href = '/second'; true`);
  await this.until('the Browser second page', (d) => {
    const shown = page(d, key);
    return shown !== undefined && shown.loading === false && shown.title === 'Second page'
      ? d
      : undefined;
  }, 25_000);
});

Then('the Browser permission decision reason is {string}', async function (this: PermissionWorld, reason: string) {
  const key = this.permissionKey;
  assert.ok(key);
  const shown = page(await this.app.dump(), key);
  assert.equal(shown?.lastPermission?.reason, reason);
});

Then('the Browser permission was denied by navigation or prompt dismissal', async function (this: PermissionWorld) {
  const key = this.permissionKey;
  assert.ok(key);
  const last = page(await this.app.dump(), key)?.lastPermission;
  assert.ok(last);
  assert.ok(
    last.reason === 'navigation' || last.reason === 'dismissed',
    `the native decision was ${last.reason}`,
  );
  assert.equal(last.granted, false);
});

Then('the Browser permission was denied', async function (this: PermissionWorld) {
  const key = this.permissionKey;
  assert.ok(key);
  const shown = page(await this.app.dump(), key);
  assert.equal(shown?.lastPermission?.granted, false);
});

When('I try to answer the stale Browser permission', async function (this: PermissionWorld) {
  const key = this.permissionKey;
  const id = this.permissionId;
  assert.ok(key);
  assert.ok(id);
  await assert.rejects(this.app.do({
    cmd: 'webPanel',
    do: 'permission-answer',
    key,
    id,
    choice: 'allow',
    os: { camera: 'not-required', microphone: 'not-required' },
  }), /permission-answer (has no pending request|is not the selected Browser tab)/);
});

Then('the Browser has no pending permission', async function (this: PermissionWorld) {
  const key = this.permissionKey;
  assert.ok(key);
  const shown = page(await this.app.dump(), key);
  assert.equal(shown?.permission ?? null, null);
});

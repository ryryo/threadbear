// The signed-CEF HTTP authentication fixture: features/browser-auth.feature.
// The loopback site asks with a real 401 Basic challenge; the ordinary Browser
// bar takes the one person's answer. Only the app's automation-only, token-
// gated, loopback-only seam is used to type the synthetic values; no real
// pointer, key, credential store, password manager or external site is used.
import { Then, When } from '@cucumber/cucumber';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { okValue, type Dump } from '../support/driver.ts';
import { sites } from '../support/web-runtime.ts';
import type { ThreadbearWorld } from '../support/world.ts';

type Tab = {
  id: string;
  title: string;
  url: string;
  selected: boolean;
  loading?: boolean;
};
type Auth = {
  id: number;
  profile: number;
  page: number;
  document: number;
  origin: string;
  scheme: string;
  text: string;
};
type LastAuth = {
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
  hasKeyboard?: boolean;
  focusEvents?: number;
  authentication?: Auth | null;
  lastAuthentication?: LastAuth | null;
};
type Browser = { tabs?: Tab[] };

type AuthWorld = ThreadbearWorld & {
  controlThread?: string;
  authKey?: string;
  authId?: number;
  authOrigin?: string;
  authFocusEvents?: number;
  lastAuthAnswer?: string;
};

const browser = (d: Dump): Browser | undefined =>
  (d as Dump & { panels?: { browser?: Browser } }).panels?.browser;
const tabs = (d: Dump): Tab[] => browser(d)?.tabs ?? [];
const selectedTab = (d: Dump): Tab | undefined => tabs(d).find((tab) => tab.selected);
const pages = (d: Dump): Page[] =>
  (d as Dump & { webPanels?: { pages?: Page[] } }).webPanels?.pages ?? [];
const page = (d: Dump, key: string): Page | undefined => pages(d).find((p) => p.key === key);

function keyOf(world: AuthWorld, tab: Tab): string {
  assert.ok(world.controlThread, 'the Browser was not opened for a thread');
  return `browser:${world.controlThread}:${tab.id}`;
}

async function evalAt(world: AuthWorld, key: string, js: string): Promise<unknown> {
  const out = okValue(await world.app.do({ cmd: 'webPanel', do: 'eval', key, js }));
  return (JSON.parse(out) as { value?: unknown }).value;
}

async function currentAuth(world: AuthWorld): Promise<Auth> {
  const key = world.authKey;
  assert.ok(key, 'no Browser auth request was started');
  const shown = page(await world.app.dump(), key);
  const auth = shown?.authentication;
  assert.ok(auth, 'the Browser has no pending authentication');
  return auth;
}

function localOrigin(url: string): string {
  const parsed = new URL(url);
  return parsed.origin;
}

When('the selected Browser page asks the synthetic auth fixture', async function (this: AuthWorld) {
  const tab = selectedTab(await this.app.dump());
  assert.ok(tab, 'the Browser has no selected tab');
  assert.ok(tab.url, 'the Browser tab has no committed page');
  assert.equal(tab.loading, false, 'the Browser page is not committed');
  assert.equal(localOrigin(tab.url), localOrigin(sites().home), 'the auth fixture is not same-origin');
  const key = keyOf(this, tab);
  this.authKey = key;
  this.authFocusEvents = page(await this.app.dump(), key)?.focusEvents;
  // The home page's own link is the ordinary app route into the same-origin
  // 401 page. DevTools' click gives it the page gesture a person's click does,
  // not a real pointer.
  okValue(await this.app.do({ cmd: 'webPanel', do: 'click', key, selector: '#auth' }));
  try {
    await this.until('the Browser auth callback', (d) => {
      const shown = page(d, key);
      return shown?.authentication ? d : undefined;
    }, 25_000);
  } catch (error) {
    throw new Error(`The Browser did not expose the callback. Synthetic HTTP counts: ${JSON.stringify(sites().authCounts())}`, {
      cause: error,
    });
  }
  const pending = await currentAuth(this);
  this.authId = pending.id;
  this.authOrigin = pending.origin;
});

Then('the Browser authentication bar asks for the loopback Basic credential', async function (this: AuthWorld) {
  const pending = await currentAuth(this);
  assert.match(pending.origin, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(pending.scheme, 'basic');
  assert.match(pending.text, /sign in|サインイン/i);
  assert.equal(pending.origin, this.authOrigin);
  const whole = await this.app.dump();
  const shown = page(whole, this.authKey ?? '');
  assert.equal(shown?.focusEvents, this.authFocusEvents, 'the challenge moved Browser focus');
  const dump = JSON.stringify(whole);
  assert.ok(!dump.includes(sites().authUser), 'the dump exposed the synthetic username');
  assert.ok(!dump.includes(sites().authPassword), 'the dump exposed the synthetic password');
});

When('I give the synthetic fixture credentials from the auth bar', async function (this: AuthWorld) {
  await this.app.do({ cmd: 'click', tip: 'Username' });
  await this.app.do({ cmd: 'type', text: sites().authUser, here: true });
  await this.app.do({ cmd: 'click', tip: 'Password' });
  await this.app.do({ cmd: 'type', text: sites().authPassword, here: true });
  await this.app.do({ cmd: 'click', tip: 'Sign in to this page' });
});

Then('the Browser authentication callback resolved {string}', async function (this: AuthWorld, expected: string) {
  const key = this.authKey;
  assert.ok(key);
  await this.until('the signed-in fixture page', (d) => {
    const shown = page(d, key);
    return shown?.title === 'Signed in' && shown.loading === false ? d : undefined;
  }, 25_000);
  const shown = page(await this.app.dump(), key);
  assert.equal(shown?.lastAuthentication?.reason, 'accepted');
  assert.equal(shown?.lastAuthentication?.granted, true);
  assert.equal(await evalAt(this, key, `document.querySelector('#result')?.textContent`), expected);
});

Then('the synthetic HTTP fixture saw one challenge and one authorization', async function () {
  const counts = sites().authCounts();
  assert.equal(counts.challenges, 1, 'the fixture served more than one Basic challenge');
  assert.equal(counts.accepted, 1, 'the fixture did not accept exactly one authorization');
  assert.equal(counts.rejected, 0, 'the fixture rejected an authorization');
});

Then('the synthetic HTTP fixture saw one challenge and no authorization', async function () {
  const counts = sites().authCounts();
  assert.equal(counts.challenges, 1, 'the fixture served more than one Basic challenge');
  assert.equal(counts.accepted, 0, 'the fixture accepted an authorization');
});

function filesContaining(root: string | undefined, needles: string[]): string[] {
  if (!root || !fs.existsSync(root)) return [];
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const at = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(at);
        continue;
      }
      let stat: fs.Stats;
      try {
        stat = fs.statSync(at);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) continue;
      let bytes: Buffer;
      try {
        bytes = fs.readFileSync(at);
      } catch {
        continue;
      }
      if (needles.some((needle) => bytes.includes(Buffer.from(needle)))) found.push(at);
    }
  };
  walk(root);
  return found;
}

Then('the synthetic credentials are absent from every exposed place', async function (this: AuthWorld) {
  const key = this.authKey;
  assert.ok(key);
  const needles = [sites().authUser, sites().authPassword];

  const dump = JSON.stringify(await this.app.dump());
  for (const needle of needles) assert.ok(!dump.includes(needle), 'the dump exposed a synthetic value');

  const html = String(await evalAt(this, key, 'document.documentElement.outerHTML'));
  for (const needle of needles) assert.ok(!html.includes(needle), 'the page exposed a synthetic value');

  const response = await fetch(sites().auth);
  const body = await response.text();
  for (const needle of needles) assert.ok(!body.includes(needle), 'the HTTP response exposed a synthetic value');
  for (const needle of needles) assert.ok(!JSON.stringify([...response.headers]).includes(needle), 'a response header exposed a synthetic value');

  const log = await this.app.appLog();
  for (const needle of needles) assert.ok(!log.includes(needle), 'the app log exposed a synthetic value');

  const roots = [this.app.dataFolder?.(), process.env.THREADBEAR_WEB_RUNTIME_DIR].filter((root): root is string => !!root);
  for (const root of roots) {
    const found = filesContaining(root, needles);
    assert.deepEqual(found, [], `a file exposed a synthetic value: ${found.join(', ')}`);
  }
});

async function authAnswer(world: AuthWorld, extra: Record<string, unknown> = {}): Promise<string> {
  const key = world.authKey;
  const id = world.authId;
  assert.ok(key, 'no Browser auth page');
  assert.ok(id, 'no Browser auth request');
  try {
    return await world.app.do({
      cmd: 'webPanel',
      do: 'auth-answer',
      key,
      id,
      choice: 'accept',
      fixtureToken: sites().authToken,
      username: sites().authUser,
      password: sites().authPassword,
      ...extra,
    });
  } catch (error) {
    return String((error as Error).message);
  }
}

When('I try to answer the completed auth request again', async function (this: AuthWorld) {
  this.lastAuthAnswer = await authAnswer(this);
});

When('I try to answer the stale auth request', async function (this: AuthWorld) {
  this.lastAuthAnswer = await authAnswer(this);
});

Then('the auth automation answer is refused', async function (this: AuthWorld) {
  assert.ok(this.lastAuthAnswer !== undefined);
  assert.doesNotMatch(this.lastAuthAnswer, /"answered":true/);
});

Then('the auth automation seam refuses a foreign token', async function (this: AuthWorld) {
  const answer = await authAnswer(this, { fixtureToken: 'not-this-launcher' });
  assert.doesNotMatch(answer, /"answered":true/);
});

Then('the auth automation seam refuses non-fixture credentials', async function (this: AuthWorld) {
  const answer = await authAnswer(this, { password: 'not-the-fixture-password' });
  assert.doesNotMatch(answer, /"answered":true/);
});

Then('the Browser authentication decision reason is {string}', async function (this: AuthWorld, reason: string) {
  const key = this.authKey;
  assert.ok(key);
  await this.until(`the Browser authentication decision ${reason}`, (d) =>
    page(d, key)?.lastAuthentication?.reason === reason);
});

Then('the Browser has no pending authentication', async function (this: AuthWorld) {
  const key = this.authKey;
  assert.ok(key);
  const shown = page(await this.app.dump(), key);
  assert.equal(shown?.authentication ?? null, null);
});

Then('the Browser has a pending authentication', async function (this: AuthWorld) {
  assert.ok(await currentAuth(this));
});

When('I navigate the pending auth Browser page to its second page', async function (this: AuthWorld) {
  const key = this.authKey;
  assert.ok(key);
  await this.app.do({ cmd: 'click', tip: 'Enter a URL or search' });
  await this.app.do({ cmd: 'type', text: sites().authSecond, here: true });
  await this.app.do({ cmd: 'return' });
  await this.until('the second auth page', (d) => {
    const shown = page(d, key);
    return shown?.title === 'Second auth page' && shown.loading === false ? d : undefined;
  }, 25_000);
});

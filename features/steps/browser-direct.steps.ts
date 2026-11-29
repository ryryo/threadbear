import assert from 'node:assert/strict';
import { Given, Then, When } from '@cucumber/cucumber';
import { browserAct, type BrowserCommand, type BrowserResult } from '../../runner/src/browser-direct.ts';
import type { ThreadbearWorld } from '../support/world.ts';
import { okValue, sleep, type Dump } from '../support/driver.ts';
import { sites } from '../support/web-runtime.ts';
import { pane } from '../support/pane.ts';
import { coloursIn, decodePng } from '../support/png.ts';

type Page = { key: string; hidden: boolean; muted: boolean; loading: boolean; address: string; loads: number; focusEvents?: number; inputBlocked?: boolean; frame: [number, number, number, number] };
type BrowserDump = Dump & { keyboard?: string; webPanels?: { pages: Page[] }; webRuntime?: { engine: string } };
type Snapshot = { elements: { ref: string; label: string; role?: string; enabled?: boolean; scrollable?: boolean }[] } & BrowserResult;
type NativeKeyboardCommand = {
  action: 'native_keyboard';
  tab: string;
  ref: string;
  text?: string;
  key?: string;
  modifiers?: string[];
};
type Fixture = ThreadbearWorld & {
  directThread: string;
  directA: string;
  directB: string;
  directRef: string;
  directBefore?: BrowserDump;
  directNext?: string;
  directFullImage?: NonNullable<BrowserResult['image']>;
  directCaptureScroll?: number;
  directMotionBefore?: boolean;
  directIsolated?: [string, string];
  directNative?: {
    input: string;
    fill: string;
    editor: string;
    privateField: string;
    stale: string;
  };
};
const pages = (d: Dump) => (d as BrowserDump).webPanels?.pages ?? [];
const key = (world: Fixture, id: string) => `browser:${world.directThread}:${id}`;
const page = (world: Fixture, d: Dump, id: string) => pages(d).find(p => p.key === key(world, id));

async function call(world: Fixture, command: BrowserCommand, repeat = false): Promise<BrowserResult> {
  return JSON.parse(okValue(await world.app.do({
    cmd: 'mock', method: 'browserDirect', params: { threadId: world.directThread, command, repeat },
  }))) as BrowserResult;
}

async function done(world: Fixture, command: BrowserCommand) {
  const result = await call(world, command);
  assert.equal(result.status, 'done', JSON.stringify(result).slice(0, 320));
  return result;
}

async function nativeKeyboardCall(world: Fixture, command: NativeKeyboardCommand): Promise<BrowserResult> {
  try {
    return await call(world, command as BrowserCommand);
  } catch (error) {
    // The fixture's runner reports input validation as a mock transport error.
    if (browserAct.safeParse(command).success || !(error instanceof Error) ||
        !error.message.startsWith('mock: [')) throw error;
    return { status: 'not_executed', reason: error.message };
  }
}

async function nativeKeyboardDone(world: Fixture, command: NativeKeyboardCommand) {
  const result = await nativeKeyboardCall(world, command);
  assert.equal(result.status, 'done', JSON.stringify(result).slice(0, 320));
  return result;
}

async function contents(world: Fixture, id: string, js: string) {
  return (JSON.parse(okValue(await world.app.do({
    cmd: 'webPanel', do: 'eval', key: key(world, id), js,
  }))) as { value: unknown }).value;
}

async function deferred(world: Fixture, command: BrowserCommand, label: string) {
  const acknowledgement = JSON.parse(okValue(await world.app.do({
    cmd: 'mock', method: 'browserDirect',
    params: { threadId: world.directThread, command, defer: true, key: label },
  }))) as { pending: boolean };
  assert.equal(acknowledgement.pending, true);
}

async function resolved(world: Fixture, label: string) {
  return JSON.parse(okValue(await world.app.do({
    cmd: 'mock', method: 'browserDirectResult', params: { key: label },
  }))) as BrowserResult;
}

async function openVisibleTab(world: Fixture, address: string) {
  const url = new URL(address).href;
  await world.app.do({ cmd: 'click', tipPrefix: 'New Browser tab' });
  await world.app.do({ cmd: 'type', text: url, here: true });
  await world.app.do({ cmd: 'return' });
  return world.until(`visible embedded tab at ${url}`, d =>
    pages(d).find(p => p.key.startsWith(`browser:${world.directThread}:`) &&
      p.address === url && !p.hidden && !p.loading), 25000);
}

Given('this thread has no embedded Browser tabs', async function (this: Fixture) {
  this.directThread = (await this.open('Morning brief')).id;
  const listed = await done(this, { action: 'list' });
  assert.deepEqual(listed.tabs, []);
  assert.equal(listed.visibleTab, null);
  this.directBefore = await this.app.dump() as BrowserDump;
  assert.equal(pages(this.directBefore).length, 0);
  assert.equal(this.directBefore.webRuntime?.engine, 'off');
});

When('the agent opens an embedded Browser tab once', async function (this: Fixture) {
  const address = new URL(sites().home).href;
  const opened = await done(this, { action: 'open', url: address });
  assert.equal(typeof opened.tab, 'string');
  this.directA = String(opened.tab);
});

Then('the new page loads in the background without changing the selected pane', async function (this: Fixture) {
  const address = new URL(sites().home).href;
  const ready = await this.until('new background page loaded', d => {
    const opened = page(this, d, this.directA);
    return opened?.address === address && opened.hidden && !opened.loading ? d : undefined;
  });
  const listed = await done(this, { action: 'list' });
  assert.deepEqual((listed.tabs as { id: string }[]).map(tab => tab.id), [this.directA]);
  assert.equal(listed.visibleTab, null);
  assert.ok(this.directBefore);
  assert.deepEqual(pane(ready), pane(this.directBefore));
});

Given('the Browser has two live tabs in this thread', async function (this: Fixture) {
  this.directThread = (await this.open('Morning brief')).id;
  const fixture = sites();
  const existing = pane(await this.app.dump()) as { section?: string } | undefined;
  if (existing?.section !== 'threadbear.browser') {
    await this.app.do({ cmd: 'click', tipPrefix: "This thread's browser" });
  }
  const a = await openVisibleTab(this, fixture.home);
  this.directA = a.key.split(':').at(-1)!;
  await contents(this, this.directA, `(() => {
    const field = document.createElement('input');
    field.placeholder = 'Fixture text field';
    field.addEventListener('input', () => { document.body.dataset.lastValue = field.value; });
    const sensitive = document.createElement('input');
    sensitive.type = 'password';
    sensitive.placeholder = 'Private test field';
    sensitive.value = 'private fixture value';
    const button = document.createElement('button');
    button.textContent = 'Count one click';
    button.addEventListener('click', () => {
      document.body.dataset.clicks = String(Number(document.body.dataset.clicks || 0) + 1);
    });
    const shadowHost = document.createElement('div');
    const shadow = shadowHost.attachShadow({ mode: 'open' });
    const concealed = document.createElement('input');
    concealed.style.webkitTextSecurity = 'disc';
    concealed.value = 'shadow protected marker';
    shadow.append(concealed);
    const mirror = document.createElement('span');
    mirror.textContent = 'echo shadow protected marker data:text/plain;base64,UElJ';
    const secret = document.createElement('input');
    secret.type = 'hidden';
    secret.value = 'masked-split-needle-secret';
    const one = document.createElement('span');
    const two = document.createElement('span');
    one.textContent = 'masked-split-needle-';
    two.textContent = 'secret';
    document.body.prepend(field, sensitive, button, shadowHost, mirror, secret, one, two);
    return true;
  })()`);
  const b = await openVisibleTab(this, fixture.other);
  this.directB = b.key.split(':').at(-1)!;
  assert.notEqual(this.directA, this.directB);
  await contents(this, this.directB, "document.body.dataset.identity = 'B'");
  const listed = await done(this, { action: 'list' });
  assert.equal(listed.visibleTab, this.directB);
  assert.deepEqual((listed.tabs as { id: string }[]).map(t => t.id), [this.directA, this.directB]);
  await this.until('tab A hidden while B is visible', d =>
    page(this, d, this.directA)?.hidden === true && page(this, d, this.directB)?.hidden === false);
});

Given('tab B is visible with an unfinished chat draft', async function (this: Fixture) {
  await this.app.do({ cmd: 'type', text: 'こちらのタブで書きかけ' });
  this.directBefore = await this.app.dump();
  assert.equal(this.directBefore.keyboard, 'app');
  assert.match(this.directBefore.composer.text, /書きかけ/);
});

When('the agent snapshots and fills the form in embedded tab A', async function (this: Fixture) {
  const snapshot = await done(this, { action: 'snapshot', tab: this.directA }) as Snapshot;
  const field = snapshot.elements.find(el => el.label === 'Fixture text field');
  const button = snapshot.elements.find(el => el.label === 'Count one click');
  assert.ok(field);
  assert.ok(button);
  assert.equal(snapshot.elements.some(el => el.label === 'Private test field'), false);
  assert.doesNotMatch(JSON.stringify(snapshot), /private fixture value|shadow protected marker|masked-split-needle|UElJ/);
  assert.match(String(snapshot.text), /\[protected\]/);
  assert.equal((await call(this, { action: 'screenshot', tab: this.directA })).status, 'not_executed');
  this.directRef = button.ref;
  await done(this, { action: 'fill', tab: this.directA, ref: field.ref, text: '日本語の下書き' });
});

When('clicks its button and navigates embedded tab A', async function (this: Fixture) {
  const clicked = await call(this, { action: 'click', tab: this.directA, ref: this.directRef }, true);
  assert.equal(clicked.status, 'done', JSON.stringify(clicked));
  // The mock sent the identical already-completed notification again.
  await done(this, { action: 'list' });
  assert.deepEqual(await contents(this, this.directA, `({
    value: document.body.dataset.lastValue, clicks: document.body.dataset.clicks
  })`), { value: '日本語の下書き', clicks: '1' });
  this.directNext = `${sites().home}?moved=1`;
  await done(this, { action: 'navigate', tab: this.directA, url: this.directNext });
});

Then('the embedded tab A has the expected form result and destination', async function (this: Fixture) {
  await this.until('A has reached its new destination', d => {
    const at = page(this, d, this.directA);
    return at && !at.loading && at.address === this.directNext && at.hidden;
  });
});

Then('embedded tab B, the chat draft and the native focus do not change', async function (this: Fixture) {
  const after = await this.app.dump() as BrowserDump;
  assert.equal(after.keyboard, this.directBefore?.keyboard);
  assert.ok(this.directBefore);
  const beforeA = page(this, this.directBefore, this.directA)?.focusEvents;
  assert.equal(typeof beforeA, 'number');
  assert.equal(page(this, after, this.directA)?.focusEvents, beforeA);
  assert.deepEqual(after.composer, this.directBefore?.composer);
  assert.equal(page(this, after, this.directB)?.hidden, false);
  assert.equal(await contents(this, this.directB, 'document.body.dataset.identity'), 'B');
});

When('the agent snapshots a control in embedded tab A and reloads its page', async function (this: Fixture) {
  const read = await done(this, { action: 'snapshot', tab: this.directA }) as Snapshot;
  const target = read.elements.find(el => el.label === 'Count one click');
  assert.ok(target);
  this.directRef = target.ref;
  const before = await this.app.dump();
  const original = page(this, before, this.directA);
  assert.ok(original?.address);
  await done(this, { action: 'navigate', tab: this.directA, url: original.address });
  await this.until('A has a new document', d => {
    const info = page(this, d, this.directA);
    return info && !info.loading && info.address === original.address && info.loads > original.loads;
  });
});

Then('activating the old element reference fails before dispatch', async function (this: Fixture) {
  const result = await call(this, { action: 'click', tab: this.directA, ref: this.directRef });
  assert.equal(result.status, 'not_executed', JSON.stringify(result));
});

Then('using the reference on tab B fails before dispatch', async function (this: Fixture) {
  const result = await call(this, { action: 'click', tab: this.directB, ref: this.directRef });
  assert.equal(result.status, 'not_executed', JSON.stringify(result));
});

When('the agent hands embedded tab A to the user', async function (this: Fixture) {
  const read = await done(this, { action: 'snapshot', tab: this.directA }) as Snapshot;
  const target = read.elements.find(el => el.label === 'Count one click');
  assert.ok(target);
  this.directRef = target.ref;
  await done(this, { action: 'handoff', tab: this.directA });
});

Then('the agent can still inspect embedded tab A', async function (this: Fixture) {
  await done(this, { action: 'snapshot', tab: this.directA });
});

Then('the agent cannot change embedded tab A until control is released', async function (this: Fixture) {
  const result = await call(this, { action: 'navigate', tab: this.directA, url: sites().home });
  assert.equal(result.status, 'not_executed', JSON.stringify(result));
});

Then('embedded tab B remains available to the agent', async function (this: Fixture) {
  await done(this, { action: 'snapshot', tab: this.directB });
  await done(this, { action: 'scroll', tab: this.directB, pixels: 100 });
});

When('the agent opens a third embedded page in the background', async function (this: Fixture) {
  const url = `${sites().home}?opened=background`;
  const opened = await done(this, { action: 'open', url });
  const id = String(opened.tab);
  assert.notEqual(id, this.directA);
  assert.notEqual(id, this.directB);
  await this.until('the new CEF tab remains hidden and muted on its first load', d => {
    const added = page(this, d, id);
    return added && added.address === url && added.hidden && added.muted && !added.loading;
  });
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB);
});

Then('a safe Browser screenshot is returned as a PNG', async function (this: Fixture) {
  const result = await done(this, { action: 'screenshot', tab: this.directB });
  assert.equal(Buffer.from(String(result.png), 'base64').subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
});

When('I select embedded tab A and return it to the agent', async function (this: Fixture) {
  await this.app.do({ cmd: 'click', tipPrefix: 'Show Browser tab Panel home' });
  await this.until('handed-off tab A is visible', d => page(this, d, this.directA)?.hidden === false);
  await this.app.do({ cmd: 'click', tipPrefix: 'Let the agent resume this Browser tab' });
  const list = await done(this, { action: 'list' });
  assert.equal((list.tabs as { id: string; human: boolean }[]).find(t => t.id === this.directA)?.human, false);
});

Then('its pre-handoff element reference is still invalid', async function (this: Fixture) {
  assert.equal((await call(this, { action: 'click', tab: this.directA, ref: this.directRef })).status, 'not_executed');
});

Then('a fresh snapshot works on embedded tab A', async function (this: Fixture) {
  const read = await done(this, { action: 'snapshot', tab: this.directA }) as Snapshot;
  const target = read.elements.find(el => el.label === 'Count one click');
  assert.ok(target);
  await done(this, { action: 'click', tab: this.directA, ref: target.ref });
});

When('an overlay covers the button in embedded tab A', async function (this: Fixture) {
  const snapshot = await done(this, { action: 'snapshot', tab: this.directA }) as Snapshot;
  const target = snapshot.elements.find(el => el.label === 'Count one click');
  assert.ok(target);
  this.directRef = target.ref;
  await contents(this, this.directA, `(() => {
    const overlay = document.createElement('div');
    overlay.style = 'position:fixed;inset:0;z-index:2147483647;background:#fff';
    document.body.append(overlay);
    return true;
  })()`);
});

Then('the agent cannot click through the overlay', async function (this: Fixture) {
  assert.equal((await call(this, { action: 'click', tab: this.directA, ref: this.directRef })).status, 'not_executed');
  assert.equal(await contents(this, this.directA, 'document.body.dataset.clicks ?? null'), null);
});

When('the agent snapshots a button and the page changes history twice', async function (this: Fixture) {
  const snapshot = await done(this, { action: 'snapshot', tab: this.directA }) as Snapshot;
  const target = snapshot.elements.find(el => el.label === 'Count one click');
  assert.ok(target);
  this.directRef = target.ref;
  await contents(this, this.directA, `(() => {
    const current = location.href;
    history.pushState({}, '', '?temporary=1');
    history.pushState({}, '', current);
    return location.href;
  })()`);
});

When('a page adds a private closed shadow tree', async function (this: Fixture) {
  await contents(this, this.directB, `(() => {
    const component = document.createElement('div');
    const root = component.attachShadow({ mode: 'closed' });
    const masked = document.createElement('input');
    masked.type = 'password';
    root.append(masked);
    document.body.append(component);
    return true;
  })()`);
});

Then('neither a snapshot nor an image exposes that closed tree', async function (this: Fixture) {
  assert.equal((await call(this, { action: 'snapshot', tab: this.directB })).status, 'not_executed');
  assert.equal((await call(this, { action: 'screenshot', tab: this.directB })).status, 'not_executed');
});

When('I display tab A while the agent is clicking a slow button', async function (this: Fixture) {
  await this.app.do({ cmd: 'click', tipPrefix: 'Show Browser tab Panel home' });
  await this.until('tab A visible before the click', d => page(this, d, this.directA)?.hidden === false);
  await contents(this, this.directA, `(() => {
    const button = document.createElement('button');
    button.textContent = 'A slow click';
    button.addEventListener('click', () => {
      const end = performance.now() + 2600;
      while (performance.now() < end) { /* fixture blocks this renderer briefly */ }
    });
    document.body.prepend(button);
    return true;
  })()`);
  await this.app.do({ cmd: 'type', text: 'Typing stays in the chat ' });
  assert.equal((await this.app.dump() as BrowserDump).keyboard, 'app');
  const snapshot = await done(this, { action: 'snapshot', tab: this.directA }) as Snapshot;
  const slow = snapshot.elements.find(el => el.label === 'A slow click');
  assert.ok(slow);
  const queued = JSON.parse(okValue(await this.app.do({
    cmd: 'mock', method: 'browserDirect', params: {
      threadId: this.directThread, command: { action: 'click', tab: this.directA, ref: slow.ref }, defer: true,
    },
  }))) as { pending: boolean };
  assert.equal(queued.pending, true);
});

Then('AppKit holds native input on tab A until the agent action ends', async function (this: Fixture) {
  const blocked = await this.until('the native page is blocked during the click', d => {
    const a = page(this, d, this.directA);
    return a?.inputBlocked && a;
  }, 6000);
  const [x, y, w, h] = blocked.frame;
  const hit = await this.app.do({ cmd: 'native-click', x: x + w / 2, y: y + h / 2 });
  assert.match(hit.split('\n')[0]!, /hit .*TBCommentWebView/, hit);
  const attempted = JSON.parse(okValue(await this.app.do({
    cmd: 'webPanel', do: 'native-focus', key: key(this, this.directA),
  }))) as { accepted: boolean };
  assert.equal(attempted.accepted, false);
  await this.app.do({ cmd: 'native-keys', text: 'z' });
  const typed = await this.app.dump() as BrowserDump;
  assert.equal(typed.keyboard, 'app');
  assert.match(typed.composer.text, /Typing stays in the chat z/);
  const finished = JSON.parse(okValue(await this.app.do({
    cmd: 'mock', method: 'browserDirectResult', params: {},
  }))) as BrowserResult;
  assert.equal(finished.status, 'done', JSON.stringify(finished));
  await this.until('the native page accepts input again after the click', d => page(this, d, this.directA)?.inputBlocked === false);
  const released = JSON.parse(okValue(await this.app.do({
    cmd: 'webPanel', do: 'native-focus', key: key(this, this.directA),
  }))) as { accepted: boolean };
  assert.equal(released.accepted, true);
  await this.until('AppKit reported actual Browser focus after the release', d => {
    const a = page(this, d, this.directA);
    return typeof a?.focusEvents === 'number' && a.focusEvents > (blocked.focusEvents ?? 0);
  });
});

When('the agent queues a second mutation behind a slow click in hidden tab A', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  await contents(this, this.directA, `(() => {
    const slow = document.createElement('button');
    slow.textContent = 'Queue test slow button';
    slow.addEventListener('click', () => {
      const end = performance.now() + 2500;
      while (performance.now() < end) {}
    });
    document.body.prepend(slow);
    return true;
  })()`);
  const snapshot = await done(this, { action: 'snapshot', tab: this.directA }) as Snapshot;
  const slow = snapshot.elements.find(element => element.label === 'Queue test slow button');
  const field = snapshot.elements.find(element => element.label === 'Fixture text field');
  assert.ok(slow && field);
  await deferred(this, { action: 'click', tab: this.directA, ref: slow.ref }, 'slow');
  await this.until('tab A is processing the slow click', d => page(this, d, this.directA)?.inputBlocked);
  await deferred(this, { action: 'fill', tab: this.directA, ref: field.ref, text: 'must not be written' }, 'waiting');
});

When('hands hidden tab A to the user without selecting it', async function (this: Fixture) {
  const result = await done(this, { action: 'handoff', tab: this.directA });
  assert.deepEqual({ tab: result.tab, human: result.human }, { tab: this.directA, human: true });
});

Then('the waiting mutation is not dispatched', async function (this: Fixture) {
  const waiting = await resolved(this, 'waiting');
  assert.equal(waiting.status, 'not_executed', JSON.stringify(waiting));
  assert.match(String(waiting.reason), /queued|waiting/i);
  const started = await resolved(this, 'slow');
  assert.equal(started.status, 'done', JSON.stringify(started));
  assert.equal(await contents(this, this.directA, 'document.body.dataset.lastValue ?? null'), null);
});

Then('tab B is still visible and its page is unchanged', async function (this: Fixture) {
  const listed = await done(this, { action: 'list' });
  assert.equal(listed.visibleTab, this.directB);
  const after = await this.app.dump() as BrowserDump;
  assert.equal(page(this, after, this.directB)?.hidden, false);
  assert.equal(after.keyboard, this.directBefore?.keyboard);
  assert.equal(await contents(this, this.directB, 'document.body.dataset.identity'), 'B');
});

When('the agent follows history in hidden tab A', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  const original = new URL(sites().home).href;
  const next = new URL(original);
  next.searchParams.set('history', 'second');
  const reached = (address: string) => this.until(`hidden A is at ${address}`, d => {
    const a = page(this, d, this.directA);
    return a?.address === address && a.hidden && !a.loading;
  });
  await done(this, { action: 'navigate', tab: this.directA, url: next.href });
  await reached(next.href);
  await done(this, { action: 'history', tab: this.directA, operation: 'back' });
  await reached(original);
  await done(this, { action: 'history', tab: this.directA, operation: 'forward' });
  await reached(next.href);
});

When('the agent observes a control and waits for a result in hidden tab A', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  const observation = await done(this, { action: 'observe', tab: this.directA }) as Snapshot;
  assert.match(String(observation.text), /Another of this site's pages/);
  assert.doesNotMatch(JSON.stringify(observation), /masked-split-needle|shadow protected marker/);
  const button = observation.elements.find(element => element.label === 'Count one click');
  assert.ok(button);
  assert.equal(button.role, 'button');
  assert.equal(button.enabled, true);
  this.directRef = button.ref;
  await contents(this, this.directA, `(() => {
    setTimeout(() => document.body.append('Later result for this tab'), 300);
    return true;
  })()`);
  const ready = await done(this, { action: 'wait', tab: this.directA, condition: 'text', query: 'Later result for this tab', timeoutMs: 5000 });
  assert.equal(ready.matched, true);
  const missing = await done(this, { action: 'wait', tab: this.directA, condition: 'text', query: 'masked-split-needle-secret', timeoutMs: 500 });
  assert.equal(missing.matched, false);
});

Then('the original reference still works', async function (this: Fixture) {
  await done(this, { action: 'click', tab: this.directA, ref: this.directRef });
  assert.equal(await contents(this, this.directA, 'document.body.dataset.clicks'), '1');
});

When('the agent changes controls and scrolls a container in hidden tab A', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  await contents(this, this.directA, `(() => {
    const group = document.createElement('div');
    group.innerHTML = '<select id="test-select" aria-label="Fixture choices"><option value="old">Old</option><option value="new">New</option></select>' +
      '<input id="test-check" type="checkbox" aria-label="Fixture toggle">' +
      '<div id="test-scroll" aria-label="Fixture container" style="height:40px;overflow:auto"><div style="height:300px">More</div></div>';
    const select = group.querySelector('select');
    select.addEventListener('input', () => { group.dataset.input = select.value; });
    select.addEventListener('change', () => { group.dataset.change = select.value; });
    group.id = 'test-form';
    document.body.prepend(group);
    return true;
  })()`);
  const snapshot = await done(this, { action: 'observe', tab: this.directA }) as Snapshot;
  const select = snapshot.elements.find(element => element.label === 'Fixture choices');
  const check = snapshot.elements.find(element => element.label === 'Fixture toggle');
  const field = snapshot.elements.find(element => element.label === 'Fixture text field');
  const container = snapshot.elements.find(element => element.label === 'Fixture container');
  assert.equal(select?.role, 'combobox');
  assert.ok(select && check && field && container?.scrollable);

  const tab = this.directA;
  const missing = await call(this, { action: 'select', tab, ref: select.ref, values: ['missing'] });
  assert.equal(missing.status, 'not_executed', JSON.stringify(missing));
  assert.equal(await contents(this, tab, "document.querySelector('#test-select').value"), 'old');
  await done(this, { action: 'select', tab, ref: select.ref, values: ['new'] });
  await done(this, { action: 'set_checked', tab, ref: check.ref, checked: true });
  await done(this, { action: 'fill', tab, ref: field.ref, text: 'draft' });
  await done(this, { action: 'clear', tab, ref: field.ref });
  await done(this, { action: 'scroll_container', tab, ref: container.ref, x: 0, y: 90 });
});

Then('the form and container receive those changes', async function (this: Fixture) {
  const result = await contents(this, this.directA, `({
    value: document.querySelector('#test-select').value,
    input: document.querySelector('#test-form').dataset.input,
    change: document.querySelector('#test-form').dataset.change,
    checked: document.querySelector('#test-check').checked,
    field: document.querySelector('input[placeholder="Fixture text field"]').value,
    scroll: document.querySelector('#test-scroll').scrollTop,
  })`);
  assert.deepEqual(result, { value: 'new', input: 'new', change: 'new', checked: true, field: '', scroll: 90 });
});

When('the agent captures a clip and a viewport from the hidden safe tab', async function (this: Fixture) {
  await this.app.do({ cmd: 'click', tipPrefix: 'Show Browser tab Panel home' });
  await this.until('safe tab B is hidden while A is visible', d =>
    page(this, d, this.directA)?.hidden === false && page(this, d, this.directB)?.hidden === true);
  const tab = this.directB;
  const full = (await done(this, { action: 'capture', tab, format: 'jpeg' })).image;
  assert.ok(full);
  assert.equal(full.mimeType, 'image/jpeg');
  const jpeg = Buffer.from(full.data, 'base64');
  assert.equal(jpeg.subarray(0, 2).toString('hex'), 'ffd8');
  assert.equal(jpeg.subarray(-2).toString('hex'), 'ffd9');

  const clip = { x: 12, y: 8, width: 40, height: 25 };
  const clipped = (await done(this, { action: 'capture', tab, format: 'png', clip })).image;
  assert.ok(clipped);
  assert.equal(clipped.mimeType, 'image/png');
  const png = Buffer.from(clipped.data, 'base64');
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), clipped.width);
  assert.equal(png.readUInt32BE(20), clipped.height);
  assert.ok(clipped.width < full.width && clipped.height < full.height);
  const outside = await call(this, { action: 'capture', tab, format: 'png', clip: { ...clip, y: 8000 } });
  assert.equal(outside.status, 'not_executed');
  assert.equal(outside.image, undefined);
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directA);
});

Then('the tab with protected values cannot be captured', async function (this: Fixture) {
  const refused = await call(this, { action: 'capture', tab: this.directA, format: 'jpeg' });
  assert.equal(refused.status, 'not_executed');
  assert.equal(refused.image, undefined);
});

When('the hidden Browser tab logs a message and makes a request', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  await contents(this, this.directA, `(() => {
    console.warn('private-console-marker');
    void fetch('/?q=private-network-marker');
    return true;
  })()`);
  const snapshot = await done(this, { action: 'observe', tab: this.directA }) as Snapshot;
  const control = snapshot.elements.find(element => element.label === 'Count one click');
  assert.ok(control);
  await done(this, { action: 'click', tab: this.directA, ref: control.ref });
});

Then('Browser diagnostics include only the safe event metadata from that tab', async function (this: Fixture) {
  type Diagnostics = {
    console: { level: string }[];
    network: { origin: string; method: string; status: number }[];
    actions: { kind: string; status: string }[];
  };
  const origin = new URL(sites().home).origin;
  const read = async () => (await done(this, { action: 'diagnostics', tab: this.directA })).diagnostics as Diagnostics;
  const hasNetwork = (result: Diagnostics) => result.network.some(entry =>
    entry.origin === origin && entry.method === 'GET' && entry.status === 200);
  const deadline = Date.now() + 5000;
  let diagnostics = await read();
  while (!hasNetwork(diagnostics) && Date.now() < deadline) {
    await sleep(100);
    diagnostics = await read();
  }
  const safeMetadata = JSON.stringify(diagnostics);
  assert.doesNotMatch(safeMetadata, /private-console-marker|private-network-marker|\?q=/);
  assert.ok(hasNetwork(diagnostics), 'The Browser did not report the local GET');
  assert.ok(diagnostics.console.some(entry => entry.level === 'warning'));
  assert.ok(diagnostics.actions.some(entry => entry.kind === 'click' && entry.status === 'succeeded'));
  const other = (await done(this, { action: 'diagnostics', tab: this.directB })).diagnostics as Diagnostics;
  assert.ok(!other.actions.some(entry => entry.kind === 'click'));
});

When('the agent clicks a button that opens a prompt in hidden tab A', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  await contents(this, this.directA, `(() => {
    const button = document.createElement('button');
    button.textContent = 'Open the fixture prompt';
    button.onclick = () => { document.body.dataset.dialogAnswer = prompt('private-dialog-marker', 'private-default-marker'); };
    document.body.prepend(button);
    return true;
  })()`);
  const snapshot = await done(this, { action: 'observe', tab: this.directA }) as Snapshot;
  const button = snapshot.elements.find(element => element.label === 'Open the fixture prompt');
  assert.ok(button);
  await deferred(this, { action: 'click', tab: this.directA, ref: button.ref }, 'waiting-dialog-click');
});

Then('only that prompt can be answered while the click waits', async function (this: Fixture) {
  const read = async () => {
    const result = await done(this, { action: 'dialog', tab: this.directA });
    assert.doesNotMatch(JSON.stringify(result), /private-dialog-marker|private-default-marker/);
    return result.dialog as { id: string; kind: string } | null;
  };
  const deadline = Date.now() + 5000;
  let dialog = await read();
  while (!dialog && Date.now() < deadline) {
    await sleep(70);
    dialog = await read();
  }
  assert.ok(dialog, 'The embedded page did not offer its prompt');
  assert.equal(dialog.kind, 'prompt');
  const answer = { action: 'answer_dialog', dialogId: dialog.id, accepted: true, text: 'fixture reply' } as const;
  assert.equal((await call(this, { ...answer, tab: this.directB })).status, 'not_executed');
  await done(this, { ...answer, tab: this.directA });
  assert.equal((await resolved(this, 'waiting-dialog-click')).status, 'done');
  assert.equal((await call(this, { ...answer, tab: this.directA })).status, 'not_executed');
  assert.equal(await contents(this, this.directA, 'document.body.dataset.dialogAnswer'), 'fixture reply');
  assert.equal(await read(), null);
});

const emulation = (world: Fixture, tab: string) => contents(world, tab,
  '({ width: innerWidth, height: innerHeight, scale: devicePixelRatio, dark: matchMedia("(prefers-color-scheme: dark)").matches })');

When('the agent emulates a viewport and dark preference in tab A', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  const tab = this.directA;
  await done(this, { action: 'environment', tab, setting: {
    setting: 'viewport', width: 400, height: 500, deviceScaleFactor: 2,
  } });
  await done(this, { action: 'environment', tab, setting: { setting: 'media', color_scheme: 'dark' } });
  assert.deepEqual(await emulation(this, tab), { width: 400, height: 500, scale: 2, dark: true });
});

Then('the emulation persists when the pane resizes and can be cleared', async function (this: Fixture) {
  await this.app.do({ cmd: 'resize', w: 1210, h: 710 });
  const tab = this.directA;
  assert.deepEqual(await emulation(this, tab), { width: 400, height: 500, scale: 2, dark: true });
  await done(this, { action: 'environment', tab, setting: { setting: 'reset_viewport' } });
  await done(this, { action: 'environment', tab, setting: { setting: 'media', color_scheme: 'system' } });
  assert.notDeepEqual(await emulation(this, tab), { width: 400, height: 500, scale: 2, dark: true });
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB);
});

When('the agent reads semantic elements and a fresh reference in hidden tab A', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  const tab = this.directA;
  const observation = await done(this, { action: 'observe', tab }) as Snapshot;
  const button = observation.elements.find(element => element.label === 'Count one click');
  assert.ok(button);
  this.directRef = button.ref;
  const inspect = (options: Extract<BrowserCommand, { action: 'inspect_elements' }>['options']) =>
    done(this, { action: 'inspect_elements', tab, options });
  const tree = await inspect({ operation: 'tree', scopeRef: button.ref, depth: 1 });
  assert.match(String(tree.text), /Count one click/);
  assert.doesNotMatch(JSON.stringify(tree), /masked-split-needle/);
  assert.equal((await inspect({ operation: 'locate', role: 'button', name: 'Count one click' })).ref, button.ref);
  assert.equal((await inspect({ operation: 'get', ref: button.ref, what: 'name' })).value, 'Count one click');
  assert.equal((await inspect({ operation: 'is', ref: button.ref, what: 'enabled' })).matched, true);
  const wrongTab = await call(this, { action: 'inspect_elements', tab: this.directB,
    options: { operation: 'get', ref: button.ref, what: 'name' } });
  assert.equal(wrongTab.status, 'not_executed');
});

When('the agent captures a tall page without selecting the hidden tab', async function (this: Fixture) {
  await this.app.do({ cmd: 'click', tipPrefix: 'Show Browser tab Panel home' });
  await this.until('safe tab B is hidden while A is visible', d =>
    page(this, d, this.directA)?.hidden === false && page(this, d, this.directB)?.hidden === true);
  this.directCaptureScroll = Number(await contents(this, this.directB, `(() => {
    document.body.replaceChildren();
    document.body.style.margin = '0';
    for (const color of ['#dc2020', '#21b230', '#2233d0']) {
      const block = document.createElement('div');
      Object.assign(block.style, { height: '800px', background: color });
      document.body.append(block);
    }
    window.scrollTo(0, 220);
    return scrollY;
  })()`));
  const full = await done(this, { action: 'capture_full_page', tab: this.directB });
  assert.ok(full.image);
  this.directFullImage = full.image;
});

Then('the PNG includes all three sections and leaves the scroll position unchanged', async function (this: Fixture) {
  assert.ok(this.directFullImage);
  const { data, width, height, mimeType } = this.directFullImage;
  assert.equal(mimeType, 'image/png');
  const picture = decodePng(Buffer.from(data, 'base64'), 'full Browser page');
  assert.deepEqual([picture.width, picture.height], [width, height]);
  assert.ok(height >= 2400, `full-page height was ${height}`);
  for (const [section, primary] of [0, 1, 2].entries()) {
    const x = Math.floor(width / 2);
    // Check both ends of each colored band. RGB numbers vary with the Mac
    // display profile; the strongly dominant channel identifies the band.
    for (const withinBand of [0.05, 0.95]) {
      const y = Math.floor((section + withinBand) / 3 * height);
      const offset = (y * width + x) * picture.channels;
      const actual = Array.from(picture.data.subarray(offset, offset + 3));
      assert.ok(actual.every((channel, i) => i === primary || actual[primary] - channel >= 60),
        `section ${section + 1} at row ${y} had RGB ${actual.join(',')}`);
      assert.equal(coloursIn(picture, x, y, 2, 2), 1);
    }
  }
  assert.equal(await contents(this, this.directB, 'scrollY'), this.directCaptureScroll);
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directA);
});

Then('the tab with protected values cannot be captured in full', async function (this: Fixture) {
  const refused = await call(this, { action: 'capture_full_page', tab: this.directA });
  assert.equal(refused.status, 'not_executed');
  assert.equal(refused.image, undefined);
});

const reducedMotion = (world: Fixture, tab: string) =>
  contents(world, tab, 'matchMedia("(prefers-reduced-motion: reduce)").matches');

async function fixtureFetch(world: Fixture, tab: string, selector: string) {
  await contents(world, tab, `(() => {
    document.body.dataset.directFetch = 'pending';
    fetch(location.pathname + '?direct-network=${selector}', {cache: 'no-store'}).then(
      () => { document.body.dataset.directFetch = 'responded'; },
      () => { document.body.dataset.directFetch = 'failed'; },
    );
    return true;
  })()`);
  const stop = Date.now() + 4500;
  do {
    const result = await contents(world, tab, 'document.body.dataset.directFetch');
    if (result !== 'pending') return result;
    await sleep(80);
  } while (Date.now() < stop);
  throw new Error('The local fixture request did not settle.');
}

When('the agent takes hidden tab A offline and changes its motion preference', async function (this: Fixture) {
  const tab = this.directA;
  const motion = await reducedMotion(this, tab);
  assert.equal(typeof motion, 'boolean');
  this.directMotionBefore = motion as boolean;
  await done(this, { action: 'environment', tab, setting: { setting: 'offline', offline: true } });
  await done(this, { action: 'environment', tab, setting: {
    setting: 'media', reduced_motion: motion ? 'no-preference' : 'reduce',
  } });
  assert.equal(await reducedMotion(this, tab), !motion);
});

Then('only tab A loses network access and the agent can restore it', async function (this: Fixture) {
  const tab = this.directA;
  assert.equal(await fixtureFetch(this, tab, 'hidden'), 'failed');
  assert.equal(await fixtureFetch(this, this.directB, 'shown'), 'responded');
  await done(this, { action: 'environment', tab, setting: { setting: 'offline', offline: false } });
  await done(this, { action: 'environment', tab, setting: { setting: 'media', reduced_motion: 'system' } });
  assert.equal(await fixtureFetch(this, tab, 'restored'), 'responded');
  assert.equal(await reducedMotion(this, tab), this.directMotionBefore);
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB);
});

const isolatedFixtureStorage = (world: Fixture, tab: string) => contents(world, tab,
  "({ local: localStorage.getItem('tb-context-fixture'), cookie: document.cookie.split('; ').find(part => part.startsWith('tb-context-fixture=')) ?? null })");

When('the agent opens two temporary tabs at the same local fixture', async function (this: Fixture) {
  const original = page(this, await this.app.dump(), this.directB);
  assert.ok(original?.address);
  await contents(this, this.directB, `(() => {
    localStorage.setItem('tb-context-fixture','ordinary');
    document.cookie = 'tb-context-fixture=ordinary; Path=/';
    return true;
  })()`);
  const openTemporary = async () => {
    const made = await done(this, { action: 'open', url: original.address, isolated: true });
    const tab = String(made.tab);
    await this.until('temporary Browser page ready', d => {
      const current = page(this, d, tab);
      return current?.hidden && current.address === original.address && !current.loading;
    });
    return tab;
  };
  const first = await openTemporary();
  assert.deepEqual(await isolatedFixtureStorage(this, first), { local: null, cookie: null });
  await contents(this, first, `(() => {
    localStorage.setItem('tb-context-fixture','temporary');
    document.cookie = 'tb-context-fixture=temporary; Path=/';
    return true;
  })()`);
  this.directIsolated = [first, await openTemporary()];
});

Then('only the tab that wrote the temporary site data can read it', async function (this: Fixture) {
  assert.ok(this.directIsolated);
  const [first, second] = this.directIsolated;
  assert.deepEqual(await isolatedFixtureStorage(this, first), { local: 'temporary', cookie: 'tb-context-fixture=temporary' });
  assert.deepEqual(await isolatedFixtureStorage(this, second), { local: null, cookie: null });
  assert.deepEqual(await isolatedFixtureStorage(this, this.directB), { local: 'ordinary', cookie: 'tb-context-fixture=ordinary' });
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB);
});

When('the agent uses the native pointer on a control in hidden tab A', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  const tab = this.directA;
  await contents(this, tab, `(() => {
    const button = document.createElement('button');
    button.textContent = 'Native target';
    Object.assign(button.style, {position: 'absolute', top: '40px', left: '50px', zIndex: '4'});
    button.addEventListener('pointerenter', e => { document.body.dataset.nativeHover = String(e.isTrusted); });
    button.addEventListener('click', e => { document.body.dataset.nativeClick = String(e.isTrusted); });
    button.addEventListener('wheel', e => { document.body.dataset.nativeWheel = String(e.isTrusted); }, {passive: true});
    document.body.prepend(button);
    document.body.style.minHeight = '2000px';
    return true;
  })()`);
  const observed = await done(this, { action: 'observe', tab }) as Snapshot;
  const target = observed.elements.find(element => element.label === 'Native target');
  assert.ok(target);
  const box = (await done(this, { action: 'inspect_elements', tab, options: {
    operation: 'get', what: 'box', ref: target.ref,
  } })).value as { x: number; y: number; width: number; height: number };
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await done(this, { action: 'native_pointer', kind: 'hover', tab, ...point });
  await done(this, { action: 'native_pointer', kind: 'click', tab, ref: target.ref });
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await contents(this, tab, 'document.body.dataset.nativeClick') === 'true') break;
    await sleep(35);
  }
  assert.equal(await contents(this, tab, 'document.body.dataset.nativeHover'), 'true');
  assert.equal(await contents(this, tab, 'document.body.dataset.nativeClick'), 'true');
  await done(this, { action: 'click', tab, ref: target.ref });
  assert.equal(await contents(this, tab, 'document.body.dataset.nativeClick'), 'false');
  const wheel = await call(this, { action: 'native_pointer', kind: 'wheel', tab, ...point, deltaY: 200 });
  assert.equal(wheel.status, 'not_executed');
  assert.equal(Number(await contents(this, tab, 'scrollY')), 0);
  assert.equal(await contents(this, tab, 'document.body.hasAttribute("data-native-wheel")'), false);
  await done(this, { action: 'scroll', tab, pixels: 200 });
  for (let attempt = 0; attempt < 20; attempt++) {
    if (Number(await contents(this, tab, 'scrollY')) > 0) break;
    await sleep(35);
  }
  assert.ok(Number(await contents(this, tab, 'scrollY')) > 0);
  assert.equal(await contents(this, tab, 'document.body.hasAttribute("data-native-wheel")'), false);
  const outside = await call(this, { action: 'native_pointer', kind: 'click', tab, x: 12000, y: 100 });
  const foreign = await call(this, { action: 'native_pointer', kind: 'click', tab: this.directB, ref: target.ref });
  assert.equal(outside.status, 'not_executed');
  assert.equal(foreign.status, 'not_executed');
});

Then('the actual Chromium events keep their target without changing tab B', async function (this: Fixture) {
  assert.ok(this.directBefore);
  const after = await this.app.dump() as BrowserDump;
  assert.equal(after.keyboard, this.directBefore.keyboard);
  assert.equal(page(this, after, this.directB)?.focusEvents, page(this, this.directBefore, this.directB)?.focusEvents);
  assert.equal(page(this, after, this.directA)?.hidden, true);
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB);
});

When('the agent types into already-focused fields in hidden tab A', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  const tab = this.directA;
  await contents(this, tab, `(() => {
    const input = document.createElement('input');
    input.id = 'native-keyboard-input';
    input.type = 'text';
    input.placeholder = 'Native keyboard input';
    input.setAttribute('aria-label', 'Native keyboard input');
    const fill = document.createElement('input');
    fill.id = 'native-keyboard-fill';
    fill.placeholder = 'Native keyboard fill';
    fill.setAttribute('aria-label', 'Native keyboard fill');
    const editor = document.createElement('div');
    editor.id = 'native-keyboard-editor';
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('aria-label', 'Native keyboard editor');
    editor.textContent = 'editable-fixture-content';
    const privateField = document.createElement('input');
    privateField.id = 'native-keyboard-private';
    privateField.placeholder = 'Native keyboard private';
    privateField.setAttribute('aria-label', 'Native keyboard private');
    const stale = document.createElement('input');
    stale.id = 'native-keyboard-stale';
    stale.placeholder = 'Native keyboard stale';
    stale.setAttribute('aria-label', 'Native keyboard stale');
    for (const field of [input, fill, privateField, stale]) {
      field.style.cssText = 'position:absolute;left:20px;top:220px;z-index:5';
    }
    editor.style.cssText = 'position:absolute;left:20px;top:300px;min-width:140px;min-height:40px;z-index:5';
    for (const [element, prefix] of [[input, 'input'], [editor, 'editor']]) {
      element.addEventListener('keydown', e => {
        document.body.dataset[prefix + 'KeyTrusted'] = String(e.isTrusted);
        document.body.dataset[prefix + 'Key'] = e.key;
        document.body.dataset[prefix + 'Shift'] = String(e.shiftKey);
      });
      element.addEventListener('beforeinput', e => {
        document.body.dataset[prefix + 'BeforeTrusted'] = String(e.isTrusted);
        document.body.dataset[prefix + 'BeforeType'] = e.inputType;
        document.body.dataset[prefix + 'BeforeData'] = String(e.data ?? '');
      });
      element.addEventListener('input', e => {
        document.body.dataset[prefix + 'InputTrusted'] = String(e.isTrusted);
        document.body.dataset[prefix + 'Value'] = element.value ?? element.textContent ?? '';
      });
    }
    document.body.append(input, fill, editor, privateField, stale);
    input.focus();
    return true;
  })()`);
  const observed = await done(this, { action: 'observe', tab }) as Snapshot;
  assert.doesNotMatch(JSON.stringify(observed), /editable-fixture-content/);
  const byLabel = (label: string) => {
    const found = observed.elements.find(element => element.label === label);
    assert.ok(found, label);
    return found.ref;
  };
  const native: NonNullable<Fixture['directNative']> = {
    input: byLabel('Native keyboard input'),
    fill: byLabel('Native keyboard fill'),
    editor: byLabel('Native keyboard editor'),
    privateField: byLabel('Native keyboard private'),
    stale: byLabel('Native keyboard stale'),
  };
  this.directNative = native;
  const editorText = await call(this, {
    action: 'inspect_elements', tab, options: { operation: 'get', ref: native.editor, what: 'text' },
  });
  assert.equal(editorText.status, 'not_executed');

  await done(this, { action: 'fill', tab, ref: native.fill, text: 'filled by fill' });
  assert.equal(await contents(this, tab, 'document.querySelector("#native-keyboard-fill").value'), 'filled by fill');

  await contents(this, tab, `document.querySelector('#native-keyboard-input').focus(); true`);
  await nativeKeyboardDone(this, { action: 'native_keyboard', tab, ref: native.input, text: 'aé' });
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await contents(this, tab, 'document.querySelector("#native-keyboard-input").value') === 'aé') break;
    await sleep(35);
  }
  assert.equal(await contents(this, tab, 'document.querySelector("#native-keyboard-input").value'), 'aé');
  assert.equal(await contents(this, tab, 'document.body.hasAttribute("data-input-key")'), false);
  assert.equal(await contents(this, tab, 'document.body.dataset.inputBeforeTrusted'), 'true');
  assert.equal(await contents(this, tab, 'document.body.dataset.inputInputTrusted'), 'true');
  assert.equal(await contents(this, tab, 'document.activeElement?.id'), 'native-keyboard-input');

  await contents(this, tab, `(() => {
    const editor = document.querySelector('#native-keyboard-editor');
    editor.textContent = '';
    editor.focus();
    return true;
  })()`);
  await nativeKeyboardDone(this, { action: 'native_keyboard', tab, ref: native.editor, text: 'cd' });
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await contents(this, tab, 'document.querySelector("#native-keyboard-editor").textContent') === 'cd') break;
    await sleep(35);
  }
  assert.equal(await contents(this, tab, 'document.querySelector("#native-keyboard-editor").textContent'), 'cd');
  assert.equal(await contents(this, tab, 'document.body.hasAttribute("data-editor-key")'), false);
  assert.equal(await contents(this, tab, 'document.body.dataset.editorBeforeTrusted'), 'true');
  assert.equal(await contents(this, tab, 'document.body.dataset.editorInputTrusted'), 'true');

  await contents(this, tab, `document.querySelector('#native-keyboard-input').focus(); true`);
  await nativeKeyboardDone(this, { action: 'native_keyboard', tab, ref: native.input, key: 'Enter' });
  assert.equal(await contents(this, tab, 'document.body.dataset.inputKey'), 'Enter');
  assert.equal(await contents(this, tab, 'document.body.dataset.inputKeyTrusted'), 'true');
  await nativeKeyboardDone(this, { action: 'native_keyboard', tab, ref: native.input, key: 'Return', modifiers: ['shift'] });
  assert.equal(await contents(this, tab, 'document.body.dataset.inputKey'), 'Enter');
  assert.equal(await contents(this, tab, 'document.body.dataset.inputShift'), 'true');

  await contents(this, tab, `document.querySelector('#native-keyboard-fill').focus(); true`);
  const unfocused = await nativeKeyboardCall(this, { action: 'native_keyboard', tab, ref: native.input, text: 'x' });
  assert.equal(unfocused.status, 'not_executed');
  assert.equal(await contents(this, tab, 'document.activeElement?.id'), 'native-keyboard-fill');

  await contents(this, tab, `(() => {
    const field = document.querySelector('#native-keyboard-private');
    field.type = 'password';
    field.autocomplete = 'current-password';
    field.value = '';
    field.focus();
    return true;
  })()`);
  const privateField = await nativeKeyboardCall(this, { action: 'native_keyboard', tab, ref: native.privateField, text: 'x' });
  assert.equal(privateField.status, 'not_executed');

  await contents(this, tab, `document.querySelector('#native-keyboard-stale').remove(); true`);
  const stale = await nativeKeyboardCall(this, { action: 'native_keyboard', tab, ref: native.stale, text: 'x' });
  assert.equal(stale.status, 'not_executed');

  const foreign = await nativeKeyboardCall(this, { action: 'native_keyboard', tab: this.directB, ref: native.input, text: 'x' });
  assert.equal(foreign.status, 'not_executed');

  const unsupported: NativeKeyboardCommand[] = [
    { action: 'native_keyboard', tab, ref: native.input, key: 'Tab' },
    { action: 'native_keyboard', tab, ref: native.input, key: 'Escape' },
    { action: 'native_keyboard', tab, ref: native.input, key: 'Backspace' },
    { action: 'native_keyboard', tab, ref: native.input, key: 'Enter', modifiers: ['control'] },
    { action: 'native_keyboard', tab, ref: native.input, key: 'Enter', modifiers: ['shift', 'shift'] },
    { action: 'native_keyboard', tab, ref: native.input, text: 'x', key: 'Enter' },
    { action: 'native_keyboard', tab, ref: native.input, text: 'x', modifiers: ['shift'] },
  ];
  for (const command of unsupported) {
    const result = await nativeKeyboardCall(this, command);
    assert.equal(result.status, 'not_executed', JSON.stringify(command));
  }
});

Then('the native key events keep their field without changing tab B', async function (this: Fixture) {
  assert.ok(this.directBefore);
  const native = this.directNative;
  assert.ok(native);
  const after = await this.app.dump() as BrowserDump;
  assert.equal(after.keyboard, this.directBefore.keyboard);
  assert.equal(page(this, after, this.directA)?.focusEvents, page(this, this.directBefore, this.directA)?.focusEvents);
  assert.equal(page(this, after, this.directB)?.focusEvents, page(this, this.directBefore, this.directB)?.focusEvents);
  assert.equal(page(this, after, this.directA)?.inputBlocked, page(this, this.directBefore, this.directA)?.inputBlocked);
  assert.equal(page(this, after, this.directB)?.inputBlocked, page(this, this.directBefore, this.directB)?.inputBlocked);
  assert.equal(page(this, after, this.directA)?.hidden, true);
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB);
  assert.equal(await contents(this, this.directB, 'document.body.dataset.identity'), 'B');
});

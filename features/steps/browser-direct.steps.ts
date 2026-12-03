import assert from 'node:assert/strict';
import { Given, Then, When } from '@cucumber/cucumber';
import { browserAct, type BrowserCommand, type BrowserResult } from '../../runner/src/browser-direct.ts';
import type { ThreadbearWorld } from '../support/world.ts';
import { okValue, sleep, type Dump } from '../support/driver.ts';
import { sites } from '../support/web-runtime.ts';
import { pane } from '../support/pane.ts';
import { coloursIn, decodePng } from '../support/png.ts';

type FileChooserState = { event?: string; callback?: string; decision?: string; slot?: string };
type Page = { key: string; hidden: boolean; muted: boolean; loading: boolean; address: string; loads: number; focusEvents?: number; inputBlocked?: boolean; fileChooser?: FileChooserState; frame: [number, number, number, number] };
type BrowserDump = Dump & {
  keyboard?: string;
  panels?: { browser?: { tabs?: { id: string; title?: string }[] } };
  webPanels?: { pages: Page[] };
  webRuntime?: { engine: string };
};
type FileProbeResult = {
  status: 'verified' | 'refused' | 'failed';
  reason?: string;
  text?: boolean;
  bytes?: number;
  size?: number;
  staleRefused?: boolean;
  oldEmpty?: boolean;
  replacementEmpty?: boolean;
  otherInputEmpty?: boolean;
  sameDocument?: boolean;
};
type Snapshot = { elements: { ref: string; label: string; role?: string; enabled?: boolean; scrollable?: boolean; type?: string; multiple?: boolean }[] } & BrowserResult;
type LegacyKeyboardCommand = {
  action: 'native_keyboard';
  tab: string;
  ref: string;
  text?: string;
  key?: string;
  modifiers?: string[];
};

type NamedProfile = { id: string; label: string };
type PdfCaptureResult = {
  status: BrowserResult['status'];
  reason?: string;
  pdf?: { mimeType?: string; bytes?: number; pages?: number; data?: string };
  saved?: {
    status?: string;
    artifact?: { id?: string; mediaType?: string; bytes?: number; pages?: number };
  };
} & Record<string, unknown>;
type PageView = { width: number; height: number; ratio: number };
type FrameInventory = BrowserResult & {
  capability?: string;
  frames?: { frameRef: string; depth: number; text: string; roles: { role: string; name: string }[]; truncated: boolean }[];
  refused?: {
    crossOrigin: number; opaqueOrigin: number; invisible: number;
    closedShadow: number; unavailable: number; tooDeep: number; tooMany: number;
  };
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
  directPdf?: PdfCaptureResult;
  directMotionBefore?: boolean;
  directIsolated?: [string, string];
  directFileRef?: string;
  directFileResult?: BrowserResult;
  directFileProbe?: FileProbeResult;
  directZoom?: {
    first: string;
    second: string;
    shared: string;
    firstBefore: PageView;
    secondBefore: PageView;
    sharedBefore: PageView;
  };
  directNative?: {
    input: string;
    fill: string;
    editor: string;
    privateField: string;
    stale: string;
  };

  directHighlight?: { status: string; ref?: string; label?: string; expiresAt?: number };
  directFrameBefore?: PageView;
  directFrameAfter?: PageView;
  directFrames?: FrameInventory;
  directFrameRef?: string;
  directFrameStale?: BrowserResult;
  directProfiles?: NamedProfile[];
  directProfile?: NamedProfile;
  directNamed?: string;
  directNamedOld?: string;
  directNamedTitle?: string;
  directPaneBefore?: BrowserDump;
  directOtherThread?: string;
  directOtherTemp?: string;
  directUnknownStatus?: BrowserResult['status'];
  directUnknownBefore?: number;
  directOwned?: {
    status: string;
    staged: boolean;
    staging_empty?: boolean;
    reason?: string | null;
    gate?: string | null;
    bytes?: number;
    mode?: number;
    text?: string;
  };
  directTypedDownload?: {
    id?: string;
    state?: string;
    artifact?: string;
    bytes?: number;
    mediaType?: string;
  };
  directTypedArtifact?: string;
};
const pages = (d: Dump) => (d as BrowserDump).webPanels?.pages ?? [];
const key = (world: Fixture, id: string) => `browser:${world.directThread}:${id}`;
const page = (world: Fixture, d: Dump, id: string) => pages(d).find(p => p.key === key(world, id));

async function callIn(world: Fixture, thread: string, command: BrowserCommand): Promise<BrowserResult> {
  return JSON.parse(okValue(await world.app.do({
    cmd: 'mock', method: 'browserDirect', params: { threadId: thread, command },
  }))) as BrowserResult;
}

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

async function contents(world: Fixture, id: string, js: string) {
  return contentsIn(world, world.directThread, id, js);
}

async function contentsIn(world: Fixture, thread: string, id: string, js: string) {
  return (JSON.parse(okValue(await world.app.do({
    cmd: 'webPanel', do: 'eval', key: `browser:${thread}:${id}`, js,
  }))) as { value: unknown }).value;
}

async function pageView(world: Fixture, tab: string): Promise<PageView> {
  const view = await contents(world, tab,
    '({ width: innerWidth, height: innerHeight, ratio: devicePixelRatio })') as PageView;
  assert.ok(Number.isFinite(view?.width) && view.width > 0
    && Number.isFinite(view.height) && view.height > 0
    && Number.isFinite(view.ratio) && view.ratio > 0,
    `tab ${tab} has no measurable viewport: ${JSON.stringify(view)}`);
  return view;
}

async function addFixtureFileInput(world: Fixture, tab: string, thread = world.directThread) {
  await contentsIn(world, thread, tab, `(() => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.setAttribute('aria-label', 'Fixture file');
    input.dataset.fixturePhase = 'armed';
    input.addEventListener('click', event => {
      input.dataset.fixtureActivation = [event.isTrusted, navigator.userActivation.isActive].join(':');
      input.dataset.fixturePhase = 'clicked';
    });
    input.addEventListener('cancel', () => {
      input.dataset.fixtureCancel = 'yes';
      input.dataset.fixturePhase = 'cancelled';
    });
    input.addEventListener('change', () => {
      input.dataset.fixturePhase = 'chosen';
    });
    Object.assign(input.style, {position: 'absolute', top: '60px', left: '50px', zIndex: '4'});
    document.body.prepend(input);
    return true;
  })()`);
}

async function fixtureFileTarget(world: Fixture, tab: string): Promise<{ ref: string }> {
  const observed = await done(world, { action: 'observe', tab }) as Snapshot;
  const target = observed.elements.find(element => element.label === 'Fixture file');
  assert.ok(target, 'the file input is metadata-only in the snapshot');
  assert.deepEqual(target, { ref: target.ref, label: 'Fixture file', click: false, fill: false, type: 'file', multiple: true });
  assert.doesNotMatch(JSON.stringify(observed), /fixture\.txt|threadbear-file-staging/);
  return target;
}

async function fixtureFileState(world: Fixture, tab: string) {
  return await contents(world, tab, `(() => {
    const input = document.querySelector('input[type=file]');
    return input ? {
      activation: input.dataset.fixtureActivation ?? null,
      cancel: input.dataset.fixtureCancel ?? null,
      phase: input.dataset.fixturePhase ?? null,
    } : null;
  })()`);
}

async function fileChooserState(world: Fixture, tab: string) {
  const dump = await world.app.dump() as BrowserDump;
  return page(world, dump, tab)?.fileChooser ?? null;
}

async function fileProbe(world: Fixture, tab: string, thread = world.directThread) {
  return JSON.parse(okValue(await world.app.do({
    cmd: 'webPanel',
    do: 'file-probe',
    key: `browser:${thread}:${tab}`,
    conversation: world.directThread,
    fixtureToken: sites().authToken,
  }))) as FileProbeResult;
}

async function probeFiles(world: Fixture, thread: string, tab: string, label: string) {
  return await contentsIn(world, thread, tab,
    `document.querySelector('input[type=file][aria-label=${JSON.stringify(label)}]')?.files?.length ?? -1`);
}

async function showFixtureTab(world: Fixture, tab: string, title: string) {
  await contents(world, tab, `document.title = ${JSON.stringify(title)}; true`);
  await world.until(`the fixture Browser tab titled ${title}`, d =>
    ((d as Dump & { panels?: { browser?: { tabs?: { title?: string }[] } } }).panels?.browser?.tabs ?? [])
      .some(entry => entry.title === title));
  await world.app.do({ cmd: 'click', tipPrefix: `Show Browser tab ${title}` });
  await world.until(`the fixture Browser tab ${title} visible`, d => page(world, d, tab)?.hidden === false);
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
  // These specs exercise agent control. Create the fixture tab through the
  // agent route, then show that existing tab through the ordinary UI entry
  // point. A UI-created normal tab is deliberately private from the agent.
  const opened = await done(world, { action: 'open', url });
  const id = String(opened.tab);
  await world.until(`agent embedded tab at ${url}`, d => {
    const current = page(world, d, id);
    return current?.address === url && current.hidden && !current.loading ? d : undefined;
  }, 25000);
  const titled = await world.until(`agent embedded tab ${id} titled`, d => {
    const entry = (d as BrowserDump).panels?.browser?.tabs?.find(tab => tab.id === id);
    return entry?.title ? d : undefined;
  }, 25000) as BrowserDump;
  const title = titled.panels?.browser?.tabs?.find(tab => tab.id === id)?.title;
  assert.ok(title, `the agent tab ${id} is listed for showing`);
  await world.app.do({ cmd: 'click', tipPrefix: `Show Browser tab ${title}` });
  return world.until(`visible embedded tab at ${url}`, d =>
    pages(d).find(p => p.key === key(world, id) &&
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

When('the agent highlights a public control by its latest reference in hidden tab A', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  const snapshot = await done(this, { action: 'snapshot', tab: this.directA }) as Snapshot;
  assert.equal(snapshot.elements.some(element => element.label === 'Private test field'), false);
  const target = snapshot.elements.find(element => element.label === 'Count one click');
  assert.ok(target);
  this.directRef = target.ref;
  const highlighted = await done(this, { action: 'highlight', tab: this.directA, ref: target.ref });
  assert.equal(highlighted.ref, target.ref);
  assert.equal(highlighted.label, 'Count one click');
  assert.equal((highlighted as Record<string, unknown>).id, undefined);
  assert.equal((highlighted as Record<string, unknown>).rect, undefined);
  this.directHighlight = highlighted as Fixture['directHighlight'];
  const host = await contents(this, this.directA, `(() => {
    const host = document.querySelector('[data-threadbear-highlight]');
    return host ? { pointerEvents: getComputedStyle(host).pointerEvents } : null;
  })()`) as { pointerEvents?: string } | null;
  assert.equal(host?.pointerEvents, 'none');
});

Then('the outline is bounded and clears on replacement or expiry', async function (this: Fixture) {
  assert.ok(this.directHighlight);
  const now = Date.now();
  assert.ok((this.directHighlight.expiresAt ?? 0) > now);
  assert.ok((this.directHighlight.expiresAt ?? 0) - now <= 5_000);
  await this.app.do({ cmd: 'resize', w: 1_100, h: 720 });
  assert.equal(await contents(this, this.directA,
    `document.querySelectorAll('[data-threadbear-highlight]').length`), 1);
  let present = true;
  for (let attempt = 0; attempt < 20 && present; attempt++) {
    await sleep(300);
    present = await contents(this, this.directA,
      `document.querySelector('[data-threadbear-highlight]') !== null`) as boolean;
  }
  assert.equal(present, false);

  await done(this, { action: 'highlight', tab: this.directA, ref: this.directRef });
  await done(this, { action: 'highlight', tab: this.directA, ref: this.directRef });
  assert.equal(await contents(this, this.directA, `document.querySelectorAll('[data-threadbear-highlight]').length`), 1);
  const cleared = await done(this, { action: 'clear_highlights', tab: this.directA });
  assert.equal(cleared.cleared, 1);
  assert.equal(await contents(this, this.directA, `document.querySelector('[data-threadbear-highlight]') !== null`), false);
});

Then('a stale or private reference cannot be outlined', async function (this: Fixture) {
  const stale = await call(this, { action: 'highlight', tab: this.directA, ref: 'dead-beef:0' });
  assert.equal(stale.status, 'not_executed');
  const wrongTab = await call(this, { action: 'highlight', tab: this.directB, ref: this.directRef });
  assert.equal(wrongTab.status, 'not_executed');
  const privateHint = await call(this, { action: 'highlight', tab: this.directA, ref: 'feed-face:1' });
  assert.equal(privateHint.status, 'not_executed');
});

Then('a page-created closed root cannot be mistaken for the agent outline', async function (this: Fixture) {
  await contents(this, this.directA, `(() => {
    const host = document.createElement('div');
    host.id = 'spoofed-closed-root';
    host.setAttribute('data-threadbear-highlight', '');
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = '<input type="password" value="spoofed">';
    document.body.append(host);
    return true;
  })()`);
  const blocked = await call(this, { action: 'highlight', tab: this.directA, ref: this.directRef });
  assert.equal(blocked.status, 'not_executed');
  await contents(this, this.directA, `(() => {
    document.getElementById('spoofed-closed-root')?.remove();
    return true;
  })()`);
  const restored = await done(this, { action: 'highlight', tab: this.directA, ref: this.directRef });
  assert.equal(restored.ref, this.directRef);
  await done(this, { action: 'clear_highlights', tab: this.directA });
});

When('the agent observes same-origin, cross-origin and hidden child frames in hidden tab A', async function (this: Fixture) {
  const tab = this.directA;
  this.directFrameBefore = await pageView(this, this.directB);
  const same = new URL('second', sites().home).href;
  const cross = new URL('video', sites().other).href;
  const hidden = new URL('second?hidden=1', sites().home).href;
  await contents(this, tab, `(() => {
    document.body.replaceChildren();
    const make = (id, src, display) => {
      const frame = document.createElement('iframe');
      frame.id = id;
      frame.src = src;
      frame.style.width = '320px';
      frame.style.height = '180px';
      frame.style.border = '0';
      if (display) frame.style.display = display;
      document.body.append(frame);
      return frame;
    };
    make('admitted', ${JSON.stringify(same)});
    make('foreign', ${JSON.stringify(cross)});
    make('hidden', ${JSON.stringify(hidden)}, 'none');
    return true;
  })()`);
  await sleep(1200);
  await contents(this, tab, `(() => {
    const childDocument = document.getElementById('admitted').contentWindow.document;
    const input = childDocument.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.setAttribute('aria-label', 'Child file must stay metadata-free');
    childDocument.body.append(input);
    return true;
  })()`);
  await sleep(100);
  this.directFrames = await done(this, {
    action: 'inspect_elements', tab, options: { operation: 'frames' },
  }) as FrameInventory;
  const admitted = this.directFrames.frames?.[0];
  assert.ok(admitted?.frameRef, `no admitted child frame was returned: ${JSON.stringify(this.directFrames).slice(0, 400)}`);
  this.directFrameRef = admitted.frameRef;
  await contents(this, tab, `(() => {
    const frame = document.getElementById('admitted');
    frame.contentWindow.location.reload();
    return true;
  })()`);
  await sleep(1200);
  this.directFrameStale = await call(this, {
    action: 'inspect_elements', tab,
    options: { operation: 'tree', frameRef: admitted.frameRef, depth: 1 },
  });
  this.directFrameAfter = await pageView(this, this.directB);
});

Then('only the admitted child frame is reported and tab B is unchanged', async function (this: Fixture) {
  const inventory = this.directFrames;
  assert.ok(inventory, 'the child frame observation did not run');
  assert.equal(inventory.frames?.length, 1, JSON.stringify(inventory).slice(0, 500));
  assert.match(String(inventory.frames?.[0]?.text), /second page/i);
  assert.equal(inventory.capability, 'same-origin-local');
  assert.ok((inventory.refused?.invisible ?? 0) >= 1, 'the display:none child frame was not refused');
  assert.doesNotMatch(JSON.stringify(inventory), /A video on another site|127\.0\.0\.1|localhost|Child file|"type":"file"|"ref"/);
  assert.equal(this.directFrameStale?.status, 'not_executed',
    `a same-URL child replacement kept its old reference: ${JSON.stringify(this.directFrameStale)}`);
  assert.deepEqual(this.directFrameAfter, this.directFrameBefore,
    'child frame observation changed the visible tab');
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB);
});

When('the agent compares a basic snapshot and semantic observation of an open shadow root in hidden tab A', async function (this: Fixture) {
  const tab = this.directA;
  this.directFrameBefore = await pageView(this, this.directB);
  await contents(this, tab, `(() => {
    const host = document.createElement('div');
    host.id = 'public-fixture-component';
    const root = host.attachShadow({ mode: 'open' });
    const button = document.createElement('button');
    button.textContent = 'Shadow fixture control';
    root.append(button);
    document.body.prepend(host);
    return true;
  })()`);
  const basic = await done(this, { action: 'snapshot', tab }) as Snapshot;
  assert.doesNotMatch(JSON.stringify(basic), /Shadow fixture control/);
  const semantic = await done(this, { action: 'observe', tab }) as Snapshot;
  const button = semantic.elements.find(element => element.label === 'Shadow fixture control');
  assert.ok(button?.ref);
  assert.equal(button.role, 'button');
  this.directRef = button.ref;
});

Then('semantic observation exposes only the live public shadow reference and tab B is unchanged', async function (this: Fixture) {
  const tab = this.directA;
  const ref = this.directRef;
  const ordinary = await call(this, {
    action: 'inspect_elements', tab, options: { operation: 'locate', role: 'button', name: 'Shadow fixture control' },
  });
  assert.equal(ordinary.status, 'not_executed');
  assert.match(String(ordinary.reason), /No admitted element matched/);
  const found = await done(this, {
    action: 'inspect_elements', tab,
    options: { operation: 'locate', role: 'button', name: 'Shadow fixture control', openShadow: true },
  });
  assert.equal(found.ref, ref);
  await contents(this, tab, `(() => {
    const root = document.querySelector('#public-fixture-component').shadowRoot;
    root.replaceChildren(root.querySelector('button').cloneNode(true));
    return true;
  })()`);
  const stale = await call(this, {
    action: 'inspect_elements', tab, options: { operation: 'get', ref, what: 'name', openShadow: true },
  });
  assert.equal(stale.status, 'not_executed');
  assert.notEqual(stale.reason, 'The app did not reply.');
  assert.deepEqual(await pageView(this, this.directB), this.directFrameBefore);
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB);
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

When('the agent opens two temporary same-origin tabs and zooms the first', async function (this: Fixture) {
  const originalAddress = page(this, await this.app.dump(), this.directB)?.address;
  assert.ok(originalAddress, 'tab B has no HTTP address for the same-origin fixture');
  const openTemporary = async () => {
    const made = await done(this, { action: 'open', url: originalAddress, isolated: true });
    const tab = String(made.tab);
    await this.until(`temporary same-origin page ${tab} ready`, d => {
      const current = page(this, d, tab);
      return current?.hidden === true && current.address === originalAddress && !current.loading;
    });
    return tab;
  };
  const first = await openTemporary();
  const second = await openTemporary();
  await showFixtureTab(this, first, 'Temporary zoom one');
  await showFixtureTab(this, second, 'Temporary zoom two');
  await showFixtureTab(this, this.directB, 'Shared zoom tab');
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB,
    'showing the temporary tabs left a different tab displayed');

  const firstBefore = await pageView(this, first);
  const secondBefore = await pageView(this, second);
  const sharedBefore = await pageView(this, this.directB);

  const sharedRefused = await call(this, {
    action: 'environment', tab: this.directB, setting: { setting: 'zoom', factor: 2 },
  });
  assert.equal(sharedRefused.status, 'not_executed',
    `a shared-context zoom was not refused: ${JSON.stringify(sharedRefused)}`);
  assert.match(String(sharedRefused.reason), /isolated Browser profile/);
  assert.deepEqual(await pageView(this, this.directB), sharedBefore,
    'a refused shared-context zoom changed tab B');

  await done(this, { action: 'environment', tab: first, setting: { setting: 'zoom', factor: 2 } });
  await sleep(120);
  const firstAfter = await pageView(this, first);
  const secondAfter = await pageView(this, second);
  assert.ok(firstAfter.width < firstBefore.width,
    `zoom 2 did not narrow the temporary page: ${firstBefore.width} -> ${firstAfter.width}`);
  assert.ok(Math.abs(firstAfter.width - firstBefore.width / 2) <= 2,
    `zoom 2 expected about half of ${firstBefore.width}px, got ${firstAfter.width}px`);
  assert.ok(firstAfter.ratio > secondAfter.ratio,
    `zoomed device pixel ratio ${firstAfter.ratio} did not exceed its sibling ${secondAfter.ratio}`);
  assert.deepEqual(secondAfter, secondBefore,
    'zooming the first temporary tab changed the second same-origin temporary tab');
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB,
    'the zoom command moved the displayed tab');

  this.directZoom = {
    first, second, shared: this.directB, firstBefore, secondBefore, sharedBefore,
  };
});

Then('only the zoomed temporary tab changes and the shared tab refuses', async function (this: Fixture) {
  const zoom = this.directZoom;
  assert.ok(zoom, 'the temporary zoom fixture did not start');
  const widths: number[] = [];
  for (const [w, h] of [[1210, 710], [1510, 910]] as const) {
    await this.app.do({ cmd: 'resize', w, h });
    await sleep(180);
    const first = await pageView(this, zoom.first);
    const second = await pageView(this, zoom.second);
    const shared = await pageView(this, zoom.shared);
    assert.ok(first.width > 0 && second.width > 0,
      `temporary tabs had no viewport at ${w}x${h}: ${first.width}/${second.width}`);
    assert.ok(Math.abs(first.width - second.width / 2) <= 2,
      `same-origin temporary tabs at ${w}x${h}: first ${first.width}, second ${second.width}; expected the first at half`);
    assert.ok(first.ratio > second.ratio,
      `same-origin temporary tabs at ${w}x${h}: ratios ${first.ratio}/${second.ratio}`);
    assert.equal(shared.ratio, zoom.sharedBefore.ratio,
      `shared tab B changed zoom at ${w}x${h}: ${zoom.sharedBefore.ratio} -> ${shared.ratio}`);
    widths.push(shared.width);
    assert.equal((await done(this, { action: 'list' })).visibleTab, zoom.shared,
      `pane resize at ${w}x${h} moved the displayed tab`);
  }
  assert.notEqual(widths[0], widths[1],
    `the two pane widths produced the same visible viewport: ${widths.join(' and ')}`);

  await done(this, { action: 'environment', tab: zoom.first, setting: { setting: 'reset_zoom' } });
  await sleep(120);
  const resetFirst = await pageView(this, zoom.first);
  const secondNow = await pageView(this, zoom.second);
  assert.ok(Math.abs(resetFirst.width - secondNow.width) <= 2,
    `reset zoom did not restore the temporary page: ${resetFirst.width} vs ${secondNow.width}`);
  assert.ok(Math.abs(resetFirst.ratio - secondNow.ratio) <= 0.2,
    `reset zoom ratios differ: ${resetFirst.ratio} vs ${secondNow.ratio}`);
  assert.equal((await done(this, { action: 'list' })).visibleTab, zoom.shared,
    'reset zoom moved the displayed tab');
});

Then('a same-origin page in a named profile refuses page zoom', async function (this: Fixture) {
  const originalAddress = page(this, await this.app.dump(), this.directB)?.address;
  assert.ok(originalAddress, 'tab B has no HTTP address for the named profile fixture');
  await showFixtureTab(this, this.directB, 'Shared zoom tab');
  const madeProfile = await done(this, { action: 'create_profile', label: 'Zoom notes' }) as CreatedProfileResult;
  const profileId = madeProfile.profile?.id;
  assert.ok(profileId, `the named profile was not created: ${JSON.stringify(madeProfile)}`);
  const namedOpen = await done(this, {
    action: 'open', url: originalAddress, profileId,
  });
  const named = String(namedOpen.tab);
  await this.until('named same-origin page ready for the zoom refusal', d => {
    const current = page(this, d, named);
    return current?.hidden === true && current.address === originalAddress && !current.loading;
  });
  await showFixtureTab(this, named, 'Named zoom three');
  await showFixtureTab(this, this.directB, 'Shared zoom tab');
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB,
    'showing the named tab left a different tab displayed');
  const namedBefore = await pageView(this, named);
  const namedRefused = await call(this, {
    action: 'environment', tab: named, setting: { setting: 'zoom', factor: 2 },
  });
  assert.equal(namedRefused.status, 'not_executed',
    `a named-context zoom was not refused: ${JSON.stringify(namedRefused)}`);
  assert.match(String(namedRefused.reason), /isolated Browser profile/);
  assert.deepEqual(await pageView(this, named), namedBefore,
    'a refused named-context zoom changed the named tab');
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

When('the agent captures the hidden safe tab as a PDF', async function (this: Fixture) {
  await this.app.do({ cmd: 'click', tipPrefix: 'Show Browser tab Panel home' });
  await this.until('safe tab B is hidden while A is visible', d =>
    page(this, d, this.directA)?.hidden === false && page(this, d, this.directB)?.hidden === true);
  await contents(this, this.directB, `(() => {
    document.body.replaceChildren();
    document.body.style.margin = '0';
    for (const color of ['#e8e8e8', '#d0d0d0', '#b8b8b8']) {
      const block = document.createElement('div');
      Object.assign(block.style, { height: '800px', background: color });
      document.body.append(block);
    }
    return document.body.children.length;
  })()`);
  const capture = { action: 'capture_pdf', tab: this.directB, save: true } as unknown as BrowserCommand;
  this.directPdf = await done(this, capture) as unknown as PdfCaptureResult;
});

Then('the hidden page produces a bounded PDF for the conversation', function (this: Fixture) {
  const result = this.directPdf;
  assert.ok(result);
  assert.equal(result.status, 'done');
  // The isolated app fixture ends at the desktop's private RPC interface.
  // The live Runner fixture exercises the two tools and their artifact store.
  if (!process.env.TB_RUNNER_HOME && result.pdf) {
    const pdf = result.pdf;
    assert.ok(pdf?.data);
    assert.equal(pdf.mimeType, 'application/pdf');
    const bytes = Buffer.from(pdf.data, 'base64');
    assert.equal(bytes.length, pdf.bytes);
    assert.ok(bytes.length <= 16 * 1024 * 1024);
    assert.equal(bytes.subarray(0, 5).toString('ascii'), '%PDF-');
    assert.ok(bytes.subarray(-1024).toString('ascii').trimEnd().endsWith('%%EOF'));
    assert.ok((pdf.pages ?? 0) >= 1);
    assert.deepEqual(Object.keys(pdf).sort(), ['bytes', 'data', 'mimeType', 'pages']);
    return;
  }
  assert.equal(result.pdf, undefined, 'PDF bytes must not be returned to the caller');
  if (!process.env.TB_RUNNER_HOME) {
    // The mock Runner has no private artifact store. Reaching retention still
    // requires a well-formed PDF; the real Runner verifies the written bytes.
    assert.deepEqual(result.saved, {
      status: 'not_saved', reason: 'Saving Browser PDFs is unavailable.',
    });
    return;
  }
  assert.equal(result.saved?.status, 'saved', JSON.stringify(result).slice(0, 400));
  const artifact = result.saved?.artifact;
  assert.ok(artifact);
  assert.equal(artifact.mediaType, 'application/pdf');
  assert.ok((artifact.bytes ?? 0) > 0, `saved PDF was ${artifact.bytes} bytes`);
  assert.ok((artifact.pages ?? 0) >= 1, `saved PDF had ${artifact.pages} pages`);
  const text = JSON.stringify(result);
  assert.doesNotMatch(text, /\/Users\/|file:\/\/|"path"|"staging"|"data"/);
});

Then('the tab with protected values cannot be captured as a PDF', async function (this: Fixture) {
  const capture = { action: 'capture_pdf', tab: this.directA, save: true } as unknown as BrowserCommand;
  const refused = await call(this, capture) as unknown as PdfCaptureResult;
  assert.equal(refused.status, 'not_executed');
  assert.equal(refused.pdf, undefined);
  assert.equal(refused.saved, undefined);
});

Then('the hidden capture leaves the visible tab and page unchanged', async function (this: Fixture) {
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directA);
  assert.equal(await contents(this, this.directB, 'document.body.children.length'), 3);
  assert.equal(page(this, await this.app.dump() as BrowserDump, this.directB)?.hidden, true);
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

When('the agent inserts committed text into a ref in hidden tab A while focus moves', async function (this: Fixture) {
  this.directBefore = await this.app.dump() as BrowserDump;
  const tab = this.directA;
  await contents(this, tab, `(() => {
    const make = (id, label, top) => {
      const element = document.createElement('input');
      element.id = id;
      element.type = 'text';
      element.placeholder = label;
      element.setAttribute('aria-label', label);
      element.style.cssText = 'position:absolute;left:20px;top:' + top + ';z-index:5';
      return element;
    };
    const input = make('insert-text-input', 'Insert text input', '220px');
    const fill = make('insert-text-fill', 'Insert text fill', '250px');
    const other = make('insert-text-other', 'Insert text other', '280px');
    const privateField = make('insert-text-private', 'Insert text private', '340px');
    const stale = make('insert-text-stale', 'Insert text stale', '370px');
    const editor = document.createElement('div');
    editor.id = 'insert-text-editor';
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('aria-label', 'Insert text editor');
    editor.textContent = 'editable-fixture-content';
    editor.style.cssText = 'position:absolute;left:20px;top:310px;min-width:140px;min-height:40px;z-index:5';
    for (const [element, prefix] of [[input, 'input'], [other, 'other'], [editor, 'editor']]) {
      element.addEventListener('keydown', e => {
        document.body.dataset[prefix + 'KeyTrusted'] = String(e.isTrusted);
        document.body.dataset[prefix + 'Key'] = e.key;
      });
      element.addEventListener('beforeinput', e => {
        document.body.dataset[prefix + 'BeforeTrusted'] = String(e.isTrusted);
        document.body.dataset[prefix + 'BeforeType'] = e.inputType;
        document.body.dataset[prefix + 'BeforeData'] = String(e.data ?? '');
        if (prefix === 'input' && document.body.dataset.focusRace === '1') {
          document.body.dataset.focusRace = '0';
          other.focus();
        }
      });
      element.addEventListener('input', e => {
        document.body.dataset[prefix + 'InputTrusted'] = String(e.isTrusted);
        document.body.dataset[prefix + 'Value'] = element.value ?? element.textContent ?? '';
      });
    }
    input.addEventListener('beforeinput', e => {
      if (document.body.dataset.cancelInsert === '1') {
        document.body.dataset.cancelInsert = '0';
        e.preventDefault();
      }
    });
    document.body.append(input, fill, other, editor, privateField, stale);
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
  const refs: NonNullable<Fixture['directNative']> = {
    input: byLabel('Insert text input'),
    fill: byLabel('Insert text fill'),
    editor: byLabel('Insert text editor'),
    privateField: byLabel('Insert text private'),
    stale: byLabel('Insert text stale'),
  };
  this.directNative = refs;
  const editorText = await call(this, {
    action: 'inspect_elements', tab, options: { operation: 'get', ref: refs.editor, what: 'text' },
  });
  assert.equal(editorText.status, 'not_executed');

  // The existing ordinary form action still sets exactly its ref.
  await done(this, { action: 'fill', tab, ref: refs.fill, text: 'filled by fill' });
  assert.equal(await contents(this, tab, 'document.querySelector("#insert-text-fill").value'), 'filled by fill');

  await contents(this, tab, `(() => {
    const field = document.querySelector('#insert-text-input');
    field.value = 'abc';
    field.focus();
    field.setSelectionRange(1, 3);
    return true;
  })()`);
  await done(this, { action: 'insert_text', tab, ref: refs.input, text: 'é' });
  assert.equal(await contents(this, tab, 'document.querySelector("#insert-text-input").value'), 'aé');
  assert.deepEqual(await contents(this, tab, `(() => {
    const field = document.querySelector('#insert-text-input');
    return [field.selectionStart, field.selectionEnd];
  })()`), [2, 2]);
  assert.equal(await contents(this, tab, 'document.activeElement?.id'), 'insert-text-input');
  assert.equal(await contents(this, tab, 'document.body.hasAttribute("data-input-key")'), false);
  assert.equal(await contents(this, tab, 'document.body.dataset.inputBeforeTrusted'), 'false');
  assert.equal(await contents(this, tab, 'document.body.dataset.inputBeforeType'), 'insertText');
  assert.equal(await contents(this, tab, 'document.body.dataset.inputInputTrusted'), 'false');
  assert.equal(await contents(this, tab, 'document.querySelector("#insert-text-other").value'), '');

  await contents(this, tab, `(() => {
    const editor = document.querySelector('#insert-text-editor');
    editor.textContent = 'cX';
    editor.focus();
    const selection = window.getSelection();
    const range = document.createRange();
    range.setStart(editor.firstChild, 1);
    range.setEnd(editor.firstChild, 2);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
  })()`);
  await done(this, { action: 'insert_text', tab, ref: refs.editor, text: 'd' });
  assert.equal(await contents(this, tab, 'document.querySelector("#insert-text-editor").textContent'), 'cd');
  assert.equal(await contents(this, tab, 'document.body.hasAttribute("data-editor-key")'), false);
  assert.equal(await contents(this, tab, 'document.body.dataset.editorBeforeTrusted'), 'false');
  assert.equal(await contents(this, tab, 'document.body.dataset.editorInputTrusted'), 'false');

  // A focus change after preparation refuses before writing, not after.
  await contents(this, tab, `document.querySelector('#insert-text-other').focus(); true`);
  const moved = await call(this, { action: 'insert_text', tab, ref: refs.input, text: 'moved' });
  assert.equal(moved.status, 'not_executed');
  assert.equal(await contents(this, tab, 'document.querySelector("#insert-text-input").value'), 'aé');
  assert.equal(await contents(this, tab, 'document.querySelector("#insert-text-other").value'), '');
  assert.equal(await contents(this, tab, 'document.activeElement?.id'), 'insert-text-other');

  // The page's own beforeinput handler moves focus between the check and the
  // write. The exact ref is rechecked in the same task, so the second field
  // never receives the text and the first field is unchanged.
  await contents(this, tab, `document.body.dataset.focusRace='1'; document.querySelector('#insert-text-input').focus(); true`);
  const raced = await call(this, { action: 'insert_text', tab, ref: refs.input, text: 'raced' });
  assert.equal(raced.status, 'not_executed');
  assert.equal(await contents(this, tab, 'document.querySelector("#insert-text-input").value'), 'aé');
  assert.equal(await contents(this, tab, 'document.querySelector("#insert-text-other").value'), '');
  assert.equal(await contents(this, tab, 'document.activeElement?.id'), 'insert-text-other');
  assert.equal(await contents(this, tab, 'document.body.hasAttribute("data-other-key")'), false);

  // A cancelable beforeinput stops the write before it starts.
  await contents(this, tab, `document.body.dataset.cancelInsert='1'; document.querySelector('#insert-text-input').focus(); true`);
  const canceled = await call(this, { action: 'insert_text', tab, ref: refs.input, text: 'canceled' });
  assert.equal(canceled.status, 'not_executed');
  assert.equal(await contents(this, tab, 'document.querySelector("#insert-text-input").value'), 'aé');
  assert.equal(await contents(this, tab, 'document.activeElement?.id'), 'insert-text-input');

  await contents(this, tab, `(() => {
    const field = document.querySelector('#insert-text-private');
    field.type = 'password';
    field.autocomplete = 'current-password';
    field.value = '';
    field.focus();
    return true;
  })()`);
  const privateField = await call(this, { action: 'insert_text', tab, ref: refs.privateField, text: 'x' });
  assert.equal(privateField.status, 'not_executed');
  assert.equal(await contents(this, tab, 'document.querySelector("#insert-text-private").value'), '');

  await contents(this, tab, `document.querySelector('#insert-text-stale').remove(); true`);
  const stale = await call(this, { action: 'insert_text', tab, ref: refs.stale, text: 'x' });
  assert.equal(stale.status, 'not_executed');

  const foreign = await call(this, { action: 'insert_text', tab: this.directB, ref: refs.input, text: 'x' });
  assert.equal(foreign.status, 'not_executed');

  // The old native_keyboard action is absent from the typed schema, so every
  // key or text request through it fails before any page dispatch.
  const legacy: LegacyKeyboardCommand[] = [
    { action: 'native_keyboard', tab, ref: refs.input, text: 'x' },
    { action: 'native_keyboard', tab, ref: refs.input, key: 'Enter' },
    { action: 'native_keyboard', tab, ref: refs.input, key: 'Tab' },
    { action: 'native_keyboard', tab, ref: refs.input, key: 'Escape' },
    { action: 'native_keyboard', tab, ref: refs.input, key: 'Enter', modifiers: ['shift'] },
  ];
  for (const command of legacy) {
    assert.equal(browserAct.safeParse(command).success, false, JSON.stringify(command));
  }
  assert.equal(await contents(this, tab, 'document.body.hasAttribute("data-input-key")'), false);
  assert.equal(await contents(this, tab, 'document.body.hasAttribute("data-other-key")'), false);
});

Then('only the referenced field changes and no other field receives the text', async function (this: Fixture) {
  assert.ok(this.directBefore);
  const refs = this.directNative;
  assert.ok(refs);
  const after = await this.app.dump() as BrowserDump;
  assert.equal(after.keyboard, this.directBefore.keyboard);
  assert.equal(page(this, after, this.directA)?.focusEvents, page(this, this.directBefore, this.directA)?.focusEvents);
  assert.equal(page(this, after, this.directB)?.focusEvents, page(this, this.directBefore, this.directB)?.focusEvents);
  assert.equal(page(this, after, this.directA)?.inputBlocked, page(this, this.directBefore, this.directA)?.inputBlocked);
  assert.equal(page(this, after, this.directB)?.inputBlocked, page(this, this.directBefore, this.directB)?.inputBlocked);
  assert.equal(page(this, after, this.directA)?.hidden, true);
  assert.equal((await done(this, { action: 'list' })).visibleTab, this.directB);
  assert.equal(await contents(this, this.directB, 'document.body.dataset.identity'), 'B');
  assert.equal(await contents(this, this.directB, 'document.querySelector("#insert-text-other")'), null);
});


// ---------------------------------------------------------------- named profiles

type ProfilesResult = BrowserResult & { profiles?: NamedProfile[] };
type CreatedProfileResult = BrowserResult & { profile?: NamedProfile };

function namedProfile(world: Fixture): NamedProfile {
  assert.ok(world.directProfile, 'a named Browser profile was not created');
  return world.directProfile!;
}

async function waitForPage(world: Fixture, id: string, address: string): Promise<void> {
  const url = new URL(address).href;
  await world.until(`embedded tab ${id} at ${url}`, d => {
    const at = page(world, d, id);
    return at?.address === url && !at.loading ? d : undefined;
  }, 25000);
}

async function namedSiteData(world: Fixture, id: string) {
  return (await contents(world, id, `({
    cookie: document.cookie,
    value: localStorage.getItem('named-key'),
  })`)) as { cookie: string; value: string | null };
}

When('the agent reads Browser profiles for this thread', async function (this: Fixture) {
  this.directPaneBefore = await this.app.dump() as BrowserDump;
  const result = await done(this, { action: 'profiles' }) as ProfilesResult;
  this.directProfiles = result.profiles ?? [];
  assert.equal(result.status, 'done', JSON.stringify(result).slice(0, 320));
});

Then('no named Browser profiles are listed', async function (this: Fixture) {
  assert.deepEqual(this.directProfiles, []);
});

Then('the Browser profiles list {string}', async function (this: Fixture, label: string) {
  const result = await done(this, { action: 'profiles' }) as ProfilesResult;
  assert.ok(result.profiles?.some(profile => profile.label === label && profile.id.length > 0), JSON.stringify(result));
});

When('the agent creates a named Browser profile {string}', async function (this: Fixture, label: string) {
  this.directPaneBefore = await this.app.dump() as BrowserDump;
  const result = await done(this, { action: 'create_profile', label }) as CreatedProfileResult;
  const profile = result.profile;
  assert.ok(profile && profile.id.length > 0);
  assert.equal(profile.label, label);
  this.directProfile = profile;
  this.directProfiles = [profile];
});

When('the agent opens a named Browser tab in {string}', async function (this: Fixture, label: string) {
  const profile = namedProfile(this);
  assert.equal(profile.label, label);
  this.directPaneBefore = await this.app.dump() as BrowserDump;
  const address = new URL(sites().home).href;
  const result = await done(this, { action: 'open', url: address, profileId: profile.id });
  const id = String(result.tab);
  assert.equal(typeof result.tab, 'string');
  this.directNamed = id;
  await waitForPage(this, id, address);
});

Then('the named Browser tab is separate and hidden', async function (this: Fixture) {
  const id = this.directNamed;
  assert.ok(id);
  assert.notEqual(id, this.directA);
  assert.notEqual(id, this.directB);
  const listed = await done(this, { action: 'list' });
  assert.equal(listed.visibleTab, this.directB);
  assert.ok((listed.tabs as { id: string }[]).some(tab => tab.id === id));
  assert.equal(page(this, await this.app.dump(), id)?.hidden, true);
});

Then('the displayed Browser pane is unchanged', async function (this: Fixture) {
  const before = this.directPaneBefore;
  assert.ok(before);
  assert.deepEqual(pane(await this.app.dump()), pane(before));
});

Then('the displayed Browser pane changed only by adding the background tab', async function (this: Fixture) {
  type WithTabs = NonNullable<ReturnType<typeof pane>> & { tabs?: { id: string; selected: boolean }[] };
  const before = this.directPaneBefore;
  assert.ok(before);
  const after = pane(await this.app.dump()) as WithTabs | undefined;
  assert.ok(after?.tabs);
  assert.ok(after.tabs.some(tab => tab.id === this.directNamed && !tab.selected));
  const tabs = after.tabs.filter(tab => tab.id !== this.directNamed);
  assert.deepEqual({ ...after, tabs }, pane(before));
});

When('the agent tries to open a named Browser tab with an unknown profile', async function (this: Fixture) {
  this.directPaneBefore = await this.app.dump() as BrowserDump;
  const before = await done(this, { action: 'list' });
  this.directUnknownBefore = (before.tabs as unknown[]).length;
  const result = await call(this, {
    action: 'open',
    url: new URL(sites().home).href,
    profileId: 'profile-missing',
  });
  this.directUnknownStatus = result.status;
});

Then('no named Browser tab is opened', async function (this: Fixture) {
  assert.equal(this.directUnknownStatus, 'not_executed');
  const before = this.directUnknownBefore;
  assert.ok(before !== undefined);
  const listed = await done(this, { action: 'list' });
  assert.equal((listed.tabs as unknown[]).length, before);
});

Then('another conversation cannot see or open the named Browser profile', async function (this: Fixture) {
  const profile = namedProfile(this);
  const other = this.directOtherThread ?? (await this.open('Add dark mode to the dashboard')).id;
  const listed = await callIn(this, other, { action: 'profiles' }) as ProfilesResult;
  assert.ok(!listed.profiles?.some(candidate => candidate.id === profile.id || candidate.label === profile.label));
  const before = await callIn(this, other, { action: 'list' });
  const opened = await callIn(this, other, {
    action: 'open', url: new URL(sites().home).href, profileId: profile.id,
  });
  assert.equal(opened.status, 'not_executed', JSON.stringify(opened));
  const after = await callIn(this, other, { action: 'list' });
  assert.equal((after.tabs as unknown[]).length, (before.tabs as unknown[]).length);
});

When('I name the named Browser tab {string}', async function (this: Fixture, title: string) {
  const id = this.directNamed;
  assert.ok(id);
  await contents(this, id, `document.title = ${JSON.stringify(title)}; true`);
  this.directNamedTitle = title;
  await this.until(`the named Browser tab titled ${title}`, d =>
    ((d as Dump & { panels?: { browser?: { tabs?: { title?: string }[] } } }).panels?.browser?.tabs ?? [])
      .some(tab => tab.title === title));
});

When('I show the named Browser tab', async function (this: Fixture) {
  const title = this.directNamedTitle;
  const id = this.directNamed;
  assert.ok(title && id);
  await this.app.do({ cmd: 'click', tipPrefix: `Show Browser tab ${title}` });
  await this.until('the named Browser tab visible', d => page(this, d, id)?.hidden === false);
});

When('the agent writes named site data in the named Browser tab', async function (this: Fixture) {
  const id = this.directNamed;
  assert.ok(id);
  await contents(this, id, `(() => {
    document.cookie = 'named=one; path=/';
    localStorage.setItem('named-key', 'one');
    return true;
  })()`);
});

Then('the named Browser tab reads its site data', async function (this: Fixture) {
  const id = this.directNamed;
  assert.ok(id);
  const data = await namedSiteData(this, id);
  assert.match(data.cookie, /named=one/);
  assert.equal(data.value, 'one');
});

Then('the default and temporary Browser tabs cannot read the named site data', async function (this: Fixture) {
  const address = new URL(sites().home).href;
  const defaulted = await done(this, { action: 'open', url: address });
  const defaultId = String(defaulted.tab);
  await waitForPage(this, defaultId, address);
  const temporary = await done(this, { action: 'open', url: address, isolated: true });
  const temporaryId = String(temporary.tab);
  await waitForPage(this, temporaryId, address);
  for (const id of [defaultId, temporaryId]) {
    const data = await namedSiteData(this, id);
    assert.doesNotMatch(data.cookie, /named=one/);
    assert.equal(data.value, null);
  }
});

When('another conversation opens a temporary Browser tab at the same local fixture', async function (this: Fixture) {
  const thread = (await this.open('Add dark mode to the dashboard')).id;
  this.directOtherThread = thread;
  const address = new URL(sites().home).href;
  const opened = await callIn(this, thread, { action: 'open', url: address, isolated: true });
  const id = String(opened.tab);
  this.directOtherTemp = id;
  await this.until('the other conversation temporary tab loaded', d => {
    const at = pages(d).find(candidate => candidate.key === `browser:${thread}:${id}`);
    return at?.address === address && !at.loading ? d : undefined;
  }, 25000);
});

Then('that temporary Browser tab cannot read the named site data', async function (this: Fixture) {
  assert.ok(this.directOtherThread && this.directOtherTemp);
  const data = (await contentsIn(
    this,
    this.directOtherThread!,
    this.directOtherTemp!,
    `({ cookie: document.cookie, value: localStorage.getItem('named-key') })`,
  )) as { cookie: string; value: string | null };
  assert.doesNotMatch(data.cookie, /named=one/);
  assert.equal(data.value, null);
});

When('I close the named Browser tab', async function (this: Fixture) {
  const id = this.directNamed;
  const title = this.directNamedTitle;
  assert.ok(id && title);
  this.directNamedOld = id;
  await this.app.do({ cmd: 'click', tipPrefix: `Close Browser tab ${title}` });
  await this.until('the named Browser tab closed', d => page(this, d, id) === undefined);
});

When('the agent reopens a named Browser tab in the same profile', async function (this: Fixture) {
  const profile = namedProfile(this);
  const address = new URL(sites().home).href;
  const result = await done(this, { action: 'open', url: address, profileId: profile.id });
  const id = String(result.tab);
  this.directNamed = id;
  await waitForPage(this, id, address);
});

Then('the reopened named Browser tab has a new id and reads the same site data', async function (this: Fixture) {
  const id = this.directNamed;
  assert.ok(id && this.directNamedOld);
  assert.notEqual(id, this.directNamedOld);
  const data = await namedSiteData(this, id);
  assert.match(data.cookie, /named=one/);
  assert.equal(data.value, 'one');
});

When('I remember the named Browser tab', async function (this: Fixture) {
  const id = this.directNamed;
  assert.ok(id);
  this.directNamedOld = id;
});

Then('the named Browser tab comes back with a new id and reads the same site data', async function (this: Fixture) {
  assert.ok(this.directNamedOld);
  const prefix = `browser:${this.directThread}:`;
  const address = new URL(sites().home).href;
  const restored = await this.until('the restored named Browser page is showing', d =>
    pages(d).find(candidate => candidate.key.startsWith(prefix)
      && candidate.address === address && !candidate.loading && !candidate.hidden), 25000);
  const id = restored.key.slice(prefix.length);
  assert.notEqual(id, this.directNamedOld);
  assert.equal((await done(this, { action: 'list' })).visibleTab, id);
  this.directNamed = id;
  const data = await namedSiteData(this, id);
  assert.match(data.cookie, /named=one/);
  assert.equal(data.value, 'one');
});

When('I select tab A for the file chooser', async function (this: Fixture) {
  await showFixtureTab(this, this.directA, 'File chooser tab');
  const dump = await this.app.dump() as BrowserDump;
  assert.equal(page(this, dump, this.directA)?.hidden, false);
  assert.equal(page(this, dump, this.directB)?.hidden, true);
});

When('the agent asks for a file from the input in hidden tab A without showing it', async function (this: Fixture) {
  const tab = this.directA;
  await addFixtureFileInput(this, tab);
  const target = await fixtureFileTarget(this, tab);
  assert.equal((await call(this, { action: 'click', tab, ref: target.ref })).status, 'not_executed');
  assert.equal((await call(this, { action: 'fill', tab, ref: target.ref, text: 'x' })).status, 'not_executed');
  const command = { action: 'file_offer', tab, ref: target.ref } as unknown as BrowserCommand;
  this.directFileRef = target.ref;
  this.directFileResult = await call(this, command);
});

Then('the hidden tab\'s file offer is refused before dispatch', async function (this: Fixture) {
  const result = this.directFileResult;
  assert.ok(result, 'the hidden file offer result is missing');
  assert.equal(result.status, 'not_executed');
  assert.match(result.reason ?? '', /hidden tab/i);
});

Then('tab B stays visible with no native chooser callback', async function (this: Fixture) {
  const tab = this.directA;
  const dump = await this.app.dump() as BrowserDump;
  assert.equal(page(this, dump, tab)?.hidden, true);
  assert.equal(page(this, dump, this.directB)?.hidden, false);
  assert.equal(await fileChooserState(this, tab), null);
  const fixture = await fixtureFileState(this, tab);
  assert.deepEqual(fixture, { activation: null, cancel: null, phase: 'armed' });
});

When('the agent asks for a file from the input in visible tab A', async function (this: Fixture) {
  const tab = this.directA;
  await addFixtureFileInput(this, tab);
  const target = await fixtureFileTarget(this, tab);
  assert.equal((await call(this, { action: 'click', tab, ref: target.ref })).status, 'not_executed');
  assert.equal((await call(this, { action: 'fill', tab, ref: target.ref, text: 'x' })).status, 'not_executed');
  const command = { action: 'file_offer', tab, ref: target.ref } as unknown as BrowserCommand;
  const result = await call(this, command);
  if (result.status !== 'done') {
    const fixture = await fixtureFileState(this, tab);
    const chooser = await fileChooserState(this, tab);
    assert.fail(`File offer ${JSON.stringify(result)}; fixture chooser ${JSON.stringify(fixture)}; exact chooser ${JSON.stringify(chooser)}`);
  }
  this.directFileRef = target.ref;
});

Then('the app offers one file choice scoped to tab A', async function (this: Fixture) {
  let chosen: { chosen?: string } | undefined;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      chosen = JSON.parse(okValue(await this.app.do({
        cmd: 'webPanel', do: 'file-choose', key: key(this, this.directA),
      }))) as { chosen?: string };
      break;
    } catch {
      await sleep(35);
    }
  }
  assert.equal(chosen?.chosen, 'fixture.txt');
  for (let attempt = 0; attempt < 20; attempt++) {
    const files = await contents(this, this.directA,
      "document.querySelector('input[type=file]')?.files?.length ?? -1");
    if (files === 1) break;
    await sleep(35);
  }
});

Then('a stale reference or tab B cannot ask again', async function (this: Fixture) {
  assert.ok(this.directFileRef);
  await done(this, { action: 'observe', tab: this.directA });
  const stale = { action: 'file_offer', tab: this.directA, ref: this.directFileRef } as unknown as BrowserCommand;
  assert.equal((await call(this, stale)).status, 'not_executed');
  const foreign = { action: 'file_offer', tab: this.directB, ref: this.directFileRef } as unknown as BrowserCommand;
  assert.equal((await call(this, foreign)).status, 'not_executed');
});

Then('the fixture\'s chosen descriptor is transferred once', async function (this: Fixture) {
  const current = await fixtureFileTarget(this, this.directA);
  const repeated = await call(this, { action: 'file_offer', tab: this.directA, ref: current.ref });
  assert.equal(repeated.status, 'not_executed');
  assert.match(String(repeated.reason), /already received a file choice/);
  assert.deepEqual(await contents(this, this.directA, `(async () => {
    const input = document.querySelector('input[type=file]');
    const file = input?.files?.[0];
    return file ? { name: file.name, text: await file.text(), count: input.files.length } : null;
  })()`), { name: 'fixture.txt', text: 'threadbear file-offer fixture\n', count: 1 });
});

When('the page replaces that file input at the same position', async function (this: Fixture) {
  const sameSpot = await contents(this, this.directA, `(() => {
    const old = document.querySelector('input[aria-label="Fixture file"]');
    const rect = old.getBoundingClientRect();
    const next = old.cloneNode(true);
    old.replaceWith(next);
    globalThis.replacedFixtureFileInput = old;
    const now = next.getBoundingClientRect();
    return [rect.x, rect.y, rect.width, rect.height].every((value, index) =>
      value === [now.x, now.y, now.width, now.height][index]);
  })()`);
  assert.equal(sameSpot, true);
});

Then('the fixture\'s choice is refused and both file inputs stay empty', async function (this: Fixture) {
  await assert.rejects(
    this.app.do({ cmd: 'webPanel', do: 'file-choose', key: key(this, this.directA) }),
    (error: unknown) => error instanceof Error
      && /^webPanel:[^\n]*(?:refused|changed|exact|no app file offer)/i.test(error.message),
  );
  assert.deepEqual(await contents(this, this.directA, `(() => [
    globalThis.replacedFixtureFileInput.files.length,
    document.querySelector('input[aria-label="Fixture file"]').files.length,
  ])()`), [0, 0]);
});


When('the fixture adds the exact file probe input in tab A', async function (this: Fixture) {
  await addFixtureFileInput(this, this.directA);
});

When('the fixture adds the exact file probe input in tab B', async function (this: Fixture) {
  await addFixtureFileInput(this, this.directB);
});

When('the fixture adds the exact file probe input in the other conversation', async function (this: Fixture) {
  assert.ok(this.directOtherThread && this.directOtherTemp);
  await addFixtureFileInput(this, this.directOtherTemp!, this.directOtherThread!);
});

When('the fixture runs the exact file probe on tab A', async function (this: Fixture) {
  await this.until('the exact file probe page is loaded', d => page(this, d, this.directA)?.loading === false);
  this.directFileProbe = await fileProbe(this, this.directA);
});

When('the fixture runs the exact file probe on tab B', async function (this: Fixture) {
  this.directFileProbe = await fileProbe(this, this.directB);
});

When('the fixture runs the exact file probe in the other conversation', async function (this: Fixture) {
  assert.ok(this.directOtherThread && this.directOtherTemp);
  this.directFileProbe = await fileProbe(this, this.directOtherTemp!, this.directOtherThread!);
});

Then('the renderer reads the generated bytes and the stale and other inputs stay empty', function (this: Fixture) {
  const result = this.directFileProbe;
  assert.ok(result, 'the file probe result is missing');
  assert.equal(result.status, 'verified', JSON.stringify(result));
  assert.equal(result.text, true);
  assert.equal(result.bytes, 28);
  assert.equal(result.size, 28);
  assert.equal(result.staleRefused, true);
  assert.equal(result.oldEmpty, true);
  assert.equal(result.replacementEmpty, true);
  assert.equal(result.otherInputEmpty, true);
  assert.equal(result.sameDocument, true);
});

Then('the other tab is refused and its input stays empty', async function (this: Fixture) {
  const result = this.directFileProbe;
  assert.ok(result, 'the file probe result is missing');
  assert.equal(result.status, 'refused');
  assert.match(result.reason ?? '', /not_selected|not_this_conversation/);
  assert.equal(await probeFiles(this, this.directThread, this.directB, 'Fixture file'), 0);
});

Then('the other conversation is refused and its input stays empty', async function (this: Fixture) {
  assert.ok(this.directOtherThread && this.directOtherTemp);
  const result = this.directFileProbe;
  assert.ok(result, 'the file probe result is missing');
  assert.equal(result.status, 'refused');
  assert.match(result.reason ?? '', /not_this_conversation|not_selected/);
  assert.equal(await probeFiles(
    this, this.directOtherThread!, this.directOtherTemp!, 'Fixture file'), 0);
});

type DownloadCounts = {
  attachment: number;
  redirect: number;
  target: number;
  auth: number;
  authorization: number;
  slow: number;
  wrongSize: number;
  noLength: number;
};

async function downloadCounts(world: Fixture): Promise<DownloadCounts> {
  return await contents(world, world.directA, "fetch('/download/counts').then(r => r.json())") as DownloadCounts;
}

function typedDownload(result: BrowserResult): NonNullable<Fixture['directTypedDownload']> {
  return ((result as Record<string, unknown>).download ?? {}) as NonNullable<Fixture['directTypedDownload']>;
}

async function fixtureDownloadRef(world: Fixture): Promise<string> {
  const observed = await done(world, { action: 'observe', tab: world.directA }) as Snapshot;
  const target = observed.elements.find(element => element.label === 'Download the fixture file');
  assert.ok(target, 'the fixture link is in the snapshot');
  return target.ref;
}

async function typedDownloadCompleted(world: Fixture, started: BrowserResult): Promise<NonNullable<Fixture['directTypedDownload']>> {
  let download = typedDownload(started);
  for (let i = 0; i < 40 && download.state === 'active'; i += 1) {
    await sleep(50);
    download = typedDownload(await done(world, {
      action: 'download_status', tab: world.directA, download: download.id!,
    }) as BrowserResult);
  }
  return download;
}

When('the fixture starts the {string} owned download', async function (this: Fixture, name: string) {
  const reply = await this.app.do({
    cmd: 'webPanel',
    do: 'owned-download',
    key: key(this, this.directA),
    case: name,
    bytes: sites().downloadBytes,
    wait: 20,
  }, 30);
  this.directOwned = JSON.parse(okValue(reply)) as Fixture['directOwned'];
});

When('the fixture starts a typed owned download', async function (this: Fixture) {
  const ref = await fixtureDownloadRef(this);
  const started = await done(this, { action: 'download', tab: this.directA, ref });
  this.directTypedDownload = await typedDownloadCompleted(this, started);
});

Then('the typed download completes with known bytes', function (this: Fixture) {
  const download = this.directTypedDownload;
  assert.equal(download?.state, 'completed');
  assert.equal(download?.bytes, sites().downloadBytes);
  assert.match(download?.artifact ?? '', /^browser-dl-[0-9a-f]{16}$/);
});

When('saving the typed download publishes one conversation attachment', async function (this: Fixture) {
  const download = this.directTypedDownload;
  assert.ok(download?.id && download.artifact);
  const result = await done(this, {
    action: 'download_save', tab: this.directA, download: download.id,
    artifact: download.artifact, save: true,
  });
  const saved = typedDownload(result);
  assert.equal(saved.state, 'saved');
  assert.match(saved.artifact ?? '', /^browser-download-[0-9a-f]{10}$/);
  assert.equal(saved.bytes, sites().downloadBytes);
  this.directTypedArtifact = saved.artifact;
});

Then('reading that artifact in its conversation returns known bytes', async function (this: Fixture) {
  assert.ok(this.directTypedArtifact);
  const result = await done(this, { action: 'artifact', id: this.directTypedArtifact });
  const artifact = (result as Record<string, unknown>).artifact as { bytes?: number; mediaType?: string } | undefined;
  assert.equal(artifact?.bytes, sites().downloadBytes);
  assert.equal(artifact?.mediaType, 'application/octet-stream');
});

Then('another receipt or thread cannot save or read it', async function (this: Fixture) {
  const download = this.directTypedDownload;
  assert.ok(download?.id);
  const wrongReceipt = await call(this, {
    action: 'download_save', tab: this.directA, download: download.id,
    artifact: 'browser-dl-0000000000000000', save: true,
  });
  assert.notEqual(wrongReceipt.status, 'done');
  const other = this.directOtherThread ?? (await this.open('Add dark mode to the dashboard')).id;
  this.directOtherThread = other;
  const wrongThread = await callIn(this, other, { action: 'artifact', id: this.directTypedArtifact! });
  assert.notEqual(wrongThread.status, 'done');
  await this.open('Morning brief');
});

Then('a cancelled typed download cannot publish', async function (this: Fixture) {
  const ref = await fixtureDownloadRef(this);
  const started = await done(this, { action: 'download', tab: this.directA, ref });
  const download = typedDownload(started);
  assert.ok(download.id);
  await done(this, { action: 'download_cancel', tab: this.directA, download: download.id });
  const result = await call(this, {
    action: 'download_save', tab: this.directA, download: download.id,
    artifact: download.artifact!, save: true,
  });
  assert.notEqual(result.status, 'done');
});

Then('the fixture download is exact and private', async function (this: Fixture) {
  const fixture = sites();
  const counts = await downloadCounts(this);
  assert.equal(counts.attachment, 1);
  const reason = this.directOwned?.reason ?? 'no static reason';
  const gate = this.directOwned?.gate ?? 'none';
  assert.equal(
    this.directOwned?.status,
    'completed',
    `fixture download failed: ${reason}; gate ${gate}; attachment hits ${counts.attachment}`,
  );
  assert.equal(this.directOwned?.staged, true);
  assert.equal(this.directOwned?.staging_empty, true);
  assert.equal(this.directOwned?.bytes, fixture.downloadBytes);
  assert.equal(this.directOwned?.text, fixture.downloadText);
  assert.equal((this.directOwned?.mode ?? 0) & 0o777, 0o600);
});

Then('the fixture redirect cancels before the receiver', async function (this: Fixture) {
  const counts = await downloadCounts(this);
  assert.notEqual(this.directOwned?.status, 'completed');
  assert.equal(this.directOwned?.staged, false);
  assert.equal(this.directOwned?.staging_empty, true);
  assert.equal(counts.redirect, 1);
  assert.equal(counts.target, 0);
  assert.equal(this.directOwned?.reason, 'the download was interrupted');
});

Then('the fixture credential prompt is refused', async function (this: Fixture) {
  const counts = await downloadCounts(this);
  const snapshot = await this.app.dump();
  assert.equal(page(this, snapshot, this.directA)?.hidden, true);
  assert.notEqual(this.directOwned?.status, 'completed');
  assert.equal(this.directOwned?.staged, false);
  assert.equal(this.directOwned?.staging_empty, true);
  assert.ok(counts.auth >= 1);
  assert.equal(counts.authorization, 0);
});

Then('the fixture no-length download leaves no artifact', async function (this: Fixture) {
  const counts = await downloadCounts(this);
  assert.notEqual(this.directOwned?.status, 'completed');
  assert.equal(this.directOwned?.staged, false);
  assert.equal(this.directOwned?.staging_empty, true);
  assert.equal(counts.noLength, 1);
  assert.ok(this.directOwned?.reason, 'the adapter should report a static reason');
});

Then('the fixture wrong-size download leaves no artifact', async function (this: Fixture) {
  const counts = await downloadCounts(this);
  assert.notEqual(this.directOwned?.status, 'completed');
  assert.equal(this.directOwned?.staged, false);
  assert.equal(this.directOwned?.staging_empty, true);
  assert.equal(counts.wrongSize, 1);
  assert.ok(this.directOwned?.reason, 'the adapter should report a static reason');
});

Then('the fixture navigation cancels and leaves no artifact', async function (this: Fixture) {
  const counts = await downloadCounts(this);
  await this.until('the fixture navigation reached its second page', d =>
    page(this, d, this.directA)?.address.endsWith('/second'), 5000);
  const snapshot = await this.app.dump();
  assert.equal(this.directOwned?.status, 'cancelled');
  assert.equal(this.directOwned?.reason, 'the page navigated');
  assert.equal(this.directOwned?.staged, false);
  assert.equal(this.directOwned?.staging_empty, true);
  assert.ok(counts.slow >= 1);
  assert.ok(page(this, snapshot, this.directA)?.address.endsWith('/second'));
});

Then('the fixture close cancels and leaves no artifact', async function (this: Fixture) {
  const counts = await downloadCounts(this);
  assert.equal(this.directOwned?.status, 'cancelled');
  assert.equal(this.directOwned?.reason, 'the page closed');
  assert.equal(this.directOwned?.staged, false);
  assert.equal(this.directOwned?.staging_empty, true);
  assert.ok(counts.slow >= 1);
});

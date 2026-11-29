// The page-annotation extensions (features/browser-annotation-extensions.feature):
// grouping several page targets, drawing ink over them, typing page text in
// GPUI and keeping the normal one-note draft flow. The page keeps the ink and
// the outline; GPUI keeps the comment and the typed text until it is added.
import assert from 'node:assert/strict';
import { Then, When } from '@cucumber/cucumber';
import type { ThreadbearWorld } from '../support/world.ts';
import { okValue, sleep, type Dump } from '../support/driver.ts';
import { pane } from '../support/pane.ts';

type PageInfo = { key: string; hidden?: boolean };
type BrowserPick = {
  ready?: boolean;
  target?: string | null;
  tool?: string;
  drawings?: number;
  canUndo?: boolean;
  canRedo?: boolean;
  textPending?: boolean;
};
type DraftPageComment = { target: string; image: boolean; drawings?: number };
const pages = (dump: Dump) => ((dump as { webPanels?: { pages?: PageInfo[] } }).webPanels?.pages ?? []);
const pick = (dump: Dump) => (pane(dump) as { pick?: BrowserPick } | undefined)?.pick;
const pageComments = (dump: Dump) =>
  ((dump.composer as { pageComments?: DraftPageComment[] }).pageComments ?? []);
const LOADED_MS = 60_000;

async function browserKey(world: ThreadbearWorld): Promise<string> {
  await world.until('live picker ready in the shown browser', dump =>
    pick(dump)?.ready === true && pages(dump).some(page => page.key.startsWith('browser:') && page.hidden === false),
  LOADED_MS);
  const page = pages(await world.app.dump()).find(candidate => candidate.key.startsWith('browser:') && candidate.hidden === false);
  assert.ok(page, 'the shown browser should have a page key');
  return page.key;
}

async function browserEval<T>(world: ThreadbearWorld, key: string, js: string): Promise<T> {
  return (JSON.parse(okValue(await world.app.do({ cmd: 'webPanel', do: 'eval', key, js }))) as { value: T }).value;
}

async function switchPageTool(world: ThreadbearWorld, expected: string, name: string) {
  await world.until('the GPUI note toolbar ready', dump => pick(dump)?.ready === true, LOADED_MS);
  const deadline = Date.now() + LOADED_MS;
  for (;;) {
    const current = pick(await world.app.dump());
    if (current?.tool === expected) return;
    assert.ok(Date.now() < deadline, `the page picker did not switch to ${name}`);
    const before = current?.tool;
    await world.app.do({ cmd: 'click', title: 'Change the page annotation tool' });
    await world.until('the page picker acknowledged the tool change', dump => pick(dump)?.tool !== before, LOADED_MS);
  }
}

async function waitForDrawings(world: ThreadbearWorld, count: number): Promise<void> {
  const deadline = Date.now() + LOADED_MS;
  for (;;) {
    if ((pick(await world.app.dump())?.drawings ?? 0) === count) return;
    assert.ok(Date.now() < deadline, `expected ${count} page drawings`);
    await sleep(100);
  }
}

When('I mark a box around two page elements on the live browser page', async function (this: ThreadbearWorld) {
  const key = await browserKey(this);
  const box = await browserEval<{ x: number; y: number; toX: number; toY: number }>(this, key, `(() => {
    const first = document.querySelector('#other').getBoundingClientRect();
    const second = document.querySelector('#next').getBoundingClientRect();
    const left = Math.max(4, Math.min(first.left, second.left) - 6);
    const top = Math.max(4, Math.min(first.top, second.top) - 6);
    const right = Math.min(innerWidth - 4, Math.max(first.right, second.right) + 6);
    const bottom = Math.min(innerHeight - 4, Math.max(first.bottom, second.bottom) + 6);
    return {x: left, y: top, toX: right, toY: bottom};
  })()`);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'pointer', key, ...box }));
  await this.until('two page targets grouped in one note', dump => pick(dump)?.target === 'Multiple targets', LOADED_MS);
});

Then('the live page annotation targets {string}', async function (this: ThreadbearWorld, target: string) {
  await this.until(`the live annotation target ${target}`, dump => pick(dump)?.target === target, LOADED_MS);
});

When('I switch the live page annotation to group', async function (this: ThreadbearWorld) {
  await switchPageTool(this, 'marquee', 'group');
});

When('I switch the live page annotation to draw', async function (this: ThreadbearWorld) {
  await switchPageTool(this, 'pen', 'drawing');
});

When('I switch the live page annotation to text', async function (this: ThreadbearWorld) {
  await switchPageTool(this, 'text', 'text');
});

When('I select the first page link at its reported point', async function (this: ThreadbearWorld) {
  const key = await browserKey(this);
  const at = await browserEval<{ x: number; y: number }>(this, key, `(() => {
    const link = document.querySelector('#other');
    const rect = link.getBoundingClientRect();
    return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2};
  })()`);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'pointer', key, x: at.x, y: at.y }));
  await this.until('the first link selected at its DOM point and GPUI focused', dump =>
    pick(dump)?.target === 'Element: <a>' && (dump as { keyboard?: string }).keyboard === 'app',
  LOADED_MS);
});

When('I click a text spot on the live browser page', async function (this: ThreadbearWorld) {
  const key = await browserKey(this);
  const spot = await browserEval<{ x: number; y: number }>(this, key, `(() => ({
    x: Math.round(innerWidth * 0.35),
    y: Math.round(innerHeight * 0.65),
  }))()`);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'pointer', key, ...spot }));
  await this.until('the page note waiting for GPUI text', dump => pick(dump)?.textPending === true, LOADED_MS);
});

Then('the page note asks for text in the app', async function (this: ThreadbearWorld) {
  await this.until('the page note waiting for GPUI text', dump => pick(dump)?.textPending === true, LOADED_MS);
});

Then('the page note is not waiting for text', async function (this: ThreadbearWorld) {
  await this.until('the page note text handoff finished', dump => pick(dump)?.textPending === false, LOADED_MS);
});

When('I type the page text {string}', async function (this: ThreadbearWorld, value: string) {
  await this.app.do({ cmd: 'native-keys', text: value });
});

When('I add the typed page text', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'return' });
  await this.until('the typed text rendered on the page', dump => pick(dump)?.textPending === false && (pick(dump)?.drawings ?? 0) === 1, LOADED_MS);
});

When('I press Escape while the page text waits', async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'menu-key', key: 'escape' });
});

Then('the page cannot read the page text {string}', async function (this: ThreadbearWorld, text: string) {
  const key = await browserKey(this);
  const leaked = await browserEval<boolean>(this, key, `(() => {
    const secret = ${JSON.stringify(text)};
    const input = document.querySelector('input[aria-label="Annotation text"]');
    return Boolean(input) || document.documentElement.innerHTML.includes(secret);
  })()`);
  assert.equal(leaked, false, 'the inspected page must not see the typed page text');
});

When('I draw a line across the live browser page', async function (this: ThreadbearWorld) {
  const key = await browserKey(this);
  const line = await browserEval<{ x: number; y: number; toX: number; toY: number }>(this, key, `(() => ({
    x: Math.round(innerWidth * 0.18),
    y: Math.round(innerHeight * 0.45),
    toX: Math.round(innerWidth * 0.62),
    toY: Math.round(innerHeight * 0.55),
  }))()`);
  okValue(await this.app.do({ cmd: 'webPanel', do: 'pointer', key, ...line }));
  await waitForDrawings(this, 1);
});

Then('the live page annotation has {int} drawing', async function (this: ThreadbearWorld, count: number) {
  await waitForDrawings(this, count);
});

When('I undo the last page drawing', async function (this: ThreadbearWorld) {
  okValue(await this.app.do({ cmd: 'click', tip: 'Undo the last page drawing' }));
});

When('I redo the last page drawing', async function (this: ThreadbearWorld) {
  okValue(await this.app.do({ cmd: 'click', tip: 'Redo the last undone page drawing' }));
});

Then('the live page annotation has no drawings', async function (this: ThreadbearWorld) {
  await waitForDrawings(this, 0);
});

Then('the saved page comment has {int} drawing', async function (this: ThreadbearWorld, count: number) {
  await this.until('the saved page comment drawing count', dump =>
    pageComments(dump).some(note => note.drawings === count), LOADED_MS);
  assert.ok(pageComments(await this.app.dump()).some(note => note.drawings === count),
    `expected a saved page comment with ${count} drawings`);
});

Then('my draft has one page comment', async function (this: ThreadbearWorld) {
  await this.until('one page comment in the draft', dump => pageComments(dump).length === 1, LOADED_MS);
});

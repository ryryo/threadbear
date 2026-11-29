// The website's pages from the address (web/src/route-path.ts). A bad %
// escape used to throw while the app loaded, so it never showed.
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { parsePath } from './route-path.ts';

test('each page from its address', () => {
  assert.deepEqual(parsePath('/'), { page: 'list' });
  assert.deepEqual(parsePath('/new'), { page: 'new' });
  assert.deepEqual(parsePath('/t/th%201'), { page: 'thread', threadId: 'th 1' });
  assert.deepEqual(parsePath('/s/my-slug/'), { page: 'share', slug: 'my-slug' });
  // A project's page names its runner (Daybreak 141); the id alone, from before, has none.
  assert.deepEqual(parsePath('/projects/laptop000001/p_1'), { page: 'projects', runnerId: 'laptop000001', id: 'p_1' });
  assert.deepEqual(parsePath('/projects/p_1'), { page: 'projects', id: 'p_1' });
  assert.deepEqual(parsePath('/usage'), { page: 'usage' });
});

test('a bad escape is the list, not an error that stops the app loading', () => {
  for (const p of ['/s/%zz', '/t/%E0%A4%A', '/t/%E0%A4%A/bot', '/t/%zz/bot/', '/projects/%zz', '/projects/%zz/p', '/projects/r/%zz']) assert.deepEqual(parsePath(p), { page: 'list' }, p);
});

test('/machines is the Machines page, with or without a trailing slash', () => {
  assert.deepEqual(parsePath('/machines'), { page: 'machines' });
  assert.deepEqual(parsePath('/machines/'), { page: 'machines' });
  assert.deepEqual(parsePath('/machines/x'), { page: 'list' });
});

test('the Bot panel is a thread route with the same decoded ID', () => {
  const thread = { page: 'thread', threadId: 'runner/a%2Fb' };
  assert.deepEqual(parsePath('/t/runner%2Fa%252Fb/'), thread);
  assert.deepEqual(parsePath('/t/runner%2Fa%252Fb/bot'), { ...thread, panel: 'bot' });
  assert.deepEqual(parsePath('/t/runner%2Fa%252Fb/bot/'), { ...thread, panel: 'bot' });
  assert.deepEqual(parsePath('/t/bot'), { page: 'thread', threadId: 'bot' });
  for (const path of ['/t/runner/a/bot', '/t/runner//bot', '/t/runner/bot//', '/t/runner/bot/more']) {
    assert.deepEqual(parsePath(path), { page: 'list' }, path);
  }
});

const origin = 'https://threadbear.example';
let fixtureId = 0;

async function browserHistory(t: TestContext, path: string, state: unknown = null) {
  // Model the browser stack, including back() queuing a traversal and popstate
  // firing on traversal only. pushState and replaceState both change the URL now.
  const entries = [
    { url: new URL('https://other.example/'), state: null },
    { url: new URL(path, origin), state },
  ];
  let index = 1;
  let queuedBacks = 0;
  const traverse = (offset: number) => {
    const next = index + offset;
    if (next < 0 || next >= entries.length) return;
    index = next;
    window.dispatchEvent(new Event('popstate'));
  };
  const window = Object.assign(new EventTarget(), { scrollTo: t.mock.fn() });
  const history = {
    get state() { return entries[index].state; },
    pushState(state: unknown, _unused: string, path: string) {
      entries.splice(index + 1, entries.length, { url: new URL(path, entries[index].url), state });
      index++;
    },
    replaceState(state: unknown, _unused: string, path: string) {
      entries[index] = { url: new URL(path, entries[index].url), state };
    },
    back: t.mock.fn(() => { queuedBacks++; }),
  };
  Object.defineProperties(globalThis, {
    window: { configurable: true, value: window },
    history: { configurable: true, value: history },
    location: { configurable: true, get: () => entries[index].url },
  });
  t.after(() => {
    for (const key of ['window', 'history', 'location']) Reflect.deleteProperty(globalThis, key);
  });
  // Each fixture starts the router from its own address and state.
  const router: typeof import('./route.ts') = await import(`./route.ts?history-test=${++fixtureId}`);
  return {
    ...router,
    entries,
    history,
    address: () => entries[index].url.href,
    scrolls: () => window.scrollTo.mock.callCount(),
    flushBack() {
      while (queuedBacks > 0) {
        queuedBacks--;
        traverse(-1);
      }
    },
    traverse,
  };
}

test('open and close preserve the exact parent entry, with browser Back and Forward', async (t) => {
  const parentPath = '/t/runner%2fa%252Fb/?layout=wide#message';
  const parentState = { existing: 'keep' };
  const browser = await browserHistory(t, parentPath, parentState);
  const id = 'runner/a%2Fb';
  const detail = `${origin}/t/runner%2Fa%252Fb/bot`;
  const parent = origin + parentPath;

  browser.openThreadBot('different');
  browser.closeThreadBot(id);
  assert.equal(browser.address(), parent);
  assert.equal(browser.entries.length, 2);
  browser.openThreadBot(id);
  browser.openThreadBot(id);
  browser.openThreadBot('different');
  assert.equal(browser.address(), detail);
  assert.deepEqual(browser.history.state, { threadBotParent: parentPath });
  assert.equal(browser.entries.length, 3);

  browser.traverse(-1);
  assert.equal(browser.address(), parent);
  assert.deepEqual(browser.history.state, parentState);
  browser.traverse(1);
  assert.equal(browser.address(), detail);

  browser.closeThreadBot('different');
  assert.equal(browser.history.back.mock.callCount(), 0);
  browser.closeThreadBot(id);
  browser.closeThreadBot(id); // The browser hasn't delivered popstate yet.
  assert.equal(browser.history.back.mock.callCount(), 1);
  assert.equal(browser.address(), detail);
  browser.flushBack();
  browser.closeThreadBot(id);
  assert.equal(browser.address(), parent);
  assert.deepEqual(browser.history.state, parentState);
  assert.equal(browser.history.back.mock.callCount(), 1);
  browser.traverse(1);
  browser.closeThreadBot(id);
  browser.flushBack();
  assert.equal(browser.address(), parent);
  assert.equal(browser.scrolls(), 0);
});

test('a cold Bot URL replaces only its current entry and never backs out of the site', async (t) => {
  const browser = await browserHistory(t, '/t/runner%2Fa/bot/');
  browser.closeThreadBot('other');
  assert.equal(browser.address(), `${origin}/t/runner%2Fa/bot/`);
  browser.closeThreadBot('runner/a');
  browser.closeThreadBot('runner/a');
  assert.equal(browser.history.back.mock.callCount(), 0);
  assert.equal(browser.address(), `${origin}/t/runner%2Fa`);
  assert.equal(browser.entries.length, 2);
  assert.equal(browser.scrolls(), 0);
});

test('ordinary thread navigation still pushes and scrolls, and its entries can open Bot panels', async (t) => {
  const browser = await browserHistory(t, '/');
  browser.openThreadBot('thread');
  assert.equal(browser.address(), `${origin}/`);
  browser.go(browser.threadPath('thread'));
  assert.equal(browser.address(), `${origin}/t/thread`);
  assert.equal(browser.history.state, null);
  assert.equal(browser.scrolls(), 1);
  browser.openThreadBot('thread');
  browser.closeThreadBot('thread');
  browser.flushBack();
  assert.equal(browser.address(), `${origin}/t/thread`);
  assert.equal(browser.history.state, null);
  assert.equal(browser.scrolls(), 1);
});

test('a paired Group address contains every owner field and keeps its detail with that Group', () => {
  const locator = { runnerId: 'Mac/a', workspaceId: 'work%1', epoch: 3, groupId: 'group a' };
  const path = '/bots/groups/Mac%2Fa/work%251/3/group%20a';
  assert.deepEqual(parsePath(path), { page: 'group', locator });
  assert.deepEqual(parsePath(path + '/detail'), { page: 'group', locator, panel: 'detail' });
  for (const epoch of ['0', '-1', '3.2', '03', '9007199254740992']) {
    assert.deepEqual(parsePath(`/bots/groups/r/w/${epoch}/g`), { page: 'list' });
  }
  assert.deepEqual(parsePath('/bots/groups/r/w/3/%xx'), { page: 'list' });
});

test('Group details leave the exact conversation history entry and reject a different owner', async t => {
  const browser = await browserHistory(t, '/bots/groups/Mac/w/7/group/?a=1#post', { keep: true });
  const locator = { runnerId: 'Mac', workspaceId: 'w', epoch: 7, groupId: 'group' };
  browser.openGroupDetail({ ...locator, epoch: 8 });
  assert.equal(browser.entries.length, 2);
  browser.openGroupDetail(locator);
  assert.equal(browser.address(), `${origin}/bots/groups/Mac/w/7/group/detail`);
  browser.closeGroupDetail({ ...locator, runnerId: 'Other' });
  assert.equal(browser.history.back.mock.callCount(), 0);
  browser.closeGroupDetail(locator);
  browser.closeGroupDetail(locator);
  assert.equal(browser.history.back.mock.callCount(), 1);
  browser.flushBack();
  assert.equal(browser.address(), `${origin}/bots/groups/Mac/w/7/group/?a=1#post`);
  assert.deepEqual(browser.history.state, { keep: true });
  browser.traverse(1);
  assert.equal(browser.address(), `${origin}/bots/groups/Mac/w/7/group/detail`);
  assert.equal(browser.scrolls(), 0);
});

test('a cold paired Group detail closes to its own conversation without leaving the site', async t => {
  const browser = await browserHistory(t, '/bots/groups/Mac/w/7/group/detail');
  browser.closeGroupDetail({ runnerId: 'Mac', workspaceId: 'w', epoch: 7, groupId: 'group' });
  assert.equal(browser.address(), `${origin}/bots/groups/Mac/w/7/group`);
  assert.equal(browser.entries.length, 2);
  assert.equal(browser.history.back.mock.callCount(), 0);
});

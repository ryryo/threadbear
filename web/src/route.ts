// A few pages, so no router: "/" is the list, "/t/<threadId>" a thread
// (with "/bot" for its Bot panel),
// "/s/<slug>" a thread someone shared (no sign-in; share.tsx), "/new" a new
// thread, and the rail's views with what's open in them. Static
// hosting sends every unknown path to index.html, so a link works when
// opened cold.
import { useSyncExternalStore } from 'react';
import { parsePath, sameGroup, type GroupLocator, type RailView, type Route } from './route-path.ts';

export type { RailView, Route };

function parse(): Route {
  return parsePath(location.pathname);
}

let current = parse();
let closingPanel = false;
const listeners = new Set<() => void>();
function updateRoute(): void {
  current = parse();
  listeners.forEach((l) => l());
}
window.addEventListener('popstate', () => {
  closingPanel = false;
  updateRoute();
});

export function go(path: string): void {
  if (path === location.pathname) return;
  history.pushState(null, '', path);
  updateRoute();
  window.scrollTo(0, 0);
}

export function useRoute(): Route {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}

export function threadPath(threadId: string): string {
  return `/t/${encodeURIComponent(threadId)}`;
}

export function openThreadBot(threadId: string): void {
  const route = parse();
  if (route.page !== 'thread' || route.threadId !== threadId || route.panel !== undefined) return;
  // Leave the exact parent URL and its state untouched for browser Back.
  const threadBotParent = location.pathname + location.search + location.hash;
  history.pushState({ threadBotParent }, '', `${threadPath(threadId)}/bot`);
  updateRoute();
}

export function closeThreadBot(threadId: string): void {
  const route = parse();
  if (route.page !== 'thread' || route.threadId !== threadId || route.panel !== 'bot' || closingPanel) return;

  const state: unknown = history.state;
  if (state && typeof state === 'object' && 'threadBotParent' in state && typeof state.threadBotParent === 'string') {
    const parent = parsePath(state.threadBotParent.split(/[?#]/, 1)[0]);
    if (parent.page === 'thread' && parent.threadId === threadId && parent.panel === undefined) {
      // back() is asynchronous; a second close before popstate must not go back twice.
      closingPanel = true;
      history.back();
      return;
    }
  }
  // A direct link has no known parent entry. Back could leave the site.
  history.replaceState(null, '', threadPath(threadId));
  updateRoute();
}

export function groupPath({ runnerId, workspaceId, epoch, groupId }: GroupLocator): string {
  return `/bots/groups/${encodeURIComponent(runnerId)}/${encodeURIComponent(workspaceId)}/${epoch}/${encodeURIComponent(groupId)}`;
}

export function openGroupDetail(locator: GroupLocator): void {
  const route = parse();
  if (route.page !== 'group' || route.panel || !sameGroup(route.locator, locator)) return;
  const groupParent = location.pathname + location.search + location.hash;
  history.pushState({ groupParent }, '', `${groupPath(locator)}/detail`);
  updateRoute();
}

export function closeGroupDetail(locator: GroupLocator): void {
  const route = parse();
  if (route.page !== 'group' || route.panel !== 'detail' || !sameGroup(route.locator, locator) || closingPanel) return;
  const state: unknown = history.state;
  if (state && typeof state === 'object' && 'groupParent' in state && typeof state.groupParent === 'string') {
    const parent = parsePath(state.groupParent.split(/[?#]/, 1)[0]);
    if (parent.page === 'group' && !parent.panel && sameGroup(parent.locator, locator)) {
      closingPanel = true;
      history.back();
      return;
    }
  }
  history.replaceState(null, '', groupPath(locator));
  updateRoute();
}

/** A project's page: its runner and its id, as a project is only its runner's. */
export function projectPath(runnerId: string, id: string): string {
  return `/projects/${encodeURIComponent(runnerId)}/${encodeURIComponent(id)}`;
}

export function viewPath(view: RailView, id?: string): string {
  return id ? `/${view}/${encodeURIComponent(id)}` : `/${view}`;
}

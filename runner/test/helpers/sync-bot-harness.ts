// Sync harness pieces for the Bot mirror tests. These mirror the shapes
// sync.test.ts gives its upstream cases, with the fork-only privacy hooks
// kept out of that upstream file.
import { makeHarness } from './fakes.ts';
import { ConvexSync, BACKEND_API_VERSION, type ThreadDoc } from '../../src/sync.ts';
import { nullLogger } from '../../src/log.ts';
import { FORK_CAPABILITIES } from '../../src/backend-api.ts';

export type SyncCall = { kind: string; fn: string; args: Record<string, unknown> };

export function setupBotSync(
  opts: {
    fail?: () => Error | undefined;
    config?: Partial<ConstructorParameters<typeof ConvexSync>[0]['config']>;
    key?: string;
    answer?: (fn: string, args: Record<string, unknown>) => unknown;
    schedules?: ConstructorParameters<typeof ConvexSync>[0]['schedules'];
    extra?: Partial<ConstructorParameters<typeof ConvexSync>[0]>;
  } = {},
) {
  const h = makeHarness();
  const calls: SyncCall[] = [];
  const post = async (kind: 'mutation' | 'query', fn: string, args: Record<string, unknown>) => {
    const err = opts.fail?.();
    if (err) throw err;
    calls.push({ kind, fn, args });
    return opts.answer ? opts.answer(fn, args) : null;
  };
  const sync = new ConvexSync({
    config: { enabled: true, url: 'https://x.convex.cloud', name: 'TestMac', runnerId: 'r1', ...opts.config },
    key: 'key' in opts ? opts.key : 'k',
    runner: h.runner,
    version: '0.1.0+test',
    release: 'rel1',
    startedAt: '2026-10-27T00:00:00.000Z',
    clock: h.clock,
    log: nullLogger,
    post,
    schedules: opts.schedules,
    ...opts.extra,
  });
  const upserts = () => calls.filter((c) => c.fn === 'sync:upsertThreads');
  const docs = () => upserts().flatMap((c) => c.args.threads as ThreadDoc[]);
  return { h, sync, calls, upserts, docs };
}

// A heartbeat from the current backend advertises its exact upstream version
// and fork capabilities.
export const currentBackendHeartbeat = () => ({ apiVersion: BACKEND_API_VERSION, upstreamApiVersion: BACKEND_API_VERSION, forkCapabilities: [...FORK_CAPABILITIES] });

type FullFake = { h: ReturnType<typeof makeHarness>; sync: ConvexSync; calls: SyncCall[] };

// The full-sync shape the privacy withdrawal test needs: a runner-owned
// thread index, heartbeat answers and the private-thread filter. Commands
// and photo downloads are part of sync.test.ts's larger harness, not this one.
export function setupBotSyncFull(opts: { heads?: { threadId: string; lastSeq: number }[]; apiVersion?: number; isPrivate?: (threadId: string) => boolean; answer?: (fn: string, args: Record<string, unknown>) => unknown } = {}, h = makeHarness()): FullFake {
  const calls: SyncCall[] = [];
  const post = async (kind: 'mutation' | 'query', fn: string, args: Record<string, unknown>) => {
    calls.push({ kind, fn, args });
    const answer = opts.answer?.(fn, args);
    if (answer !== undefined) return answer;
    if (fn === 'sync:messageHeads') return opts.heads ?? [];
    if (fn === 'sync:heartbeat' && opts.apiVersion !== undefined) return { apiVersion: opts.apiVersion };
    return null;
  };
  const subscriber = {
    subscribe: (_fn: string, _args: Record<string, unknown>, _update: (v: unknown) => void) => () => {},
    close: () => {},
  };
  const sync = new ConvexSync({
    config: { enabled: true, url: 'https://x.convex.cloud', name: 'TestMac', runnerId: 'r1' },
    key: 'k',
    home: h.cfg.home,
    runner: {
      onNotification: (fn) => h.runner.onNotification(fn),
      list: (i) => h.runner.list(i).filter(thread => !opts.isPrivate?.(thread.id)),
      get: (id) => h.runner.get(id),
      isPrivate: opts.isPrivate,
      events: (id, o) => h.runner.events(id, o),
      listProjects: () => [],
      listSchedules: () => [],
      listAccounts: () => [],
      buttons: (id) => h.runner.listButtons(id).buttons,
    },
    version: '0.1.0+test',
    startedAt: '2026-10-27T00:00:00.000Z',
    clock: h.clock,
    log: nullLogger,
    post,
    subscriber,
    secretBox: h.runner.secrets,
  });
  return { h, sync, calls };
}

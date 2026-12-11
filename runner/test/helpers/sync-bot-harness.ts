// Sync harness pieces for the Bot mirror tests. These mirror the shapes
// sync.test.ts gives its upstream cases, with the fork-only privacy hooks
// kept out of that upstream file.
import { makeHarness } from './fakes.ts';
import { ConvexSync, BACKEND_API_VERSION, type ThreadDoc } from '../../src/sync.ts';
import type { ThreadSummary } from '../../src/protocol.ts';
import { phoneCommands } from '../../src/handover.ts';
import { nullLogger, type Logger } from '../../src/log.ts';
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

type FullFake = { h: ReturnType<typeof makeHarness>; sync: ConvexSync; calls: SyncCall[]; push: (value: unknown) => void; applied: string[]; landed: SyncCall[] };

// A harness whose sync has lists, commands and a fake subscription; the
// fake post answers messageHeads and takeCommand the way the deployment
// would. This is the Bot tests' copy of sync.test.ts's full harness, with
// the private-thread filter the privacy withdrawal case needs.
const downloads: string[] = [];

export function setupBotSyncFull(opts: { elsewhereThread?: (threadId: string) => ThreadSummary | undefined; heads?: { threadId: string; lastSeq: number }[]; taken?: Set<string>; failApply?: boolean | 'async'; log?: Logger; apiVersion?: number; isPrivate?: (threadId: string) => boolean; hold?: (fn: string, args: Record<string, unknown>) => Promise<void> | undefined; holdDownload?: (url: string) => Promise<void> | undefined; answer?: (fn: string, args: Record<string, unknown>) => unknown; loginsShare?: (logins: { email: unknown; box: unknown }[], sentAt: number) => Promise<unknown> } = {}, h = makeHarness()): FullFake {
  const calls: SyncCall[] = [];
  // In the order they finish, with hold() keeping some back.
  const landed: SyncCall[] = [];
  const taken = opts.taken ?? new Set<string>();
  const post = async (kind: 'mutation' | 'query', fn: string, args: Record<string, unknown>) => {
    calls.push({ kind, fn, args });
    const held = opts.hold?.(fn, args);
    if (held) await held;
    landed.push({ kind, fn, args });
    const answer = opts.answer?.(fn, args);
    if (answer !== undefined) return answer;
    if (fn === 'sync:messageHeads') return opts.heads ?? [];
    if (fn === 'sync:heartbeat' && opts.apiVersion !== undefined) return { apiVersion: opts.apiVersion };
    if (fn === 'sync:takeCommand') {
      const id = String(args.commandId);
      if (taken.has(id)) return false;
      taken.add(id);
      return true;
    }
    return null;
  };
  // push() feeds the commands query; a newer backend's other watches
  // (schedules, other runners) mustn't take its place.
  let onUpdate: ((v: unknown) => void) | undefined;
  const subscriber = {
    subscribe: (fn: string, _args: Record<string, unknown>, update: (v: unknown) => void) => {
      if (fn !== 'sync:pendingCommands' && onUpdate) return () => {};
      onUpdate = update;
      return () => (onUpdate = undefined);
    },
    close: () => {},
  };
  const applied: string[] = [];
  const sync = new ConvexSync({
    config: { enabled: true, url: 'https://x.convex.cloud', name: 'TestMac', runnerId: 'r1' },
    key: 'k',
    home: h.cfg.home,
    download: async (url) => {
      downloads.push(url);
      await opts.holdDownload?.(url);
      return url.includes('notimage') ? new Uint8Array([1, 2, 3, 4]) : new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    },
    runner: {
      onNotification: (fn) => h.runner.onNotification(fn),
      list: (i) => h.runner.list(i).filter(thread => !opts.isPrivate?.(thread.id)),
      get: (id) => h.runner.get(id),
      isPrivate: opts.isPrivate,
      events: (id, o) => h.runner.events(id, o),
      listProjects: () => [{ id: 'p1', title: 'Threadbear', folders: ['/w'], goals: 'g', state: 's', notes: 'n', links: [], createdBy: 'mike', createdAt: '2026-10-27T00:00:00.000Z', updatedAt: '2026-10-27T00:00:00.000Z', threadCount: 1 }],
      listSchedules: () => [{ id: 's1', title: 'Nightly', text: 'go', cron: '0 3 * * *', whenText: 'every day at 3 am', paused: false, createdAt: '2026-10-27T00:00:00.000Z', updatedAt: '2026-10-27T00:00:00.000Z', runs: 2, lastRun: { at: '2026-10-27T03:00:00.000Z', outcome: 'sent', threadId: 't9' } }],
      listAccounts: () => [{ id: 'claude-3', provider: 'claude', title: 'three@example.com', configDir: '/tmp/three', models: [{ id: 'x', title: 'X' }] as never, usage: { windows: [{ kind: 'five_hour', title: '5-hour', remainingPercent: 80.5 }], readAt: '2026-10-27T00:00:00.000Z', source: 'live' } }],
      buttons: (id) => h.runner.listButtons(id).buttons,
    },
    commands: {
      interrupt: (id, opts) => {
        applied.push(`interrupt ${id} ${opts?.byMike}`);
        return h.runner.interrupt(id, opts);
      },
      yearToken: async (accountId, p) => {
        applied.push(`yearToken ${accountId} ${JSON.stringify(p)}`);
        return { state: 'waiting', url: 'https://claude.com/cai/oauth/authorize?state=x' };
      },
      useReset: async (accountId) => {
        applied.push(`useReset ${accountId}`);
        return { outcome: 'reset' };
      },
      loginsSealKey: () => {
        applied.push('sealKey');
        return 'AAAA';
      },
      loginsShare: async (logins, sentAt) => {
        applied.push(`share ${logins.length}`);
        return opts.loginsShare ? opts.loginsShare(logins, sentAt) : { logins: [], removed: [] };
      },
      screenSet: async (on, sentAt) => {
        applied.push(`screenSet ${on} ${typeof sentAt}`);
        return { state: on ? 'starting' : 'off' };
      },
      screenToken: (key) => {
        applied.push(`screenToken ${key}`);
        return { box: 'BOX', host: 'studio.example.ts.net', port: 6901 };
      },
      getReview: (id, reviewId) => h.runner.getReview(id, reviewId),
      respondReview: (id, reviewId, revision, draft) => {
        applied.push(`respondReview ${id} ${reviewId}`);
        return h.runner.respondReview(id, reviewId, revision, draft);
      },
      threadCommands: (id) => {
        applied.push(`commands ${id}`);
        return h.runner.threadCommands(id);
      },
      pressButton: (id, buttonId) => {
        applied.push(`press ${id} ${buttonId}`);
        return h.runner.pressButton(id, buttonId);
      },
      schedule: (p) => {
        applied.push(`schedule ${p.scheduleId} ${p.action}`);
      },
      send: (id, text, images, o) => {
        applied.push(`send ${id} ${text} ${o.origin}`);
        // A forwarded command fails later, as a rejected promise.
        if (opts.failApply === 'async') return Promise.reject(new Error('thread is busy'));
        if (opts.failApply) throw new Error('thread is busy');
        return h.runner.send(id, text, images, o);
      },
      respondApproval: (p) => {
        applied.push(`respond ${p.threadId} ${p.approvalId} ${p.decision}`);
        return h.runner.respondApproval(p);
      },
      answerSecret: (p) => {
        applied.push(`secret ${p.threadId} ${p.approvalId} ${p.decline ? 'decline' : 'saved'}`);
        return h.runner.answerSecret(p);
      },
      update: (p) => {
        applied.push(`update ${JSON.stringify(p)}`);
        return h.runner.update(p);
      },
      hibernateWhen: (p) => {
        applied.push(`hibernateWhen ${p.threadId} ${p.said}`);
        return h.runner.update({ threadId: p.threadId, snoozedUntil: '2026-11-08T00:00:00.000Z' });
      },
      markSeen: (id) => {
        applied.push(`markSeen ${id}`);
        return h.runner.markSeen(id, h.runner.get(id).lastSeq);
      },
      create: (p) => {
        applied.push(`create ${p.text} ${p.origin}${p.model ? ` ${p.model}` : ''}${p.effort ? ` ${p.effort}` : ''}`);
        return phoneCommands(h.runner).create(p);
      },
      share: (id, p) => {
        applied.push(`share ${id} ${p.access}${p.newLink ? ' new' : ''}`);
        return h.runner.share(id, p);
      },
    },
    version: '0.1.0+test',
    startedAt: '2026-10-27T00:00:00.000Z',
    clock: h.clock,
    log: opts.log ?? nullLogger,
    ...(opts.elsewhereThread ? { elsewhereThread: opts.elsewhereThread } : {}),
    post,
    subscriber,
    secretBox: h.runner.secrets,
  });
  return { h, sync, calls, push: (v) => onUpdate?.(v), applied, landed };
}

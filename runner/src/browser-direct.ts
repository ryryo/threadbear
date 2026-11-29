// Direct control belongs to the thread's own runner. This module binds each
// command and response to a single verified desktop WebSocket.
import { execFile as exec } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { lsofPids, type PeerSocket } from './peer.ts';

const execFile = promisify(exec);
const inspectOptions = { timeout: 4000, maxBuffer: 32768, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } };
const installedBundle = () => path.join(homedir(), 'Applications', 'Threadbear GPUI.app');
const REQUEST_MS = 12_000;
const IMAGE_LIMIT = 2 * 1024 * 1024;
const MAX_IN_FLIGHT = 24;
const tab = z.string().regex(/^tab-[a-f0-9]+-[0-9]+$/).max(80);
const ref = z.string().regex(/^[a-f0-9-]+:[0-9]+$/).max(80);
const url = z.string().max(3000).refine((value) => {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
  } catch {
    return false;
  }
}, 'Use an HTTP or HTTPS URL without credentials.');

export const browserRead = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('snapshot'), tab }),
  z.strictObject({ action: z.literal('screenshot'), tab }),
]);
export const browserAct = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('open'), url }),
  z.strictObject({ action: z.literal('navigate'), tab, url }),
  z.strictObject({ action: z.literal('click'), tab, ref }),
  z.strictObject({ action: z.literal('fill'), tab, ref, text: z.string().max(8000) }),
  z.strictObject({ action: z.literal('scroll'), tab, pixels: z.number().int().min(-3000).max(3000) }),
  z.strictObject({ action: z.literal('handoff'), tab }),
]);
export type BrowserCommand = z.infer<typeof browserRead> | z.infer<typeof browserAct>;
export type BrowserRequest = BrowserCommand & { id: string; thread: string; deadline: number };
export type BrowserResult = { status: 'done' | 'not_executed' | 'outcome_unknown'; reason?: string; png?: string } & Record<string, unknown>;
export type BrowserControl = (cmd: BrowserCommand, signal?: AbortSignal) => Promise<BrowserResult>;

export const notExecuted = (reason: string): BrowserResult => ({ status: 'not_executed', reason });
const unknownOutcome = (reason: string): BrowserResult => ({ status: 'outcome_unknown', reason });

type ProcessIdentity = { pid: number; started: string };
type CodeIdentity = { executable: string; hash: string };

/** Verify the code that actually owns the socket, including its generation. */
export async function identifyDesktopPeer(deps: {
  holder: () => Promise<ProcessIdentity | undefined>;
  process: (pid: number) => Promise<CodeIdentity | undefined>;
  bundle: () => Promise<CodeIdentity | undefined>;
}): Promise<boolean> {
  try {
    const before = await deps.holder();
    if (!before) return false;
    const [loaded, bundle] = await Promise.all([deps.process(before.pid), deps.bundle()]);
    if (!bundle || !loaded || loaded.executable !== bundle.executable || loaded.hash !== bundle.hash) return false;
    const after = await deps.holder();
    return after?.pid === before.pid && after.started === before.started;
  } catch {
    return false;
  }
}

function identity(details: string): CodeIdentity | undefined {
  const executable = /^Executable=(.+)$/m.exec(details)?.[1];
  const hash = /^CDHash=([a-f0-9]{40})$/im.exec(details)?.[1]?.toLowerCase();
  return executable && hash ? { executable, hash } : undefined;
}

const loopback = (addr: string) => addr === '::1' || addr === '127.0.0.1' || addr === '::ffff:127.0.0.1';

export async function attestDesktop(
  socket: PeerSocket, pid: number, bundlePath = installedBundle(),
): Promise<boolean> {
  if (process.platform !== 'darwin' || !loopback(socket.localAddress) || !loopback(socket.remoteAddress)
    || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  const executable = path.join(bundlePath, 'Contents', 'MacOS', 'threadbear-gpui');
  return identifyDesktopPeer({
    holder: async () => {
      const holders = await lsofPids(socket, 3000);
      if (holders.length !== 1 || holders[0] !== pid) return undefined;
      const started = (await execFile('/bin/ps', ['-p', String(pid), '-o', 'lstart='], inspectOptions)).stdout.trim();
      return started ? { pid, started } : undefined;
    },
    process: async () => {
      await execFile('/usr/bin/codesign', ['--verify', `+${pid}`], inspectOptions);
      const metadata = await execFile('/usr/bin/codesign', ['--display', '--verbose=4', `+${pid}`], inspectOptions);
      return identity(metadata.stderr);
    },
    bundle: async () => {
      if (await realpath(executable) !== executable) return undefined;
      const before = await stat(executable, { bigint: true });
      await execFile('/usr/bin/codesign', ['--verify', '--strict', bundlePath], inspectOptions);
      const metadata = await execFile('/usr/bin/codesign', ['--display', '--verbose=4', bundlePath], inspectOptions);
      const result = identity(metadata.stderr);
      const after = await stat(executable, { bigint: true });
      if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs) return undefined;
      return result?.executable === executable ? result : undefined;
    },
  });
}

const finished = z.literal('done');
const failed = z.strictObject({
  status: z.enum(['not_executed', 'outcome_unknown']), reason: z.string().max(500),
});
const success = {
  list: z.strictObject({
    status: finished, visibleTab: tab.nullable(),
    tabs: z.array(z.strictObject({
      id: tab, url: z.string().max(800), title: z.string().max(400).nullable(), human: z.boolean(),
    })).max(12),
  }),
  open: z.strictObject({ status: finished, tab }),
  navigate: z.strictObject({ status: finished, tab, navigating: z.literal(true) }),
  click: z.strictObject({ status: finished }),
  fill: z.strictObject({ status: finished }),
  scroll: z.strictObject({ status: finished }),
  handoff: z.strictObject({ status: finished, tab, human: z.literal(true) }),
  snapshot: z.strictObject({
    status: finished, text: z.string().max(8000), truncated: z.boolean(),
    elements: z.array(z.strictObject({
      ref, label: z.string().max(120), click: z.boolean(), fill: z.boolean(),
    })).max(120),
  }),
  screenshot: z.strictObject({
    status: finished,
    png: z.string().max(IMAGE_LIMIT).regex(/^iVBORw0KGgo[a-z0-9+/]*={0,2}$/i),
  }),
} satisfies Record<BrowserCommand['action'], z.ZodType>;

type Pending<T> = {
  desktop: T;
  mutation: boolean;
  action: BrowserCommand['action'];
  finish: (result: BrowserResult) => void;
};

export class DesktopBrowserBroker<T> {
  private pending = new Map<string, Pending<T>>();

  run(desktop: T, thread: string, cmd: BrowserCommand, signal: AbortSignal | undefined,
    send: (request: BrowserRequest) => void, cancel?: (id: string) => void): Promise<BrowserResult> {
    if (signal?.aborted) return Promise.resolve(notExecuted('The tool call was cancelled.'));
    if (this.pending.size >= MAX_IN_FLIGHT) return Promise.resolve(notExecuted('The app has too many pending browser commands.'));
    const id = randomUUID();
    const deadline = Date.now() + REQUEST_MS;
    const mutation = !['list', 'snapshot', 'screenshot'].includes(cmd.action);
    return new Promise((resolve) => {
      const aborted = () => {
        cancel?.(id);
        finish(mutation ? unknownOutcome('The command was cancelled after dispatch.') : notExecuted('The command was cancelled.'));
      };
      const finish = (result: BrowserResult) => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
        resolve(result);
      };
      const timer = setTimeout(() => {
        cancel?.(id);
        finish(mutation ? unknownOutcome('The app did not confirm the result.') : notExecuted('The app did not reply.'));
      }, REQUEST_MS);
      this.pending.set(id, { desktop, mutation, action: cmd.action, finish });
      signal?.addEventListener('abort', aborted, { once: true });
      try {
        send({ ...cmd, id, thread, deadline });
      } catch {
        finish(mutation ? unknownOutcome('The desktop delivery ended without an acknowledgement.') : notExecuted('The desktop is unavailable.'));
      }
    });
  }

  complete(desktop: T, id: string, value: unknown): boolean {
    const pending = this.pending.get(id);
    if (!pending || pending.desktop !== desktop || !value || typeof value !== 'object' || Array.isArray(value)) return false;
    const { status } = value as { status?: unknown };
    const schema = status === 'done' ? success[pending.action] : failed;
    const result = schema.safeParse(value);
    if (!result.success) return false;
    pending.finish(result.data);
    return true;
  }

  disconnected(desktop: T): void {
    for (const pending of this.pending.values()) {
      if (desktop !== pending.desktop) continue;
      pending.finish(pending.mutation ? unknownOutcome('The desktop disconnected after dispatch.') : notExecuted('The desktop disconnected.'));
    }
  }
}

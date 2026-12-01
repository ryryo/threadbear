// Exact owned-listener observation. This is the one place that runs a
// platform command, and it never scans more than the exact PIDs the caller
// proved it owns:
//
//   lsof -nP -a -p <exact pids> -iTCP -sTCP:LISTEN -F pcn
//
// The `-a` matters: without it lsof ORs `-p` and `-iTCP`, which would list
// every TCP listener on the machine. There is no port or port-range selector.
//
// T3 Code's PortScanner.ts at 46c0db9b2753a4b3501c039be16ff0bac8d86000
// scans first and resolves owners after (parseLsofOutput, withAgentOwners),
// and rechecks the process before a stop. This package has no stop; the
// collector takes the owner PIDs first, reads each start generation, asks only
// those PIDs, then reads the same generation again; a PID that changed hands
// contributes no row. The command/parser split follows its parseLsofOutput and
// test fixtures, while the bounds follow its lsof timeout and output budget.

import { execFile } from 'node:child_process';
import { lsofPath } from '../system-tools.ts';
import {
  devServerScopeState,
  listenerHostForUrl,
  ownedProcessProblem,
  sameProcessStart,
  safeProcessLabel,
} from './discovery.ts';
import { inspectProcessNow } from './process.ts';
import {
  LISTENER_PROBE_MAX_LISTENERS,
  LISTENER_PROBE_MAX_OUTPUT_BYTES,
  LISTENER_PROBE_MAX_OWNERS,
  LISTENER_PROBE_TIMEOUT_MS,
  refusalReason,
  type CollectOwnedListenersInput,
  type CollectOwnedListenersOptions,
  type DevServerRefusal,
  type DevServerRefusalCode,
  type ListenerCollection,
  type ListenerProbe,
  type ListenerProbeAbility,
  type ListenerProbeCommand,
  type LsofListenerRow,
  type OwnedDevServerObservation,
  type OwnedListenerProcess,
  type ProcessStart,
} from './types.ts';

const MIN_PID = 2;

function positive(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function validPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= MIN_PID;
}

function validStart(value: unknown): value is ProcessStart {
  if (typeof value !== 'object' || value === null) return false;
  const start = value as { lstart?: unknown; started?: unknown };
  return (
    typeof start.lstart === 'string' &&
    start.lstart.length > 0 &&
    (start.started === undefined || (typeof start.started === 'string' && start.started.length > 0))
  );
}

function refusal(code: DevServerRefusalCode): DevServerRefusal {
  return { code, reason: refusalReason(code) };
}

function unavailable(ability: ListenerProbeAbility, code: DevServerRefusalCode): ListenerCollection {
  return { state: 'unavailable', ability, observations: [], refusals: [refusal(code)] };
}

/** What this platform can do, said before any owner is checked. */
export function listenerProbeAbility(platform: NodeJS.Platform = process.platform): ListenerProbeAbility {
  if (platform === 'darwin') {
    return {
      supported: true,
      platform: 'darwin',
      method: 'lsof',
      selector: 'exact-pids',
      listeners: 'tcp-listen',
    };
  }
  const reason =
    platform === 'linux'
      ? 'Exact-PID listener observation through /proc is not implemented here.'
      : platform === 'win32'
        ? 'Windows listener observation is not implemented here.'
        : 'Exact owned-listener observation is implemented for macOS lsof only.';
  return { supported: false, platform, reason };
}

/** The exact command this collector would run, or null for no valid PIDs. */
export function buildListenerProbeCommand(
  pids: readonly number[],
  opts: {
    lsof?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    signal?: AbortSignal;
  } = {},
): ListenerProbeCommand | null {
  const exact = [...new Set(pids.filter(validPid))].sort((left, right) => left - right);
  if (exact.length === 0) return null;
  const command: ListenerProbeCommand = {
    command: opts.lsof ?? lsofPath(),
    // -a is not optional: it makes -p and -iTCP an AND, never a union.
    args: ['-nP', '-a', '-p', exact.join(','), '-iTCP', '-sTCP:LISTEN', '-F', 'pcn'],
    timeoutMs: positive(opts.timeoutMs, LISTENER_PROBE_TIMEOUT_MS),
    maxOutputBytes: positive(opts.maxOutputBytes, LISTENER_PROBE_MAX_OUTPUT_BYTES),
  };
  return opts.signal === undefined ? command : { ...command, signal: opts.signal };
}

/** One lsof `n` value, e.g. `*:5173`, `127.0.0.1:5174`, `[::1]:5175`. */
export function parseListenAddress(value: string): { host: string; port: number } | null {
  const text = value.trim().replace(/\s+\(LISTEN\)$/i, '');
  if (!text || text.includes('->')) return null;
  let host: string;
  let portText: string;
  if (text.startsWith('[')) {
    const close = text.indexOf(']');
    if (close < 0 || text[close + 1] !== ':') return null;
    host = text.slice(0, close + 1);
    portText = text.slice(close + 2);
  } else {
    const colon = text.lastIndexOf(':');
    if (colon <= 0) return null;
    host = text.slice(0, colon);
    portText = text.slice(colon + 1);
  }
  const port = Number(portText);
  if (!Number.isSafeInteger(port) || port <= 0 || port >= 65_536) return null;
  if (host === '::1') host = '[::1]';
  if (/\s/.test(host) || host.includes('/') || host.includes('->')) return null;
  return { host, port };
}

/**
 * lsof `-F pcn` output. Unknown field tags are ignored; a selected listener
 * field that can't be read fails the whole result rather than half a list.
 */
export function parseLsofListenerRows(raw: string): LsofListenerRow[] {
  const rows: LsofListenerRow[] = [];
  const seen = new Set<string>();
  let pid: number | null = null;
  let processName: string | null = null;

  for (const line of raw.split('\n')) {
    if (line.length === 0) continue;
    const tag = line.charAt(0);
    const value = line.slice(1);
    if (tag === 'p') {
      const next = Number(value);
      if (!validPid(next)) throw new Error('lsof listener output has an invalid process id');
      pid = next;
      processName = null;
      continue;
    }
    if (tag === 'c') {
      processName = value.trim() || null;
      continue;
    }
    if (tag !== 'n') continue;
    if (pid === null) throw new Error('lsof listener output has a name before its process');
    const address = parseListenAddress(value);
    if (address === null) throw new Error('lsof listener output has an invalid address');
    const key = `${pid}\u0000${address.host}\u0000${address.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ pid, processName, host: address.host, port: address.port });
  }
  return rows;
}

type Timed<T> = { ok: true; value: T } | { ok: false; timedOut: boolean };

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<Timed<T>> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, timedOut: true }), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve({ ok: true, value });
      },
      () => {
        clearTimeout(timer);
        resolve({ ok: false, timedOut: false });
      },
    );
  });
}

type ExecFailure = NodeJS.ErrnoException & {
  killed?: boolean;
  signal?: string;
  code?: number | string;
};

const defaultProbe: ListenerProbe = (request) =>
  new Promise((resolve) => {
    const options = {
      encoding: 'utf8' as const,
      timeout: request.timeoutMs,
      maxBuffer: request.maxOutputBytes,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    };
    execFile(request.command, request.args, options, (error, stdout, stderr) => {
      const failed = error as ExecFailure | null;
      resolve({
        code: error ? (typeof failed?.code === 'number' ? failed.code : null) : 0,
        stdout: typeof stdout === 'string' ? stdout : String(stdout ?? ''),
        stderr: typeof stderr === 'string' ? stderr : String(stderr ?? ''),
        timedOut: Boolean(failed && (failed.killed === true || failed.signal === 'SIGTERM' || failed.signal === 'SIGKILL')),
        overflowed: Boolean(
          failed && /maxbuffer|max buffer|ENOBUFS|ERR_CHILD_PROCESS_STDIO_MAXBUFFER/i.test(`${failed.code ?? ''} ${failed.message}`),
        ),
      });
    });
  });

function sameOwner(left: OwnedListenerProcess, right: OwnedListenerProcess): boolean {
  return (
    left.process.pid === right.process.pid &&
    sameProcessStart(left.process.start, right.process.start) &&
    left.runner.id === right.runner.id &&
    left.runner.pid === right.runner.pid &&
    left.worktree.key === right.worktree.key &&
    left.executionHost.id === right.executionHost.id &&
    left.executionHost.kind === right.executionHost.kind &&
    left.owner.kind === right.owner.kind &&
    left.owner.threadId === right.owner.threadId &&
    (left.owner.terminalId ?? null) === (right.owner.terminalId ?? null)
  );
}

async function readStart(
  inspect: (pid: number) => ProcessStart | null | Promise<ProcessStart | null>,
  pid: number,
): Promise<ProcessStart | null> {
  try {
    const start = await inspect(pid);
    return validStart(start) ? start : null;
  } catch {
    return null;
  }
}

function validRow(value: unknown): value is LsofListenerRow {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as { pid?: unknown; processName?: unknown; host?: unknown; port?: unknown };
  return (
    validPid(row.pid) &&
    (row.processName === undefined || row.processName === null || typeof row.processName === 'string') &&
    typeof row.host === 'string' &&
    typeof row.port === 'number' &&
    Number.isSafeInteger(row.port) &&
    row.port > 0 &&
    row.port < 65_536
  );
}

type AcceptedRow = {
  pid: number;
  processName: string | null;
  host: string;
  port: number;
  start: ProcessStart;
};

function hostRank(host: string): number {
  if (host === 'localhost') return 0;
  if (host === '127.0.0.1') return 1;
  return 2;
}

/**
 * Production-callable collection for the parent's authorized owner list.
 * It never accepts a port range or scans a process it wasn't given.
 */
export async function collectOwnedListeners(
  input: CollectOwnedListenersInput,
  options: CollectOwnedListenersOptions = {},
): Promise<ListenerCollection> {
  const platform = options.platform ?? process.platform;
  const ability = listenerProbeAbility(platform);
  if (!ability.supported) return unavailable(ability, 'platform-unsupported');
  if (options.signal?.aborted) return unavailable(ability, 'cancelled');

  const scopeState = devServerScopeState(input.scope);
  if (scopeState === 'invalid-scope') return unavailable(ability, 'invalid-scope');
  if (scopeState === 'remote-unsupported') return unavailable(ability, 'remote-unsupported');

  if (!Array.isArray(input.owners)) return unavailable(ability, 'invalid-observation');
  const maxOwners = positive(options.maxOwners, LISTENER_PROBE_MAX_OWNERS);
  if (input.owners.length > maxOwners) return unavailable(ability, 'too-many-owners');

  const timeoutMs = positive(options.timeoutMs, LISTENER_PROBE_TIMEOUT_MS);
  const maxOutputBytes = positive(options.maxOutputBytes, LISTENER_PROBE_MAX_OUTPUT_BYTES);
  const maxListeners = positive(options.maxListeners, LISTENER_PROBE_MAX_LISTENERS);
  const inspect = options.inspectProcess ?? inspectProcessNow;
  const now = options.now ?? (() => Date.now());
  const refusals: DevServerRefusal[] = [];

  const byPid = new Map<number, OwnedListenerProcess>();
  const ambiguousPids = new Set<number>();
  for (const owner of input.owners) {
    const problem = ownedProcessProblem(input.scope, owner);
    if (problem !== null) {
      refusals.push(refusal(problem));
      continue;
    }
    const existing = byPid.get(owner.process.pid);
    if (existing === undefined) {
      byPid.set(owner.process.pid, owner);
      continue;
    }
    if (sameOwner(existing, owner)) continue;
    ambiguousPids.add(owner.process.pid);
    refusals.push(refusal('ambiguous-owner'));
  }
  for (const pid of ambiguousPids) byPid.delete(pid);

  // Generation before: the owner must still be the process the caller named.
  const before = new Map<number, ProcessStart>();
  for (const [pid, owner] of byPid) {
    const start = await readStart(inspect, pid);
    if (start === null) {
      refusals.push(refusal('absent-owner'));
      byPid.delete(pid);
      continue;
    }
    if (!sameProcessStart(owner.process.start, start)) {
      refusals.push(refusal('stale-owner'));
      byPid.delete(pid);
      continue;
    }
    before.set(pid, start);
  }
  if (byPid.size === 0) return { state: 'ready', ability, observations: [], refusals };

  const pids = [...byPid.keys()].sort((left, right) => left - right);
  let rows: readonly LsofListenerRow[];

  if (options.listenerRows !== undefined) {
    if (options.signal?.aborted) return unavailable(ability, 'cancelled');
    const result = await withTimeout(
      options.listenerRows({
        pids,
        timeoutMs,
        maxListeners,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }),
      timeoutMs,
    );
    if (!result.ok) return unavailable(ability, result.timedOut ? 'probe-timeout' : 'probe-failed');
    if (options.signal?.aborted) return unavailable(ability, 'cancelled');
    if (!Array.isArray(result.value) || !result.value.every(validRow)) {
      return unavailable(ability, 'probe-malformed');
    }
    rows = result.value;
  } else {
    const command = buildListenerProbeCommand(pids, {
      lsof: options.lsof,
      timeoutMs,
      maxOutputBytes,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (command === null) return { state: 'ready', ability, observations: [], refusals };
    const result = await withTimeout((options.probe ?? defaultProbe)(command), timeoutMs);
    if (!result.ok) return unavailable(ability, result.timedOut ? 'probe-timeout' : 'probe-failed');
    if (options.signal?.aborted) return unavailable(ability, 'cancelled');
    const probe = result.value;
    if (typeof probe !== 'object' || probe === null) return unavailable(ability, 'probe-malformed');
    if (probe.timedOut) return unavailable(ability, 'probe-timeout');
    if (typeof probe.stdout !== 'string') return unavailable(ability, 'probe-malformed');
    if (probe.stderr !== undefined && typeof probe.stderr !== 'string') {
      return unavailable(ability, 'probe-malformed');
    }
    if (probe.overflowed || probe.stdout.length > maxOutputBytes) {
      return unavailable(ability, 'probe-output-limit');
    }
    // lsof exits 1 when it has no matching file; with selected fields but no
    // rows that is an empty answer. Any partial output on an error is a
    // failed look, never half a server list.
    if (
      probe.code !== 0 &&
      !(probe.code === 1 && probe.stdout.trim() === '' && (probe.stderr ?? '').trim() === '')
    ) {
      return unavailable(ability, 'probe-failed');
    }
    try {
      rows = parseLsofListenerRows(probe.stdout);
    } catch {
      return unavailable(ability, 'probe-malformed');
    }
  }

  if (rows.length > maxListeners) return unavailable(ability, 'too-many-listeners');

  // Generation after: a PID reused during the probe contributes nothing.
  const after = new Map<number, ProcessStart>();
  for (const pid of byPid.keys()) {
    const start = await readStart(inspect, pid);
    if (start === null) {
      refusals.push(refusal('absent-owner'));
      continue;
    }
    if (!sameProcessStart(before.get(pid)!, start)) {
      refusals.push(refusal('stale-owner'));
      continue;
    }
    after.set(pid, start);
  }

  const accepted: AcceptedRow[] = [];
  for (const row of rows) {
    const owner = byPid.get(row.pid);
    if (owner === undefined) {
      refusals.push(refusal('unexpected-owner'));
      continue;
    }
    const start = after.get(row.pid);
    if (start === undefined) continue; // absent/stale was already refused
    const host = listenerHostForUrl(row.host);
    if (host === null) {
      refusals.push(refusal('invalid-listener'));
      continue;
    }
    accepted.push({
      pid: row.pid,
      processName: row.processName ?? null,
      host,
      port: row.port,
      start,
    });
  }

  // One process can be listed on both 127.0.0.1 and [::1] for one port; that
  // is one listener, not two. Prefer the spelling a browser resolves most
  // reliably.
  const byEndpoint = new Map<string, AcceptedRow>();
  for (const row of accepted) {
    const key = `${row.pid}\u0000${row.port}`;
    const existing = byEndpoint.get(key);
    if (existing === undefined || hostRank(row.host) < hostRank(existing.host)) {
      byEndpoint.set(key, row);
    }
  }
  const unique = [...byEndpoint.values()];

  // Two processes on one port are ambiguous, whichever host spelling each
  // used. The catalog would refuse them too; the collector declines to hand
  // them on at all.
  const ports = new Map<number, Set<number>>();
  for (const row of unique) {
    const owners = ports.get(row.port);
    if (owners) owners.add(row.pid);
    else ports.set(row.port, new Set([row.pid]));
  }
  const ambiguousPorts = new Set([...ports].filter(([, owners]) => owners.size > 1).map(([port]) => port));
  if (ambiguousPorts.size > 0) {
    refusals.push(...[...ambiguousPorts].map(() => refusal('ambiguous')));
  }

  const observedAt = now();
  if (!Number.isFinite(observedAt)) return unavailable(ability, 'probe-failed');
  const observations: OwnedDevServerObservation[] = [];
  for (const row of unique) {
    if (ambiguousPorts.has(row.port)) continue;
    const owner = byPid.get(row.pid)!;
    const name = safeProcessLabel(row.processName || owner.process.name);
    observations.push({
      runner: owner.runner,
      executionHost: owner.executionHost,
      worktree: owner.worktree,
      owner: owner.owner,
      process: {
        pid: row.pid,
        start: row.start,
        ...(name === null ? {} : { name }),
      },
      listener: { host: row.host, port: row.port },
      observedAt,
    });
  }

  return { state: 'ready', ability, observations, refusals };
}

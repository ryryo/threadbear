// The pure part: one observation list in, one bounded list of candidates out.
// No processes are started and no ports are scanned here. The class in
// catalog.ts adds the live process-start recheck and the Browser/launcher
// handoff.

import { createHash } from 'node:crypto';
import { sameStart } from '../proc.ts';
import { redactSecrets } from '../redaction.ts';
import { isLoopbackHost } from '../secure-url.ts';
import {
  DEV_SERVER_CLOCK_SKEW_MS,
  DEV_SERVER_TTL_MS,
  MAX_DEV_SERVERS,
  refusalReason,
  type DevServerDiscoveryBuild,
  type DevServerDiscoveryState,
  type DevServerOwner,
  type DevServerRecord,
  type DevServerRefusal,
  type DevServerRefusalCode,
  type DevServerScope,
  type DiscoveredDevServer,
  type ExecutionHostIdentity,
  type OwnedDevServerObservation,
  type OwnedListener,
  type OwnedProcessIdentity,
  type ProcessStart,
  type RunnerIdentity,
  type WorktreeIdentity,
} from './types.ts';

export type { DevServerDiscoveryBuild, DevServerRecord } from './types.ts';

const OWNER_KINDS: ReadonlySet<string> = new Set(['agent', 'terminal', 'pty']);
const HOST_KINDS: ReadonlySet<string> = new Set(['local', 'remote']);
const PROTOCOLS: ReadonlySet<string> = new Set(['http', 'https']);
const WILDCARD_HOSTS: ReadonlySet<string> = new Set(['*', '0.0.0.0', '::', '[::]']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validStart(value: unknown): value is ProcessStart {
  if (!isRecord(value) || !nonEmpty(value.lstart)) return false;
  return value.started === undefined || (typeof value.started === 'string' && value.started.length > 0);
}

function validRunner(value: unknown): value is RunnerIdentity {
  return (
    isRecord(value) &&
    nonEmpty(value.id) &&
    typeof value.pid === 'number' &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 1 &&
    validStart(value.process)
  );
}

function validExecutionHost(value: unknown): value is ExecutionHostIdentity {
  return isRecord(value) && nonEmpty(value.id) && typeof value.kind === 'string' && HOST_KINDS.has(value.kind);
}

function validWorktree(value: unknown): value is WorktreeIdentity {
  return isRecord(value) && nonEmpty(value.key);
}

function validOwner(value: unknown): value is DevServerOwner {
  if (!isRecord(value) || typeof value.kind !== 'string' || !OWNER_KINDS.has(value.kind)) return false;
  if (!nonEmpty(value.threadId)) return false;
  if (value.terminalId !== null && value.terminalId !== undefined && !nonEmpty(value.terminalId)) return false;
  if ((value.kind === 'terminal' || value.kind === 'pty') && !nonEmpty(value.terminalId)) return false;
  return true;
}

function validProcess(value: unknown): value is OwnedProcessIdentity {
  return (
    isRecord(value) &&
    typeof value.pid === 'number' &&
    Number.isSafeInteger(value.pid) &&
    value.pid > 1 &&
    validStart(value.start) &&
    (value.name === undefined || typeof value.name === 'string')
  );
}

function validListener(value: unknown): value is OwnedListener {
  if (!isRecord(value) || !nonEmpty(value.host)) return false;
  if (
    typeof value.port !== 'number' ||
    !Number.isSafeInteger(value.port) ||
    value.port <= 0 ||
    value.port >= 65_536
  ) {
    return false;
  }
  return value.protocol === undefined || (typeof value.protocol === 'string' && PROTOCOLS.has(value.protocol));
}

function validScope(scope: DevServerScope): boolean {
  return (
    isRecord(scope) &&
    validRunner(scope.runner) &&
    validExecutionHost(scope.executionHost) &&
    validWorktree(scope.worktree) &&
    (scope.threadId === undefined || nonEmpty(scope.threadId))
  );
}

export function devServerScopeState(scope: DevServerScope): DevServerDiscoveryState {
  if (!validScope(scope)) return 'invalid-scope';
  return scope.executionHost.kind === 'remote' ? 'remote-unsupported' : 'ready';
}

export function sameProcessStart(recorded: ProcessStart, observed: ProcessStart): boolean {
  // proc.ts's sameStart is the Runner's one definition of a recycled PID:
  // Linux's boot id and /proc ticks when both sides have them, otherwise the
  // platform start time.
  return sameStart(recorded, {
    pgid: 0,
    command: '',
    lstart: observed.lstart,
    ...(observed.started === undefined ? {} : { started: observed.started }),
  });
}

/** A loopback spelling a browser can use, or null for every other host. */
export function listenerHostForUrl(raw: string): string | null {
  const host = raw.trim().toLowerCase();
  if (WILDCARD_HOSTS.has(host)) return 'localhost';
  if (host === '::1') return '[::1]';
  if (host === 'localhost' || host === '[::1]') return host;
  if (host.startsWith('[')) {
    try {
      const url = new URL(`http://${host}`);
      if (url.hostname === '[::1]') return '[::1]';
    } catch {
      // Not an address a browser can open.
    }
    return null;
  }
  return isLoopbackHost(host) ? host : null;
}

function protocolFor(listener: OwnedListener): 'http' | 'https' {
  if (listener.protocol === 'http' || listener.protocol === 'https') return listener.protocol;
  // An unlabelled 443/8443 listener is nearly always TLS; every other port
  // keeps T3's plain-HTTP default for owned listeners.
  return listener.port === 443 || listener.port === 8443 ? 'https' : 'http';
}

function urlFor(protocol: 'http' | 'https', host: string, port: number): string | null {
  const raw = `${protocol}://${host}:${port}`;
  try {
    const url = new URL(raw);
    if (url.protocol !== `${protocol}:` || url.username || url.password) return null;
    if (url.pathname !== '/' || url.search || url.hash) return null;
    return raw;
  } catch {
    return null;
  }
}

export function safeProcessLabel(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned) return null;
  // A process label is one word; a command line or path could carry a home
  // directory or a credential, so only the first word's basename survives.
  const first = cleaned.split(/\s+/, 1)[0] ?? '';
  const base = first.split(/[\\/]/).pop() ?? first;
  const redacted = redactSecrets(base).text.trim();
  return redacted ? redacted.slice(0, 60) : null;
}

function candidateId(
  scope: DevServerScope,
  observation: OwnedDevServerObservation,
  protocol: 'http' | 'https',
  port: number,
): string {
  const seed = [
    scope.runner.id,
    scope.runner.pid,
    scope.runner.process.lstart,
    scope.runner.process.started ?? '',
    scope.worktree.key,
    observation.owner.kind,
    observation.owner.threadId,
    observation.owner.terminalId ?? '',
    observation.process.pid,
    observation.process.start.lstart,
    observation.process.start.started ?? '',
    protocol,
    port,
  ].join('\u0000');
  return `srv_${createHash('sha256').update(seed).digest('hex').slice(0, 24)}`;
}

function refusal(code: DevServerRefusalCode): DevServerRefusal {
  return { code, reason: refusalReason(code) };
}

type Classification =
  | { ok: true; record: DevServerRecord }
  | { ok: false; code: DevServerRefusalCode };

/** The ownership fields shared by an observation and a collector input. */
export type OwnedProcessScope = Pick<
  OwnedDevServerObservation,
  'runner' | 'executionHost' | 'worktree' | 'owner' | 'process'
>;

/**
 * Everything proven about ownership before a listener is considered. The
 * collector uses this before it runs a probe, so a foreign or stale process
 * is never passed to lsof.
 */
export function ownedProcessProblem(
  scope: DevServerScope,
  raw: OwnedProcessScope,
): DevServerRefusalCode | null {
  const scopeState = devServerScopeState(scope);
  if (scopeState !== 'ready') {
    return scopeState === 'remote-unsupported' ? 'remote-unsupported' : 'invalid-scope';
  }
  if (!isRecord(raw)) return 'invalid-observation';

  if (!validRunner(raw.runner)) return 'invalid-observation';
  if (raw.runner.id !== scope.runner.id) return 'other-runner';
  if (raw.runner.pid !== scope.runner.pid) return 'stale-runner';
  if (!sameProcessStart(scope.runner.process, raw.runner.process)) return 'stale-runner';

  if (!validExecutionHost(raw.executionHost)) return 'invalid-observation';
  if (raw.executionHost.kind === 'remote') return 'remote-unsupported';
  if (raw.executionHost.kind !== 'local') return 'invalid-observation';
  if (raw.executionHost.id !== scope.executionHost.id) return 'other-host';

  if (!validWorktree(raw.worktree)) return 'invalid-observation';
  if (raw.worktree.key !== scope.worktree.key) return 'other-worktree';

  if (!validOwner(raw.owner)) return 'invalid-owner';
  if (scope.threadId !== undefined && raw.owner.threadId !== scope.threadId) return 'other-thread';

  if (!validProcess(raw.process)) return 'invalid-observation';
  if (raw.process.pid === scope.runner.pid) return 'invalid-process';
  return null;
}

function classify(
  scope: DevServerScope,
  raw: OwnedDevServerObservation,
  at: number,
  ttlMs: number,
): Classification {
  const ownership = ownedProcessProblem(scope, raw);
  if (ownership !== null) return { ok: false, code: ownership };

  if (!validListener(raw.listener)) return { ok: false, code: 'invalid-listener' };
  const host = listenerHostForUrl(raw.listener.host);
  if (host === null) return { ok: false, code: 'invalid-listener' };
  const protocol = protocolFor(raw.listener);
  const url = urlFor(protocol, host, raw.listener.port);
  if (url === null) return { ok: false, code: 'invalid-listener' };

  if (
    typeof raw.observedAt !== 'number' ||
    !Number.isFinite(raw.observedAt) ||
    raw.observedAt < 0
  ) {
    return { ok: false, code: 'invalid-observation' };
  }
  if (raw.observedAt > at + DEV_SERVER_CLOCK_SKEW_MS) {
    return { ok: false, code: 'future-observation' };
  }
  if (at - raw.observedAt > ttlMs) return { ok: false, code: 'expired' };

  const view: DiscoveredDevServer = Object.freeze({
    id: candidateId(scope, raw, protocol, raw.listener.port),
    url,
    port: raw.listener.port,
    protocol,
    owner: raw.owner.kind as DiscoveredDevServer['owner'],
    threadId: raw.owner.threadId,
    terminalId: raw.owner.terminalId ?? null,
    processName: safeProcessLabel(raw.process.name),
    observedAt: raw.observedAt,
    expiresAt: raw.observedAt + ttlMs,
  });
  return {
    ok: true,
    record: {
      view,
      pid: raw.process.pid,
      start: raw.process.start,
      host,
      port: raw.listener.port,
      protocol,
      observedAt: raw.observedAt,
      expiresAt: raw.observedAt + ttlMs,
    },
  };
}

function hostRank(record: DevServerRecord): number {
  if (record.host === 'localhost') return 0;
  if (record.host === '127.0.0.1') return 1;
  return 2;
}

function samePortOwner(left: DevServerRecord, right: DevServerRecord): boolean {
  return (
    left.pid === right.pid &&
    sameProcessStart(left.start, right.start) &&
    left.view.owner === right.view.owner &&
    left.view.threadId === right.view.threadId &&
    left.view.terminalId === right.view.terminalId &&
    left.protocol === right.protocol
  );
}

/**
 * Filters already-known observations to one Runner/worktree/local host.
 * Duplicate reports of the same process and port collapse; different
 * processes or owners claiming one port are all refused rather than one
 * being picked by accident.
 */
export function buildDevServerDiscovery(
  scope: DevServerScope,
  observations: readonly OwnedDevServerObservation[],
  at: number,
  ttlMs = scope.ttlMs ?? DEV_SERVER_TTL_MS,
): DevServerDiscoveryBuild {
  const state = devServerScopeState(scope);
  if (state !== 'ready') {
    return {
      state,
      records: [],
      refusals: [refusal(state === 'invalid-scope' ? 'invalid-scope' : 'remote-unsupported')],
    };
  }

  const now = Number.isFinite(at) ? at : Date.now();
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEV_SERVER_TTL_MS;
  const accepted: DevServerRecord[] = [];
  const refusals: DevServerRefusal[] = [];
  const known = Array.isArray(observations) ? observations : [];
  if (!Array.isArray(observations)) refusals.push(refusal('invalid-observation'));

  for (const observation of known) {
    const found = classify(scope, observation, now, ttl);
    if (found.ok) accepted.push(found.record);
    else refusals.push(refusal(found.code));
  }

  const byPort = new Map<number, DevServerRecord[]>();
  for (const record of accepted) {
    const list = byPort.get(record.port);
    if (list) list.push(record);
    else byPort.set(record.port, [record]);
  }

  const records: DevServerRecord[] = [];
  for (const list of byPort.values()) {
    list.sort((left, right) => hostRank(left) - hostRank(right));
    const distinct = list.filter(
      (record, index) => list.findIndex((other) => samePortOwner(record, other)) === index,
    );
    if (distinct.length !== 1) {
      refusals.push(refusal('ambiguous'));
      continue;
    }
    records.push(distinct[0]!);
  }

  records.sort((left, right) => left.port - right.port || left.view.url.localeCompare(right.view.url));
  if (records.length > MAX_DEV_SERVERS) {
    records.length = MAX_DEV_SERVERS;
    refusals.push(refusal('too-many'));
  }

  return { state, records, refusals };
}

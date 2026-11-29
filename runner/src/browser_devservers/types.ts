// Typed, bounded dev-server discovery for the current Runner and worktree.
//
// The scanner in T3 Code lists every listener and then decides which process
// the Runner or one of its terminals owns. This module does not enumerate:
// the caller supplies only processes it already knows (an agent CLI, a
// terminal/pty, or a process that terminal reported), each with the process
// start identity that proc.ts uses, and the module filters them against one
// Runner, one worktree and one local execution host. collector.ts may then
// ask lsof about exactly those proven PIDs with listener-only selectors; it
// never scans the process table for listeners. Opening goes through
// browser-direct.ts's own BrowserControl, so the parent integration has one
// route rather than a second browser opener.
//
// T3 Code PortScanner.ts at 46c0db9b2753a4b3501c039be16ff0bac8d86000:
//   https://github.com/pingdotgg/t3code/blob/46c0db9b2753a4b3501c039be16ff0bac8d86000/apps/server/src/preview/PortScanner.ts
//   isOwned, parseLsofOutput, withAgentOwners, stoppableProcessGroup,
//   signalUntilStopped and its tests. Copyright (c) 2026 T3 Tools Inc. (MIT;
//   see T3-LICENSE).
// T3 Code useDiscoveredLocalServers.ts/tests at the same commit:
//   https://github.com/pingdotgg/t3code/blob/46c0db9b2753a4b3501c039be16ff0bac8d86000/apps/web/src/components/preview/useDiscoveredLocalServers.ts
//   loopback canonical keys and stable port ordering. Copyright (c) 2026 T3
//   Tools Inc. (MIT; see T3-LICENSE).
// Orca at 1d0435cbba5ac4665fe71b2db2e3486fb2920005:
//   https://github.com/stablyai/orca/blob/1d0435cbba5ac4665fe71b2db2e3486fb2920005/src/main/ports/local-workspace-port-attribution.ts
//   local-workspace-port-scanner.ts, the browser new-tab server rows, and the
//   browser network execution routes. The useful pieces are owner binding,
//   stale/partial metadata refusal, loopback URL construction, and refusing
//   to present another host's server as this host's. Copyright (c) 2026
//   Lovecast Inc. (MIT; see ORCA-LICENSE).

import type { BrowserControl, BrowserResult } from '../browser-direct.ts';

/** Older than the last poll plus one interval is not evidence of a live server. */
export const DEV_SERVER_TTL_MS = 30_000;
/** A process clock can be a little ahead, but not enough to keep a stale row alive. */
export const DEV_SERVER_CLOCK_SKEW_MS = 5_000;
/** A display bound, so a broken observer cannot flood a tool result. */
export const MAX_DEV_SERVERS = 100;
/** Exact-PID lsof gets the same order of time as T3's 5 s listener read. */
export const LISTENER_PROBE_TIMEOUT_MS = 5_000;
/** Partial lsof output could hide another listener on an owned port. */
export const LISTENER_PROBE_MAX_OUTPUT_BYTES = 1024 * 1024;
/** One command's -p list stays readable and cheap to validate. */
export const LISTENER_PROBE_MAX_OWNERS = 64;
/** A bound on rows from one probe. */
export const LISTENER_PROBE_MAX_LISTENERS = 200;

/**
 * The same identity proc.ts records: `lstart` on every platform, plus Linux's
 * boot id and /proc start ticks when available. A PID without this is not an
 * identity and is never treated as one.
 */
export type ProcessStart = { lstart: string; started?: string };

/** This Runner process. A restart makes an older observation stale. */
export type RunnerIdentity = {
  id: string;
  pid: number;
  process: ProcessStart;
};

/**
 * `local` is this Runner's own machine. `remote` is deliberately visible in
 * the type so the caller can say "not here"; no remote route is implemented
 * (W10 has not landed, and there is no real remote check yet).
 */
export type ExecutionHostKind = 'local' | 'remote';

export type ExecutionHostIdentity = {
  id: string;
  kind: ExecutionHostKind;
};

/** An opaque worktree key (a realpath, a Runner id, or a hash): never shown to a model. */
export type WorktreeIdentity = { key: string };

export type DevServerOwnerKind = 'agent' | 'terminal' | 'pty';

export type DevServerOwner = {
  kind: DevServerOwnerKind;
  threadId: string;
  /** Required for a terminal/pty owner; null for an agent process. */
  terminalId: string | null;
};

/** A process the Runner or a terminal already owns, not something found by scanning. */
export type OwnedProcessIdentity = {
  pid: number;
  start: ProcessStart;
  /** A short process label such as "node"; never a command line or path. */
  name?: string;
};

export type OwnedListener = {
  /** What the socket is bound to: loopback, a wildcard, or an address to reject. */
  host: string;
  port: number;
  protocol?: 'http' | 'https';
};

/**
 * One observation from an already-known owner. A single process may produce
 * several, one per listening port.
 */
export type OwnedDevServerObservation = {
  runner: RunnerIdentity;
  executionHost: ExecutionHostIdentity;
  worktree: WorktreeIdentity;
  owner: DevServerOwner;
  process: OwnedProcessIdentity;
  listener: OwnedListener;
  /** When the owner/liveness evidence was read; not when the port was opened. */
  observedAt: number;
};

/** The one Runner, worktree and execution host this catalog is allowed to show. */
export type DevServerScope = {
  runner: RunnerIdentity;
  executionHost: ExecutionHostIdentity;
  worktree: WorktreeIdentity;
  /** Optional extra binding when a worktree holds more than one thread. */
  threadId?: string;
  ttlMs?: number;
};

/** What a tool may show or open. No PID and no worktree path. */
export type DiscoveredDevServer = {
  /** Opaque, stable while the same process owns the same port. */
  id: string;
  url: string;
  port: number;
  protocol: 'http' | 'https';
  owner: DevServerOwnerKind;
  threadId: string;
  terminalId: string | null;
  processName: string | null;
  observedAt: number;
  expiresAt: number;
};

/** Internal record: the public row plus the identity a live recheck needs. */
export type DevServerRecord = {
  view: DiscoveredDevServer;
  pid: number;
  start: ProcessStart;
  host: string;
  port: number;
  protocol: 'http' | 'https';
  observedAt: number;
  expiresAt: number;
};

export type DevServerDiscoveryBuild = {
  state: DevServerDiscoveryState;
  records: DevServerRecord[];
  refusals: DevServerRefusal[];
};

export type DevServerDiscoveryState = 'ready' | 'remote-unsupported' | 'invalid-scope';

export type DevServerRefusalCode =
  | 'other-runner'
  | 'stale-runner'
  | 'remote-unsupported'
  | 'other-host'
  | 'other-worktree'
  | 'other-thread'
  | 'invalid-observation'
  | 'invalid-owner'
  | 'invalid-process'
  | 'invalid-listener'
  | 'future-observation'
  | 'expired'
  | 'ambiguous'
  | 'too-many'
  | 'unknown'
  | 'gone'
  | 'reused'
  | 'unavailable'
  | 'invalid-scope'
  | 'cancelled'
  | 'browser-failed'
  | 'launcher-refused'
  | 'failed'
  | 'platform-unsupported'
  | 'probe-failed'
  | 'probe-timeout'
  | 'probe-output-limit'
  | 'probe-malformed'
  | 'too-many-owners'
  | 'too-many-listeners'
  | 'absent-owner'
  | 'stale-owner'
  | 'ambiguous-owner'
  | 'unexpected-owner';

export type DevServerRefusal = {
  code: DevServerRefusalCode;
  /** Static, value-free text safe to show and log. */
  reason: string;
};

export type DevServerDiscovery = {
  state: DevServerDiscoveryState;
  servers: readonly DiscoveredDevServer[];
  refusals: readonly DevServerRefusal[];
};

export type DevServerCheckStatus =
  | 'unknown'
  | 'expired'
  | 'gone'
  | 'reused'
  | 'remote-unsupported'
  | 'invalid-scope'
  | 'unavailable'
  | 'cancelled';

export type DevServerCheck =
  | { status: 'ok'; server: DiscoveredDevServer }
  | { status: DevServerCheckStatus; reason: string };

export type OpenDiscoveredServerResult =
  | { status: 'opened'; server: DiscoveredDevServer; result: BrowserResult }
  | { status: 'browser-refused'; server: DiscoveredDevServer; result: BrowserResult }
  | { status: 'refused'; code: DevServerCheckStatus | 'browser-failed'; reason: string };

/**
 * One already-known owner process whose listeners may be observed. The
 * caller supplies the process start it recorded; the collector reads the same
 * generation before and after the probe and refuses a changed one.
 */
export type OwnedListenerProcess = {
  runner: RunnerIdentity;
  executionHost: ExecutionHostIdentity;
  worktree: WorktreeIdentity;
  owner: DevServerOwner;
  process: OwnedProcessIdentity;
};

/** What this platform can do for exact owned-listener observation. */
export type ListenerProbeAbility =
  | {
      supported: true;
      platform: 'darwin';
      method: 'lsof';
      selector: 'exact-pids';
      listeners: 'tcp-listen';
    }
  | { supported: false; platform: NodeJS.Platform; reason: string };

export type ListenerProbeCommand = {
  command: string;
  args: string[];
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
};

export type ListenerProbeResult = {
  code: number | null;
  stdout: string;
  stderr?: string;
  timedOut?: boolean;
  overflowed?: boolean;
};

/** A command seam. The default runs the fixed-path lsof; tests inject it. */
export type ListenerProbe = (command: ListenerProbeCommand) => Promise<ListenerProbeResult>;

/** A structured-result seam for a CEF host probe; no shell or second launcher. */
export type ListenerRowsRequest = {
  pids: readonly number[];
  timeoutMs: number;
  maxListeners: number;
  signal?: AbortSignal;
};

export type ListenerRowsProbe = (
  request: ListenerRowsRequest,
) => Promise<readonly LsofListenerRow[]>;

export type LsofListenerRow = {
  pid: number;
  processName: string | null;
  host: string;
  port: number;
};

export type CollectOwnedListenersInput = {
  scope: DevServerScope;
  owners: readonly OwnedListenerProcess[];
};

export type CollectOwnedListenersOptions = {
  platform?: NodeJS.Platform;
  /** Fixed lsof path; the default is handover.ts's lsofPath(). */
  lsof?: string;
  /** Command seam; ignored when listenerRows is supplied. */
  probe?: ListenerProbe;
  /** Structured-result seam, for a CEF host probe or an isolated fixture. */
  listenerRows?: ListenerRowsProbe;
  inspectProcess?: InspectProcess;
  now?: () => number;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxOwners?: number;
  maxListeners?: number;
};

export type ListenerCollection = {
  state: 'ready' | 'unavailable';
  ability: ListenerProbeAbility;
  /**
   * Internal: pass to catalog.observe. Never serialize these (they carry the
   * scope and process identity the catalog needs); the catalog's public rows
   * are the user-facing form.
   */
  observations: readonly OwnedDevServerObservation[];
  refusals: readonly DevServerRefusal[];
};

/**
 * What an existing launcher receives. It holds the minimum needed to signal
 * one process, never a group or an arbitrary caller-supplied PID. `verify`
 * must be called immediately before the signal: the module rechecks before
 * handoff, and the launcher rechecks once more at the point of dispatch.
 */
export type OwnedStopTarget = {
  readonly pid: number;
  readonly start: ProcessStart;
  readonly port: number;
  readonly protocol: 'http' | 'https';
  readonly runnerId: string;
  readonly worktreeKey: string;
  readonly threadId: string;
  readonly terminalId: string | null;
  readonly owner: DevServerOwnerKind;
  readonly verify: () => Promise<boolean>;
};

export type StopLauncherResult =
  | { status: 'stopped' }
  | { status: 'not-found' }
  | { status: 'refused' }
  | { status: 'failed' };

/** The Runner's existing launcher, not a generic kill API. */
export type StopDiscoveredServerLauncher = {
  stop(target: OwnedStopTarget): Promise<StopLauncherResult>;
};

export type StopDiscoveredServerResult =
  | { status: 'stopped'; server: DiscoveredDevServer }
  | { status: 'refused'; code: DevServerRefusalCode; reason: string }
  | { status: 'launcher-refused'; server: DiscoveredDevServer; code: 'launcher-refused'; reason: string }
  | { status: 'failed'; server: DiscoveredDevServer; code: 'failed'; reason: string };

export type InspectProcess = (pid: number) => ProcessStart | null | Promise<ProcessStart | null>;

export type DiscoveredDevServersOptions = {
  now?: () => number;
  inspectProcess?: InspectProcess;
  ttlMs?: number;
};

/** The Browser route the parent integration already has. */
export type DevServerBrowser = BrowserControl;

const REFUSAL_REASONS: Record<DevServerRefusalCode, string> = {
  'other-runner': 'That server was reported by another Runner.',
  'stale-runner': 'That server was reported before this Runner started.',
  'remote-unsupported': 'Servers on another machine are not available here yet.',
  'other-host': 'That server belongs to another execution host.',
  'other-worktree': 'That server belongs to another worktree.',
  'other-thread': 'That server belongs to another thread.',
  'invalid-observation': 'That server report is incomplete or malformed.',
  'invalid-owner': 'That process is not a known owner of a dev server.',
  'invalid-process': 'That process cannot be a dev server owned by this Runner.',
  'invalid-listener': 'That listener is not a local HTTP server.',
  'future-observation': 'That server report has a time in the future.',
  expired: 'That server observation is out of date.',
  ambiguous: 'More than one known process claims that port.',
  'too-many': 'There are too many dev servers to list.',
  unknown: 'That dev server is not in the current list.',
  gone: 'That server process has exited.',
  reused: 'That process id now belongs to a different process.',
  unavailable: 'That server process could not be checked.',
  'invalid-scope': 'This Runner or worktree is not fully identified.',
  cancelled: 'The request was cancelled before it was sent.',
  'browser-failed': 'The Browser route failed; the open may have been sent.',
  'launcher-refused': 'The launcher refused to stop that server.',
  failed: 'That server may not have been stopped.',
  'platform-unsupported': 'Exact owned-listener observation is available on this Mac only.',
  'probe-failed': 'The listener check could not run.',
  'probe-timeout': 'The listener check took too long.',
  'probe-output-limit': 'The listener check returned too much output.',
  'probe-malformed': 'The listener check returned data that could not be read.',
  'too-many-owners': 'Too many processes were given for one listener check.',
  'too-many-listeners': 'There are too many listeners to list.',
  'absent-owner': 'That owner process is no longer running.',
  'stale-owner': 'That owner process is no longer the one that was observed.',
  'ambiguous-owner': 'The same process id was given for more than one owner.',
  'unexpected-owner': 'The listener check named a process that was not one of the owners.',
};

export function refusalReason(code: DevServerRefusalCode): string {
  return REFUSAL_REASONS[code];
}

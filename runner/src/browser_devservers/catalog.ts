// The stateful part: a catalog bound to one Runner process, worktree and
// local execution host. It never discovers a process or a port by itself.
// Callers observe only the owners they already have (the thread's agent, a
// terminal/pty, or a process that terminal reported), then this class adds a
// live start-identity recheck before opening. There is no stop: the Runner has
// no exclusive launch handle for a dev server (README.md, "Stop").

import type { BrowserCommand } from '../browser-direct.ts';
import { buildDevServerDiscovery, devServerScopeState, sameProcessStart } from './discovery.ts';
import { inspectProcessNow } from './process.ts';
import {
  DEV_SERVER_TTL_MS,
  refusalReason,
  type DevServerBrowser,
  type DevServerCheck,
  type DevServerCheckStatus,
  type DevServerDiscovery,
  type DevServerRecord,
  type DevServerRefusal,
  type DevServerScope,
  type DiscoveredDevServer,
  type DiscoveredDevServersOptions,
  type OpenDiscoveredServerResult,
  type OwnedDevServerObservation,
  type ProcessStart,
} from './types.ts';

function validInspection(value: ProcessStart | null): value is ProcessStart {
  return value !== null && typeof value.lstart === 'string' && value.lstart.length > 0;
}

function refusedCheck(status: DevServerCheckStatus): DevServerCheck {
  return { status, reason: refusalReason(status) };
}

function refusedOpen(
  code: DevServerCheckStatus | 'browser-failed',
): OpenDiscoveredServerResult {
  return { status: 'refused', code, reason: refusalReason(code) };
}

function sortedServers(records: Iterable<DevServerRecord>): DiscoveredDevServer[] {
  return [...records]
    .map((record) => record.view)
    .sort((left, right) => left.port - right.port || left.url.localeCompare(right.url));
}

function stateRefusal(state: 'remote-unsupported' | 'invalid-scope'): DevServerRefusal {
  return { code: state, reason: refusalReason(state) };
}

export class DiscoveredDevServers {
  private readonly scope: DevServerScope;
  private readonly now: () => number;
  private readonly inspectProcess: (pid: number) => ProcessStart | null | Promise<ProcessStart | null>;
  private readonly ttlMs: number;
  private records = new Map<string, DevServerRecord>();

  constructor(scope: DevServerScope, options: DiscoveredDevServersOptions = {}) {
    this.scope = scope;
    this.now = options.now ?? (() => Date.now());
    this.inspectProcess = options.inspectProcess ?? inspectProcessNow;
    const ttl = options.ttlMs ?? scope.ttlMs ?? DEV_SERVER_TTL_MS;
    this.ttlMs = Number.isFinite(ttl) && ttl > 0 ? ttl : DEV_SERVER_TTL_MS;
  }

  private currentTime(): number {
    const value = this.now();
    return Number.isFinite(value) ? value : Date.now();
  }

  /** Replace the known-owner observations. Nothing is scanned or contacted. */
  observe(observations: readonly OwnedDevServerObservation[], at = this.currentTime()): DevServerDiscovery {
    const found = buildDevServerDiscovery(this.scope, observations, at, this.ttlMs);
    this.records = new Map(found.records.map((record) => [record.view.id, record]));
    return {
      state: found.state,
      servers: found.records.map((record) => record.view),
      refusals: found.refusals,
    };
  }

  /** Current rows, without expired observations. */
  list(at = this.currentTime()): DevServerDiscovery {
    const state = devServerScopeState(this.scope);
    if (state !== 'ready') {
      return { state, servers: [], refusals: [stateRefusal(state)] };
    }
    const now = Number.isFinite(at) ? at : this.currentTime();
    const refusals: DevServerRefusal[] = [];
    for (const [id, record] of this.records) {
      if (now > record.expiresAt) {
        this.records.delete(id);
        refusals.push({ code: 'expired', reason: refusalReason('expired') });
      }
    }
    return { state: 'ready', servers: sortedServers(this.records.values()), refusals };
  }

  /**
   * Re-reads the process start identity now. A different start at the same PID
   * is a reused PID, not the server that was observed.
   */
  async check(id: string, at = this.currentTime()): Promise<DevServerCheck> {
    const state = devServerScopeState(this.scope);
    if (state !== 'ready') return refusedCheck(state);

    const record = this.records.get(id);
    if (!record) return refusedCheck('unknown');

    const now = Number.isFinite(at) ? at : this.currentTime();
    if (now > record.expiresAt) return refusedCheck('expired');

    let inspected: ProcessStart | null;
    try {
      inspected = await this.inspectProcess(record.pid);
    } catch {
      return refusedCheck('unavailable');
    }
    if (!validInspection(inspected)) return refusedCheck('gone');
    if (!sameProcessStart(record.start, inspected)) return refusedCheck('reused');
    if (this.currentTime() > record.expiresAt) return refusedCheck('expired');
    // An observe() during the await may have replaced this row.
    if (this.records.get(id) !== record) return refusedCheck('unknown');
    return { status: 'ok', server: record.view };
  }

  /**
   * Rechecks ownership and start identity immediately before dispatching the
   * same Browser open command the rest of the Runner uses.
   */
  async open(
    id: string,
    browser: DevServerBrowser,
    signal?: AbortSignal,
  ): Promise<OpenDiscoveredServerResult> {
    if (signal?.aborted) return refusedOpen('cancelled');

    const check = await this.check(id);
    if (check.status !== 'ok') return refusedOpen(check.status);
    if (signal?.aborted) return refusedOpen('cancelled');

    const record = this.records.get(id);
    if (!record || record.view !== check.server) return refusedOpen('unknown');

    const command: BrowserCommand = { action: 'open', url: record.view.url };
    try {
      const result = await browser(command, signal);
      return result.status === 'done'
        ? { status: 'opened', server: record.view, result }
        : { status: 'browser-refused', server: record.view, result };
    } catch {
      return refusedOpen('browser-failed');
    }
  }
}

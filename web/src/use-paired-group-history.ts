import { useLayoutEffect, useMemo, useSyncExternalStore, type RefObject } from 'react';
import { useConvex } from 'convex/react';
import { api } from '../../convex/_generated/api';
import type { GroupLocator } from './route-path';
import { createPairedGroupHistory, reducePairedGroupHistory, type PairedGroupHistoryFailure,
  type PairedGroupHistoryRequest } from './paired-group-history-state';
import { decodeHistoryPage, frame, historyWire, isTicket, readFailure, wireFailure,
  type HistoryRow, type HistoryTicket } from './paired-group-history-wire';

const empty = createPairedGroupHistory<HistoryRow>();
const emptyView = { state: empty, queuedEarlier: false, latestFailed: false };
const noSubscribe = () => () => {};
const emptySnapshot = () => emptyView;
type Attempt = { request: PairedGroupHistoryRequest; ticket?: HistoryTicket; stop?: () => void;
  timer?: ReturnType<typeof setTimeout>; consuming?: true };

export function advertisesGroupHistory(me: unknown): boolean {
  return !!me && typeof me === 'object' && 'groupHistory' in me && me.groupHistory === 1;
}

// This latch outlives a read session, but never the exact pairing/locator visit.
// It remembers no bodies, cursor, token, or pending attempt.
export function createGroupHistoryVisit() {
  let primary = false;
  let confirmed: string | undefined;
  const retired = new Set<string>();
  const listeners = new Set<() => void>();
  return {
    primary: () => primary,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    retired: (generation: string) => retired.has(generation),
    observe() {
      if (primary) return;
      primary = true;
      for (const emit of listeners) emit();
    },
    admit(generation: string) {
      if (confirmed && confirmed !== generation) retired.add(confirmed);
      confirmed = generation;
    },
    retire(generation: string) { retired.add(generation); },
  };
}
export type GroupHistoryVisit = ReturnType<typeof createGroupHistoryVisit>;

function session(wire: ReturnType<typeof historyWire>, locator: GroupLocator, pairing: string, visit: GroupHistoryVisit, canRead: () => boolean) {
  let state = empty;
  let active: object | undefined;
  let serial = 0;
  let lease: { generation: string; expiresAt: number; admitted: boolean } | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let attempt: Attempt | undefined;
  let roster: string | undefined;
  let mirror = '';
  let askedMirror = '';
  let retry: 'head' | 'older' | 'reload' = 'head';
  let view = emptyView;
  const listeners = new Set<() => void>();
  function publish(next: typeof state, queuedEarlier = view.queuedEarlier) {
    if (state === next && view.queuedEarlier === queuedEarlier) return;
    state = next;
    view = { state, queuedEarlier, latestFailed: state.failure === 'network' && retry === 'reload' };
    for (const emit of listeners) emit();
  }
  function cancel(id: HistoryTicket) { void wire.cancel(id).catch(() => {}); }
  function release(job: Attempt, cancelTicket: boolean) {
    if (job === attempt) attempt = undefined;
    clearTimeout(job.timer);
    job.stop?.();
    if (cancelTicket && job.ticket) cancel(job.ticket);
  }
  function clear(retire: boolean) {
    if (retire && lease) visit.retire(lease.generation);
    lease = undefined;
    clearTimeout(expiry);
    if (attempt) release(attempt, true);
    roster = undefined;
    publish(empty, false);
  }
  function usable() {
    return !!active && !!lease && lease.expiresAt > Date.now() && canRead();
  }
  const current = (job: Attempt) => attempt === job && usable();
  function fail(job: Attempt, failure: PairedGroupHistoryFailure) {
    if (!current(job)) return;
    release(job, true);
    // An expired or unavailable individual ticket does not prove lease revocation.
    if (failure === 'access-lost' || failure === 'malformed') { clear(failure === 'malformed'); return; }
    retry = job.request.kind === 'head' && job.request.reload ? 'reload' : job.request.kind;
    publish(reducePairedGroupHistory(state, { kind: 'fail', request: job.request, failure }), false);
  }
  async function consume(job: Attempt, id: HistoryTicket) {
    try {
      const result = await wire.consume(id);
      if (!current(job)) return;
      if (result?.state !== 'ready') { fail(job, wireFailure(result?.state)); return; }
      const decoded = decodeHistoryPage(result, locator, id);
      if (!decoded || (roster !== undefined && roster !== decoded.members)) { fail(job, 'malformed'); return; }
      const next = reducePairedGroupHistory(state, { kind: 'resolve', request: job.request, page: decoded.page });
      if (next.failure === 'malformed') { fail(job, 'malformed'); return; }
      roster = decoded.members;
      const owed = view.queuedEarlier && next.older && next.through === state.through;
      release(job, false);
      publish(next, false);
      if (owed) load('older');
      else flush();
    } catch (error) { fail(job, readFailure(error)); }
  }
  async function enqueue(job: Attempt, generation: string) {
    try {
      const { request } = job;
      const cursor = request.kind === 'older' ? request.cursor.token : undefined;
      if (request.kind === 'older' && !isTicket(cursor)) { fail(job, 'malformed'); return; }
      const queued = await wire.request(generation, request.requestId, cursor as HistoryTicket | undefined);
      const id = queued?.state === 'pending' && isTicket(queued.id) ? queued.id : undefined;
      if (!current(job) || !lease || lease.generation !== generation) { if (id) cancel(id); return; }
      if (!id) {
        // The request has a brand-new UUID; the server's generation denial
        // only concerns the candidate used by this attempt.
        if (queued?.state === 'unavailable') clear(true);
        else fail(job, queued?.state === 'pending' ? 'malformed' : wireFailure(queued?.state));
        return;
      }
      lease.admitted = true;
      visit.admit(generation);
      job.ticket = id;
      const watch = wire.status(id);
      const receive = () => {
        // Consume can change the status to unavailable before the mutation
        // response arrives. Only the authority watch can now preempt it.
        if (!current(job) || job.consuming) return;
        try {
          const status = watch.localQueryResult();
          if (status === undefined || status.state === 'pending') return;
          if (status.state !== 'ready') { fail(job, wireFailure(status.state)); return; }
          job.consuming = true;
          void consume(job, id);
        } catch (error) { fail(job, readFailure(error)); }
      };
      const stop = watch.onUpdate(receive);
      if (attempt !== job) { stop(); return; }
      job.stop = stop;
      receive();
    } catch (error) { fail(job, readFailure(error)); }
  }
  function load(kind: 'head' | 'older' | 'reload') {
    const context = state.context;
    if (!usable() || !lease || !context || attempt) return;
    const next = reducePairedGroupHistory(state, { kind: 'begin', context, requestId: crypto.randomUUID(), load: kind });
    if (!next.pending || next === state) return;
    const job: Attempt = { request: next.pending };
    attempt = job; // Acquire before state delivery or any await (even a synchronous watch callback).
    if (kind !== 'older') askedMirror = mirror;
    job.timer = setTimeout(() => fail(job, 'network'), 15_000);
    const generation = lease.generation;
    publish(next);
    if (current(job)) void enqueue(job, generation);
  }
  function flush() {
    if (!state.failure && (state.through === null || askedMirror !== mirror)) load('head');
  }
  function receiveAuthority(value: unknown) {
    const next = frame(value);
    const gen = next?.generation;
    const expiresAt = next?.expiresAt;
    // Undefined on subscribe is not an authoritative withdrawal. A current
    // negative observation, unlike suspension, can retire a known generation.
    if (!canRead()) { clear(false); return; }
    if (next?.state !== 'available' || typeof gen !== 'string' || !gen || gen.length > 128 ||
        typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
      clear(next?.state === 'unavailable' && lease?.admitted === true);
      return;
    }
    const now = Date.now();
    // The authority callback can run before an overdue expiry timer.
    if (lease && lease.expiresAt <= now) clear(true);
    if (visit.retired(gen)) return;
    if (expiresAt <= now) {
      if (lease?.generation === gen) clear(true);
      return;
    }
    if (lease?.generation !== gen) {
      clear(false);
      visit.observe();
      // Hide compact immediately, but don't retire another generation until
      // the server actually admits this candidate's fresh cursorless ticket.
      lease = { generation: gen, expiresAt, admitted: false };
      publish(createPairedGroupHistory<HistoryRow>({ pairing, locator, generation: ++serial }));
    } else lease.expiresAt = expiresAt;
    clearTimeout(expiry);
    expiry = setTimeout(() => clear(true), Math.min(2_147_483_647, expiresAt - Date.now()));
    flush();
  }
  return {
    start() {
      const visit = {};
      active = visit;
      let stop: (() => void) | undefined;
      // The first Strict Mode setup is cleaned up before any service call.
      queueMicrotask(() => {
        if (active !== visit || !canRead()) return;
        try {
          const watch = wire.authority();
          const receive = () => {
            if (active !== visit) return;
            try { receiveAuthority(watch.localQueryResult()); } catch { clear(true); }
          };
          stop = watch.onUpdate(receive);
          receive();
        } catch { clear(true); }
      });
      return () => {
        active = undefined;
        stop?.();
        clear(false);
      };
    },
    snapshot: () => usable() ? view : emptyView,
    subscribe(fn: () => void) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    mirror(signal: string) { mirror = signal; flush(); },
    earlier() {
      if (!usable()) return;
      if (attempt) {
        // An ordinary click while a refresh owns the wire gets one turn next.
        if (attempt.request.kind === 'head' && state.older) publish(state, true);
        return;
      }
      if (state.failure === 'invalid-cursor') load('reload');
      else if (state.failure === 'network' && retry !== 'reload') load(retry);
      else if (state.older) load('older');
    },
    latest() {
      if (state.gapThrough !== null) load('reload');
    },
  };
}

function readGuard(convex: ReturnType<typeof useConvex>, token: string, connectionCount: number, pageVisit: number,
  visibilityEpoch: RefObject<number>, detailExpiry: RefObject<number | undefined>) {
  const identity = convex.watchQuery(api.phone.me, { token });
  return () => {
    const connection = convex.connectionState();
    if (document.hidden || visibilityEpoch.current !== pageVisit || !connection.isWebSocketConnected ||
        connection.connectionCount !== connectionCount || (detailExpiry.current ?? 0) <= Date.now()) return false;
    try { return advertisesGroupHistory(identity.localQueryResult()); } catch { return false; }
  };
}

export function usePairedGroupHistory(enabled: boolean, token: string, pairing: string, locator: GroupLocator,
  connectionCount: number, pageVisit: number, visibilityEpoch: RefObject<number>, detailExpiry: RefObject<number | undefined>,
  signal: string, routeVisit: GroupHistoryVisit) {
  const convex = useConvex();
  const { runnerId, workspaceId, epoch, groupId } = locator;
  const reader = useMemo(() => {
    if (!enabled) return null;
    const selected = { runnerId, workspaceId, epoch, groupId };
    return session(historyWire(convex, token, selected), selected, pairing, routeVisit,
      readGuard(convex, token, connectionCount, pageVisit, visibilityEpoch, detailExpiry));
  }, [enabled, convex, token, pairing, runnerId, workspaceId, epoch, groupId, connectionCount,
    pageVisit, visibilityEpoch, detailExpiry, routeVisit]);
  useLayoutEffect(() => reader?.start(), [reader]);
  useLayoutEffect(() => reader?.mirror(signal), [reader, signal]);
  const view = useSyncExternalStore(reader?.subscribe ?? noSubscribe, reader?.snapshot ?? emptySnapshot);
  return { ...view, earlier: reader?.earlier, latest: reader?.latest };
}

import { Component, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type RefObject } from 'react';
import { useConvex, useConvexConnectionState, useQuery } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { ConvexError, type Value } from 'convex/values';
import { msg, T, useMessages } from 'gt-react';
import { api } from '../../convex/_generated/api';
import { closeGroupDetail, go, openGroupDetail } from './route';
import type { GroupLocator } from './route-path';
import { groupCapability, groupDraftKey, resolveGroupDetail, type GroupMemory } from './group-conversation-state';
import { GroupComposer, useGroupPairing, writeGroupSessionValue } from './group-post-composer';
import { usePairingExpiry } from './pairing-expiry';
import { BotNoteDraftSweep, Notes } from './bots';
import { ChevronDown } from './icons';
import { advertisesGroupHistory, createGroupHistoryVisit, usePairedGroupHistory, type GroupHistoryVisit } from './use-paired-group-history';

const noHistoryEvents: { id: string; text: string }[] = [];

function GroupDetail({ locator, group, memory, token, apiVersion, waiting }: {
  locator: GroupLocator;
  group?: { title: string; status: string; queued: number };
  memory?: GroupMemory;
  token: string;
  apiVersion: number;
  waiting: boolean;
}) {
  const t = useMessages();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return <dialog ref={dialog} className="thread-bot-detail" aria-labelledby="group-detail-title"
    onCancel={event => { event.preventDefault(); closeGroupDetail(locator); }}>
    <header>
      <h2 id="group-detail-title"><T>Group details</T></h2>
      <button className="btn" type="button" title={t(msg('Back to the conversation'))}
        onClick={() => closeGroupDetail(locator)}><T>Back to the conversation</T></button>
    </header>
    {group ? <>
      <h3>{group.title}</h3>
      <p><GroupStatus status={group.status} />{group.queued ? <> · {t(msg('{count} queued'), { count: group.queued })}</> : null}</p>
      {memory && <Notes token={token} workspace={{ ...locator, ownerRunnerId: locator.runnerId }} scope={memory}
        checkErasure={apiVersion >= 110} registerDrafts={Boolean(apiVersion >= 112 && navigator.locks)} />}
    </> : <p role="status">{waiting ? <T>Loading the Group…</T> : <T>Group details unavailable.</T>}</p>}
  </dialog>;
}

function GroupStatus({ status }: { status: string }) {
  switch (status) {
    case 'running': return <T>Running</T>;
    case 'finalizing': return <T>Finishing…</T>;
    case 'done': return <T>Done</T>;
    case 'stopped': return <T>Stopped</T>;
    default: return <T>Idle</T>;
  }
}

type ScrollAnchor = { id: string; offset: number };
function visibleAnchor(node: HTMLDivElement): ScrollAnchor | undefined {
  const top = node.getBoundingClientRect().top;
  const row = [...node.children].find(child => child.hasAttribute('data-event-id') && child.getBoundingClientRect().bottom > top);
  const id = row?.getAttribute('data-event-id');
  return row && id ? { id, offset: row.getBoundingClientRect().top - top } : undefined;
}
function restoreAnchor(node: HTMLDivElement, anchor?: ScrollAnchor) {
  const row = anchor && [...node.children].find(child => child.getAttribute('data-event-id') === anchor.id);
  if (!row || !anchor) return false;
  node.scrollTop += row.getBoundingClientRect().top - node.getBoundingClientRect().top - anchor.offset;
  return true;
}

type ScrollSnapshot = { anchor?: ScrollAnchor; nearLatest: boolean; pagingFocused: boolean; latestFocused: boolean };
type GroupScrollProps = ComponentProps<'div'> & {
  list: RefObject<HTMLDivElement | null>; protectedRows: boolean; snapshot: RefObject<ScrollSnapshot | null>;
};
// Captures the actual visible row immediately before React changes the DOM.
// Capturing in the click or network callback misses scrolls while waiting.
class GroupScroll extends Component<GroupScrollProps, never, ScrollSnapshot | null> {
  override getSnapshotBeforeUpdate(previous: GroupScrollProps) {
    const node = this.props.list.current;
    if (node && (previous.protectedRows || this.props.protectedRows)) return {
      anchor: visibleAnchor(node), nearLatest: node.scrollHeight - node.clientHeight - node.scrollTop <= 60,
      pagingFocused: node.contains(document.activeElement) && !!document.activeElement?.classList.contains('group-earlier'),
      latestFocused: !!node.parentElement?.contains(document.activeElement) && !!document.activeElement?.classList.contains('group-latest'),
    };
    return null;
  }
  override componentDidUpdate(_props: GroupScrollProps, _state: never, snapshot: ScrollSnapshot | null) {
    this.props.snapshot.current = snapshot;
  }
  override render() {
    const { list, protectedRows, snapshot: _snapshot, ...props } = this.props;
    return <div {...props} ref={list} data-protected-history={protectedRows ? '' : undefined} />;
  }
}

type Paging = { earlier: () => void; busy: boolean; failed: boolean };
type LatestPage = { open: () => void; busy: boolean; opening: boolean; failed: boolean };
function GroupHistory({ pairing, locator, title, events, paging, latest, rich, withheld, prepend }: {
  pairing: string; locator: GroupLocator; title: string; events: { id: string; text: string }[];
  paging?: Paging; latest?: LatestPage; rich: boolean; withheld: boolean; prepend?: string;
}) {
  const t = useMessages();
  const list = useRef<HTMLDivElement>(null);
  const previous = useRef<{ key: string; tail?: string; bottom: number; rich: boolean; hasGap: boolean; prepend?: string }>(undefined);
  const snapshot = useRef<ScrollSnapshot | null>(null);
  const [away, setAway] = useState(false);
  const [unread, setUnread] = useState(0);
  const key = `${groupDraftKey(locator, pairing)}:scroll`;
  const hasPaging = paging !== undefined;
  const hasGap = latest !== undefined;
  const pagingBusy = paging?.busy;
  const pagingFailed = paging?.failed;
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    const last = previous.current;
    const bottom = node.scrollHeight - node.clientHeight;
    const before = snapshot.current;
    snapshot.current = null;
    previous.current = { key, tail: events.at(-1)?.id, bottom, rich, hasGap, prepend };
    if (last?.key !== key) {
      let restored = false;
      try {
        const anchor = JSON.parse(sessionStorage.getItem(key) ?? 'null') as ScrollAnchor | null;
        if (typeof anchor?.id === 'string' && Number.isFinite(anchor.offset)) restored = restoreAnchor(node, anchor);
      } catch {
        // Browsers may disable storage for the current tab.
      }
      if (!restored) node.scrollTop = node.scrollHeight;
      setUnread(0);
    } else if (last.hasGap && rich && !hasGap) {
      node.scrollTop = node.scrollHeight;
      setUnread(0);
      if (before?.latestFocused) node.focus({ preventScroll: true });
    } else if (before) {
      const prepended = prepend !== undefined && prepend !== last.prepend;
      const sameSource = rich === last.rich;
      if ((!prepended && before.nearLatest) || !restoreAnchor(node, before.anchor)) {
        node.scrollTop = node.scrollHeight;
        setUnread(0);
      } else if (!sameSource) setUnread(0);
      else {
        const oldTail = events.findIndex(event => event.id === last.tail);
        if (oldTail !== -1 && oldTail < events.length - 1) setUnread(count => count + events.length - oldTail - 1);
      }
    } else if (last.bottom - node.scrollTop <= 60) {
      node.scrollTop = node.scrollHeight;
    } else {
      const oldTail = last.tail === undefined ? -1 : events.findIndex(event => event.id === last.tail);
      const appended = oldTail === -1 ? 0 : events.length - oldTail - 1;
      if (appended > 0) setUnread(count => count + appended);
    }

    if (before?.pagingFocused && !hasPaging) node.focus({ preventScroll: true });
    setAway(bottom - node.scrollTop > 600);
  }, [events, key, rich, prepend, pagingBusy, pagingFailed, hasPaging, hasGap]);

  return <div className="group-history">
    <GroupScroll list={list} protectedRows={rich} snapshot={snapshot} className="group-events" role="log" aria-label={title}
      tabIndex={rich || withheld || paging ? -1 : undefined} aria-busy={paging?.busy || undefined} onScroll={event => {
      const node = event.currentTarget;
      const distance = node.scrollHeight - node.clientHeight - node.scrollTop;
      setAway(distance > 600);
      if (distance <= 80) setUnread(0);
      // A rich row ID is protected too. Only the existing compact history
      // may update the persisted scroll anchor.
      const anchor = !rich && visibleAnchor(node);
      if (anchor) writeGroupSessionValue(key, anchor);
    }}>
      {withheld ? <p role="status"><T>Waiting for Group history…</T></p> : null}
      {paging ? <button className="btn group-earlier" type="button" title={t(msg('Load earlier'))}
        aria-disabled={paging.busy} onMouseDown={event => event.preventDefault()} onClick={() => paging.earlier()}>
        {paging.busy ? <T>Loading earlier messages…</T> :
          paging.failed ? <T>Couldn’t load earlier messages. Retry</T> : <T>Load earlier</T>}
      </button> : null}
      {events.map(event => <p key={event.id} data-event-id={event.id}>{event.text}</p>)}
    </GroupScroll>
    {latest || away || unread > 0 ? <button className="btn group-latest" type="button"
      aria-label={t(msg('Latest messages'))} title={t(msg('Latest messages'))}
      aria-busy={latest?.busy || undefined} aria-disabled={latest?.busy || undefined} onClick={() => {
        if (latest) {
          if (!latest.busy) latest.open();
          return;
        }
        const node = list.current;
        if (!node) return;
        node.scrollTop = node.scrollHeight;
        setUnread(0);
      }}>
      {latest?.opening ? <T>Loading…</T> : latest?.failed ? <T>Couldn’t load the latest messages. Retry</T> :
        !latest && unread > 0 ? t(msg('{count} new'), { count: unread }) : null}<ChevronDown />
    </button> : null}
  </div>;
}

function ReadGroup({ token, pairing, locator, detail, apiVersion, historyEnabled, connectionCount, pageVisit, visibilityEpoch, historyVisit }: {
  token: string; pairing: string; locator: GroupLocator; detail: boolean; apiVersion: number; historyEnabled: boolean;
  connectionCount: number; pageVisit: number; visibilityEpoch: RefObject<number>; historyVisit: GroupHistoryVisit;
}) {
  const t = useMessages();
  const convex = useConvex();
  const [requestId] = useState(() => crypto.randomUUID());
  const [answer, setAnswer] = useState<{ reply?: FunctionReturnType<typeof api.phone.groupDetail>; authError?: ConvexError<Value> }>();
  const { runnerId, workspaceId, epoch, groupId } = locator;
  const detailExpiry = useRef<number | undefined>(undefined);
  useEffect(() => {
    let active = true;
    // A reconnect can briefly keep the old me capability while the Group
    // endpoint is unavailable. A failure hides the conversation but leaves
    // its subscription able to receive a fresh, authorized result.
    const watch = convex.watchQuery(api.phone.groupDetail, { token, runnerId, workspaceId, epoch, groupId, requestId });
    const receive = () => {
      if (!active) return;
      try {
        const reply = watch.localQueryResult();
        const authorized = resolveGroupDetail(reply, { runnerId, workspaceId, epoch, groupId }, requestId,
          reply?.status === 'ready' && reply.expiresAt <= Date.now());
        detailExpiry.current = authorized.status === 'ready' && reply?.status === 'ready' ? reply.expiresAt : undefined;
        setAnswer({ reply });
      } catch (error) {
        detailExpiry.current = undefined;
        if (error instanceof ConvexError && (error.data as { kind?: string } | null)?.kind === 'auth') {
          setAnswer({ authError: error });
        } else {
          setAnswer({ reply: { status: 'unavailable', requestId } });
        }
      }
    };
    const stop = watch.onUpdate(receive);
    receive();
    return () => { active = false; stop(); };
  }, [convex, token, runnerId, workspaceId, epoch, groupId, requestId]);
  const reply = answer?.reply;
  const expired = usePairingExpiry(reply?.status === 'ready' ? reply.expiresAt : undefined);
  const state = resolveGroupDetail(reply, locator, requestId, expired);
  const group = state.status === 'ready' ? state.group : undefined;
  // The compact projection is a refresh signal, not a source of sequence or
  // a second list to merge into the owning Runner's exact durable rows.
  // Some durable status markers have no text and never enter the compact
  // rows. A status/queue transition can therefore also signal a new head.
  const signal = useMemo(() => JSON.stringify([group?.status, group?.queued, group?.events.map(event => event.id)]),
    [group?.status, group?.queued, group?.events]);
  const history = usePairedGroupHistory(historyEnabled && Boolean(group), token, pairing, locator, connectionCount,
    pageVisit, visibilityEpoch, detailExpiry, signal, historyVisit);
  const primary = useSyncExternalStore(historyVisit.subscribe, historyVisit.primary);
  const rich = history.state.through !== null;
  const richEvents = useMemo(() => rich ? history.state.events.map(row => ({ id: row.id,
    text: row.kind === 'stopped' ? t(msg('Stopped')) : row.text })) : undefined, [rich, history.state.events, t]);
  const withheld = primary && !rich;
  // A previously authorized visit must not switch to the compact mirror.
  // Do not reconcile saved posts against IDs from a hidden body either.
  const events = richEvents ?? (withheld ? noHistoryEvents : group?.events ?? noHistoryEvents);
  const pending = history.state.pending;
  const renewing = pending?.kind === 'head' && pending.reload;
  const latest = history.latest && history.state.gapThrough !== null ? {
    open: history.latest, busy: !!pending, opening: renewing, failed: history.latestFailed,
  } : undefined;
  const paging = history.earlier && (history.state.older || (!latest && (history.state.failure || renewing))) ? {
    earlier: history.earlier, busy: pending?.kind === 'older' || history.queuedEarlier || renewing,
    failed: !!history.state.failure && !history.latestFailed,
  } : undefined;
  if (answer?.authError) throw answer.authError;
  return <>
    {group ? <>
      <h1><button className="btn group-heading" type="button" title={t(msg('Group details'))}
        onClick={() => openGroupDetail(locator)}>{group.title}</button></h1>
      <GroupHistory pairing={pairing} locator={locator} title={group.title} events={events} paging={paging} latest={latest} rich={rich}
        withheld={withheld} prepend={history.state.olderAnchor?.requestId} />
      <GroupComposer token={token} pairing={pairing} locator={locator} events={events} />
    </> : <p role="status">{state.status === 'waiting' ? <T>Loading the Group…</T> : <T>This Group is unavailable.</T>}</p>}
    {detail ? <GroupDetail locator={locator} group={group} memory={state.status === 'ready' ? state.memory : undefined}
      token={token} apiVersion={apiVersion} waiting={state.status === 'waiting'} /> : null}
  </>;
}

type ConversationProps = { token: string; locator: GroupLocator; detail: boolean };
export default function GroupConversation(props: ConversationProps) {
  const pairing = useGroupPairing(props.token);
  return <GroupConversationVisit {...props} pairing={pairing} key={groupDraftKey(props.locator, pairing ?? '')} />;
}

function GroupConversationVisit({ token, locator, detail, pairing }: ConversationProps & { pairing: string | undefined }) {
  const me = useQuery(api.phone.me, { token });
  const connection = useConvexConnectionState();
  const [historyVisit] = useState(createGroupHistoryVisit);
  const visibilityEpoch = useRef(0);
  const [page, setPage] = useState(() => ({ visible: !document.hidden, visit: 0 }));
  useEffect(() => {
    const changed = () => {
      // Even a hide then show in the same React batch retires the old read.
      setPage({ visible: !document.hidden, visit: ++visibilityEpoch.current });
    };
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  const capability = groupCapability(me);
  const live = page.visible && connection.isWebSocketConnected && capability === 'paired';
  const apiVersion = me?.apiVersion ?? 0;
  // Separate negotiated capability. The current public me handler omits it;
  // neither a version nor the compact Group detail capability enables paging.
  const historyEnabled = advertisesGroupHistory(me);
  return <main className="bot-device-page group-conversation bot-device-profile">
    <a href="/bots" onClick={event => { event.preventDefault(); go('/bots'); }}><T>Bots</T></a>
    <BotNoteDraftSweep token={token} apiVersion={apiVersion} />
    {live && pairing ? <ReadGroup token={token} pairing={pairing} locator={locator} detail={detail} apiVersion={apiVersion}
      historyEnabled={historyEnabled} connectionCount={connection.connectionCount} pageVisit={page.visit}
      visibilityEpoch={visibilityEpoch} historyVisit={historyVisit} key={`${page.visit}:${connection.connectionCount}`} /> :
      <>
        <p role="status">{!connection.isWebSocketConnected ? <T>Reconnecting…</T> :
          capability === 'legacy' || capability === 'unavailable' ? <T>This backend needs an update to open the Group.</T> : <T>Loading the Group…</T>}</p>
        {detail ? <GroupDetail locator={locator} token={token} apiVersion={apiVersion}
          waiting={capability === 'checking' || capability === 'paired'} /> : null}
      </>}
  </main>;
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { useConvexConnectionState, useQuery } from 'convex/react';
import { msg, T, useMessages } from 'gt-react';
import { api } from '../../convex/_generated/api';
import { closeThreadBot } from './route';
import { usePairingExpiry } from './pairing-expiry';
import { resolveThreadBotDetail, type ThreadBotDetailIdentity } from './thread-bot-detail-state';

function CurrentBotProfile({ token, threadId, selected, select }: {
  token: string; threadId: string; selected?: ThreadBotDetailIdentity; select: (identity: ThreadBotDetailIdentity) => void;
}) {
  const [requestId] = useState(() => crypto.randomUUID());
  const reply = useQuery(api.phone.threadBotDetail, { token, threadId, requestId });
  const expired = usePairingExpiry(reply?.status === 'ready' ? reply.expiresAt : undefined);
  const state = resolveThreadBotDetail(reply, requestId, threadId, expired, selected);
  useEffect(() => {
    if (!selected && state.status === 'ready') select(state.identity);
  }, [select, selected, state]);
  if (state.status === 'unavailable') return <p role="status"><T>This Bot profile is no longer available.</T></p>;
  if (state.status !== 'ready') return <p role="status"><T>Loading Bot profile…</T></p>;
  return (
    <dl>
      <dt><T>Name</T></dt><dd>{state.profile.name}</dd>
      <dt><T>Role</T></dt><dd>{state.profile.role}</dd>
      <dt><T>Instructions</T></dt><dd>{state.profile.instructions}</dd>
    </dl>
  );
}

export function ThreadBotDetail({ token, threadId }: { token: string; threadId: string }) {
  const translate = useMessages();
  const dialog = useRef<HTMLDialogElement>(null);
  const connection = useConvexConnectionState();
  const [page, setPage] = useState(() => ({ visible: !document.hidden, visit: 0 }));
  const [selected, setSelected] = useState<ThreadBotDetailIdentity>();
  const select = useCallback((identity: ThreadBotDetailIdentity) => setSelected(value => value ?? identity), []);
  const me = useQuery(api.phone.me, { token });
  const available = page.visible && connection.isWebSocketConnected && me?.threadBotDetail === 1;

  useEffect(() => {
    const changed = () => setPage(previous => ({ visible: !document.hidden, visit: previous.visit + 1 }));
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  useEffect(() => {
    const current = dialog.current;
    current?.showModal();
    return () => current?.close();
  }, []);
  return (
    <dialog className="thread-bot-detail" aria-labelledby="thread-bot-detail-title" ref={dialog}
      onCancel={event => { event.preventDefault(); closeThreadBot(threadId); }}>
      <header>
        <h2 id="thread-bot-detail-title"><T>Bot profile</T></h2>
        <button type="button" className="btn" title={translate(msg('Back to the conversation'))}
          onClick={() => closeThreadBot(threadId)}><T>Back to the conversation</T></button>
      </header>
      {connection.isWebSocketConnected && me && me.threadBotDetail !== 1
        ? <p role="status"><T>This backend needs an update to show the Bot profile.</T></p>
        : available ? (
          <CurrentBotProfile key={`${page.visit}:${connection.connectionCount}`} token={token} threadId={threadId}
            selected={selected} select={select} />
        ) : <p role="status">{connection.isWebSocketConnected ? <T>Loading Bot profile…</T> : <T>Reconnecting…</T>}</p>}
    </dialog>
  );
}

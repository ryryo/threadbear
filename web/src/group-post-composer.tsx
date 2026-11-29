import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useConvex, useMutation } from 'convex/react';
import { msg, T, useMessages } from 'gt-react';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import type { GroupLocator } from './route-path';
import { groupDraftKey, groupPostProgress, readGroupDraft, type GroupCommand, type GroupDraft } from './group-conversation-state';

// Never use an unbound old draft or store the raw pairing token in a draft key.
export function useGroupPairing(token: string): string | undefined {
  const [pairing, setPairing] = useState<{ token: string; fingerprint: string }>();
  useEffect(() => {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) return;
    let active = true;
    void subtle.digest('SHA-256', new TextEncoder().encode(`threadbear:group-draft:v1:${token}`)).then(bytes => {
      if (active) {
        const fingerprint = Array.from(new Uint8Array(bytes), value => value.toString(16).padStart(2, '0')).join('');
        setPairing({ token, fingerprint });
      }
    }).catch(() => {
      // Keep stored drafts inaccessible if this browser cannot scope them.
    });
    return () => { active = false; };
  }, [token]);
  return pairing?.token === token ? pairing.fingerprint : undefined;
}

function loadDraft(key: string): GroupDraft | null {
  try {
    return readGroupDraft(JSON.parse(sessionStorage.getItem(key) ?? 'null'));
  } catch {
    return null;
  }
}

export function writeGroupSessionValue(key: string, value: object | null): void {
  try {
    sessionStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The conversation still keeps the draft in this tab.
  }
}

type PendingEcho = { id: string; text: string };

function loadEchoes(key: string): PendingEcho[] {
  try {
    const decoded: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]');
    return Array.isArray(decoded) ? decoded.filter((value): value is PendingEcho =>
      typeof value?.id === 'string' && value.id !== '' && typeof value.text === 'string').slice(-20) : [];
  } catch { return []; }
}

function useGroupCommand(token: string, id: Id<'commands'> | undefined) {
  const convex = useConvex();
  const [answer, setAnswer] = useState<{ id: Id<'commands'>; report?: GroupCommand; missing?: true }>();
  useEffect(() => {
    if (!id) return;
    let current = true;
    const watch = convex.watchQuery(api.phone.command, { token, commandId: id });
    const read = () => {
      if (!current) return;
      try { setAnswer({ id, report: watch.localQueryResult() }); }
      catch { setAnswer({ id, missing: true }); }
    };
    const stop = watch.onUpdate(read);
    read();
    return () => { current = false; stop(); };
  }, [convex, token, id]);
  return id && answer?.id === id ? answer : undefined;
}

export function GroupComposer({ token, pairing, locator, events }: {
  token: string; pairing: string; locator: GroupLocator; events: { id: string; text: string }[];
}) {
  const t = useMessages();
  const key = groupDraftKey(locator, pairing);
  const echoKey = `${key}:echoes`;
  const [draft, setDraft] = useState(() => loadDraft(key));
  const [echoes, setEchoes] = useState(() => loadEchoes(echoKey));
  const [lastEvents, setLastEvents] = useState(events);
  if (lastEvents !== events) {
    setLastEvents(events);
    setEchoes(echoes.filter(row => !events.some(event => event.id === row.id)));
  }
  const [problem, setProblem] = useState('');
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const active = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);
  const mutation = useMutation(api.phone.actOnBotWorkspace);
  const answer = useGroupCommand(token, draft?.commandId);
  const progress = groupPostProgress(answer?.report, events);
  const saved = progress.state === 'saved';
  const mirrored = progress.state === 'saved' && progress.mirrored;
  const waiting = sending || Boolean(draft?.commandId && !answer?.missing && progress.state === 'waiting');
  const retry = Boolean(draft?.submitted && !waiting && !saved);
  const refused = progress.state === 'failed' && !draft?.priorMayHaveSaved;
  const locked = waiting || (retry && !refused);
  const text = saved || locked ? '' : draft?.text ?? '';
  const pending = echoes.filter(row => !events.some(event => event.id === row.id) && !(saved && row.id === progress.eventId));
  useEffect(() => {
    if (!mirrored || !draft) return;
    // A response may arrive while a new draft is being written.
    if (loadDraft(key)?.operationId === draft.operationId) writeGroupSessionValue(key, null);
  }, [mirrored, key, draft]);
  useEffect(() => {
    writeGroupSessionValue(echoKey, echoes.filter(row => !events.some(event => event.id === row.id)));
  }, [echoKey, echoes, events]);

  function edit(nextText: string) {
    if (progress.state === 'saved' && !progress.mirrored && draft) {
      const held = [...pending, { id: progress.eventId, text: draft.text }].slice(-20);
      setEchoes(held);
      writeGroupSessionValue(echoKey, held);
    }
    const next = { text: nextText, operationId: crypto.randomUUID(), submitted: false };
    setProblem('');
    setDraft(next);
    writeGroupSessionValue(key, next);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!active.current || sendingRef.current || waiting || !draft?.text.trim() || saved) return;
    sendingRef.current = true;
    setSending(true);
    setProblem('');
    const next: GroupDraft = { text: draft.text, operationId: draft.operationId, submitted: true,
      ...((draft.priorMayHaveSaved || (draft.submitted && !refused)) && { priorMayHaveSaved: true }) };
    setDraft(next);
    writeGroupSessionValue(key, next);
    try {
      const { runnerId, workspaceId, epoch, groupId } = locator;
      const commandId = await mutation({ token, runnerId, input: { workspaceId, epoch, operationId: next.operationId,
        action: { kind: 'group.post', groupId, text: next.text } } });
      if (!active.current) return;
      const queued = { ...next, commandId };
      setDraft(queued);
      writeGroupSessionValue(key, queued);
    } catch (error) {
      if (active.current) setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      if (active.current) {
        sendingRef.current = false;
        setSending(false);
      }
    }
  }

  return <>
    {pending.map(row => <p key={row.id} className="group-outgoing">{row.text}</p>)}
    {draft?.submitted && !mirrored && (locked || saved) ? <p className="group-outgoing">{draft.text}</p> : null}
    <form onSubmit={event => { void submit(event); }}>
      <label><T>Message the Group</T><textarea value={text} onChange={event => edit(event.target.value)}
        rows={3} maxLength={30_000} disabled={locked} /></label>
      <button type="submit" disabled={!draft?.text.trim() || waiting || saved}
        title={retry ? t(msg('Retry Group post')) : t(msg('Post to Group'))}>
        {retry ? <T>Retry Group post</T> : <T>Post to Group</T>}
      </button>
    </form>
    {waiting ? <p role="status"><T>Waiting for Runner…</T></p> : null}
    {saved && !mirrored ? <p role="status"><T>Saved. Waiting for the message to appear…</T></p> : null}
    {retry && !refused && <p role="status"><T>Delivery has not been confirmed.</T></p>}
    {problem || refused ? <p role="alert">{problem || answer?.report?.note || t(msg('The Runner refused the action.'))}</p> : null}
  </>;
}

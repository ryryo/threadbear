import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { msg, T, useMessages } from 'gt-react';
import { useConvex, useMutation } from 'convex/react';
import type { FunctionArgs, FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import type { Id } from '../../convex/_generated/dataModel';
import { useLiveQuery } from './live';
import { ForkCapability, backendHasForkCapability } from './backend-api.ts';
import { useBackendCapabilities } from './use-backend-capabilities.ts';
import { go, threadPath } from './route';
import { CommandNote, useCommand } from './command-state';
import { clearErasedDrafts, dropManagedNoteDraft, managedNoteStoreId, managedNoteWasErased, matchesManagedNoteDraft, matchesNoteTarget, noteDraftTarget,
  readNoteDraft, removeManagedNoteDrafts, savedNoteDrafts, saveManagedNoteDraft, withManagedNoteStorage, type ErasureTarget } from './bot-note-drafts';

type Settings = { name: string; role: string; instructions: string };
type Profile = Settings & { id: string; revision: number };
type Draft = { base: Profile; settings: Settings; operationId: string; commandId?: Id<'commands'> };
type Result = { outcome: 'saved'; bot: Profile } | { outcome: 'conflict'; current: Profile };
const fields = ['name', 'role', 'instructions'] as const;

function BotActionButton({ label, tooltip = label, primary = false, type = 'button', ...props }:
  Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'title' | 'className'> & {
    label: string; tooltip?: string; primary?: boolean;
  }) {
  const translate = useMessages();
  return <button {...props} type={type} className={primary ? 'btn primary' : 'btn'} title={translate(tooltip) ?? tooltip}>{translate(label) ?? label}</button>;
}

function load(key: string): Draft | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null') as Draft | null;
    if (!saved || typeof saved.operationId !== 'string' || !Number.isInteger(saved.base?.revision) ||
        fields.some(field => typeof saved.base[field] !== 'string' || typeof saved.settings?.[field] !== 'string')) return null;
    return saved;
  } catch {
    return null;
  }
}

function persist(key: string, draft: object | null) {
  try {
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
  } catch {
    // The open tab keeps the draft if the browser has no available storage.
  }
}

function ProfileEditor({ token, workspaceId, runnerId, epoch, profile, children }: {
  token: string; workspaceId: string; runnerId: string; epoch: number; profile: Profile; children?: ReactNode;
}) {
  const key = `bot-device-draft:${runnerId}:${workspaceId}:${epoch}:${profile.id}`;
  const translate = useMessages();
  const mutation = useMutation(api.phone.editBotProfile);
  const [editState, setEditState] = useState<Draft | 'saved' | null>(() => load(key));
  const draft = editState === 'saved' ? null : editState;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const report = useLiveQuery(api.phone.command, draft?.commandId ? { token, commandId: draft.commandId } : 'skip');
  const answer = report?.state === 'done' ? report.result as Result | undefined : undefined;
  const confirmed = answer?.outcome === 'saved';
  if (draft && confirmed && profile.revision >= answer.bot.revision) {
    setEditState('saved');
  }
  const settings = draft?.settings ?? profile;
  const conflict = answer?.outcome === 'conflict' ? answer.current : undefined;
  const changed = draft ? fields.filter(field => draft.base[field] !== settings[field]) : [];
  const waiting = saving || !!draft?.commandId &&
    (report === undefined || report?.state === 'pending' || report?.state === 'taken' || confirmed);
  const labels = {
    name: translate(msg('Bot name')),
    role: translate(msg('Role')),
    instructions: translate(msg('Instructions')),
  };

  useEffect(() => {
    persist(key, draft);
  }, [key, draft]);

  function edit(field: keyof Settings, value: string) {
    const base = draft?.base ?? profile;
    setEditState({
      base,
      settings: { name: settings.name, role: settings.role, instructions: settings.instructions, [field]: value },
      operationId: crypto.randomUUID(),
    });
    setError('');
  }

  async function save() {
    if (!draft || !changed.length || waiting || conflict) return;
    const partial = Object.fromEntries(changed.map(field => [field, draft.settings[field]]));
    setSaving(true);
    setError('');
    try {
      const commandId = await mutation({ token, runnerId,
        edit: { workspaceId, epoch, botId: profile.id, expectedRevision: draft.base.revision, operationId: draft.operationId, settings: partial },
      });
      setEditState({ ...draft, commandId });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  return <article className="bot-device-profile">
    <h3>{profile.name}</h3>
    {children}
    <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <label>{labels.name}<input value={settings.name} onChange={e => edit('name', e.target.value)} disabled={waiting} required /></label>
      <label>{labels.role}<input value={settings.role} onChange={e => edit('role', e.target.value)} disabled={waiting} /></label>
      <label>{labels.instructions}<textarea value={settings.instructions} onChange={e => edit('instructions', e.target.value)} disabled={waiting} rows={4} /></label>
      <BotActionButton type="submit" primary disabled={!changed.length || waiting || !!conflict}
        label={waiting ? msg('Waiting for Runner…') : msg('Save settings')} />
      {error || report?.state === 'failed' ? <p role="alert">{error || report?.note || <T>The Runner could not confirm the edit.</T>}</p> : null}
      {editState === 'saved' ? <p role="status"><T>Settings saved.</T></p> : null}
      {conflict && draft ? <div role="status">
        <h3><T>Settings changed on the Runner</T></h3>
        {changed.map(field => <div key={field}>
          <strong>{labels[field]}</strong>
          <p>{translate(msg('Saved: {value}'), { value: conflict[field] })}</p>
          <p>{translate(msg('Draft: {value}'), { value: settings[field] })}</p>
        </div>)}
        <div className="bot-device-actions">
          <BotActionButton label={msg('Use saved settings')} onClick={() => setEditState(null)} />
          <BotActionButton label={msg('Continue editing my draft')} onClick={() => setEditState({
            base: conflict,
            settings: { ...conflict, ...Object.fromEntries(changed.map(field => [field, settings[field]])) },
            operationId: crypto.randomUUID(),
          })} />
        </div>
      </div> : null}
    </form>
  </article>;
}

type Workspace = FunctionReturnType<typeof api.phone.botWorkspaces>[number];

function workspaceRef(workspace: Workspace) {
  return { runnerId: workspace.ownerRunnerId, workspaceId: workspace.workspaceId, epoch: workspace.epoch };
}

function BotThreadLink({ threadId, children }: { threadId: string; children: ReactNode }) {
  const href = threadPath(threadId);
  return <a href={href} onClick={event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    go(href);
  }}>{children}</a>;
}

function StartConversation({ token, workspace, botId }: { token: string; workspace: Workspace; botId: string }) {
  const mutate = useMutation(api.phone.actOnBotWorkspace);
  const command = useCommand(token);
  const operationId = useRef<string | undefined>(undefined);
  const threadId = command.state.kind === 'done' ? command.state.threadId : undefined;
  useEffect(() => {
    if (threadId) go(threadPath(threadId));
  }, [threadId]);
  return <div className="bot-device-start">
    <BotActionButton primary label={command.busy ? msg('Opening conversation…') : msg('New conversation')} disabled={command.busy} onClick={() => {
      const id = operationId.current ??= crypto.randomUUID();
      void command.run(() => mutate({ token, runnerId: workspace.ownerRunnerId, input: {
        workspaceId: workspace.workspaceId, epoch: workspace.epoch, operationId: id,
        action: { kind: 'conversation.start', botId },
      } }), undefined);
    }} />
    {command.state.kind === 'done' && !threadId
      ? <p role="status"><T>The new Bot conversation is unavailable.</T></p> : <CommandNote command={command} />}
  </div>;
}

function BotConversations({ token, workspace, botId }: { token: string; workspace: Workspace; botId: string }) {
  const [open, setOpen] = useState(false);
  const rows = useLiveQuery(api.phone.botConversations, open ? { token, ...workspaceRef(workspace), botId } : 'skip');
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><T>Conversations</T></summary>
    {rows === undefined ? <p role="status"><T>Loading…</T></p> : rows.length === 0
      ? <p><T>No Bot conversations yet.</T></p>
      : <ul>{rows.map(row => <li key={row.id}><BotThreadLink threadId={row.id}>{row.title}</BotThreadLink></li>)}</ul>}
  </details>;
}

function BotSchedules({ token, workspace }: { token: string; workspace: Workspace }) {
  const [open, setOpen] = useState(false);
  const rows = useLiveQuery(api.phone.botSchedules, open ? { token, ...workspaceRef(workspace) } : 'skip');
  const status = {
    active: <T>Active</T>,
    paused: <T>Paused</T>,
    finished: <T>Finished</T>,
  };
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><T>Bot schedules</T></summary>
    {rows === undefined ? <p role="status"><T>Loading…</T></p> : rows.length === 0
      ? <p><T>No Bot schedules.</T></p>
      : <ul>{rows.map(row => <li key={row.id}>
        <strong>{row.title}</strong> · {row.target}<br />
        {row.whenText} · {status[row.status]}
        {row.nextRunAt ? <><br /><T>Next run</T> <time dateTime={row.nextRunAt}>{new Date(row.nextRunAt).toLocaleString()}</time></> : null}
      </li>)}</ul>}
  </details>;
}
type Action = FunctionArgs<typeof api.phone.actOnBotWorkspace>['input']['action'];

function useWorkspaceAction(token: string, workspace: Workspace) {
  const mutation = useMutation(api.phone.actOnBotWorkspace);
  const command = useCommand<Action>(token, { keepDone: true });
  const [retry, setRetry] = useState<{ operationId: string; action: Action }>();
  const id = 'id' in command.state ? command.state.id : undefined;
  const reply = useLiveQuery(api.phone.command, id ? { token, commandId: id as Id<'commands'> } : 'skip');
  const result = reply?.state === 'done' ? reply.result as {
    outcome?: string; rows?: { id: string; text: string }[]; revision?: string; draft?: string;
  } | undefined : undefined;
  const send = (action: Action) => {
    const prior = retry && JSON.stringify(retry.action) === JSON.stringify(action) ? retry : undefined;
    const operationId = prior?.operationId ?? crypto.randomUUID();
    setRetry({ operationId, action });
    return command.run(() => mutation({ token, runnerId: workspace.ownerRunnerId,
      input: { workspaceId: workspace.workspaceId, epoch: workspace.epoch, operationId, action },
    }), action);
  };
  return { command, result, send };
}

type ActionDraft = { operationId: string; action: Action; commandId?: Id<'commands'> };
type ActionResult = { outcome: string; rows?: { id: string; text: string }[]; revision?: string; draft?: string };

function useActionDraft(token: string, workspace: Workspace, scopeKey: string, checkErasure = false, registerDrafts = false) {
  const convex = useConvex();
  const key = `bot-action-draft:${workspace.ownerRunnerId}:${workspace.workspaceId}:${workspace.epoch}:${scopeKey}`;
  const translate = useMessages();
  const mutation = useMutation(api.phone.actOnBotWorkspace);
  const [draft, setDraft] = useState<ActionDraft | null>(() => {
    try {
      const stored = readNoteDraft(localStorage, sessionStorage, key) as ActionDraft | null;
      return typeof stored?.operationId === 'string' && typeof stored.action?.kind === 'string' ? stored : null;
    } catch {
      return null;
    }
  });
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState('');
  const ownedSlot = useRef<string | undefined>(undefined);
  const registration = useRef<{ token: string; storeId: string; target: ErasureTarget; answer: Promise<boolean> } | undefined>(undefined);
  const reply = useLiveQuery(api.phone.command, draft?.commandId ? { token, commandId: draft.commandId } : 'skip');
  const result = reply?.state === 'done' ? reply.result as ActionResult | undefined : undefined;
  const waiting = sending || !!draft?.commandId && (reply === undefined || reply?.state === 'pending' || reply?.state === 'taken');

  useEffect(() => {
    if (!registerDrafts) { persist(key, draft); return; }
    const target = noteDraftTarget(workspace.workspaceId, draft?.action);
    let closed = false;
    async function keep() {
      if (!draft || !target) {
        if (!navigator.locks) {
          persist(key, draft);
          return;
        }
        await withManagedNoteStorage(() => {
          if (closed) return;
          dropManagedNoteDraft(localStorage, sessionStorage, key, ownedSlot.current);
          persist(key, draft);
        });
        return;
      }
      const storeId = await withManagedNoteStorage(() => managedNoteStoreId(localStorage, () => crypto.randomUUID()));
      if (closed) return;
      let checked = registration.current;
      if (!checked || checked.token !== token || checked.storeId !== storeId || !matchesNoteTarget(checked.target, target)) {
        checked = { token, storeId, target, answer: convex.mutation(api.phone.registerBotNoteDraft, { token, storeId, target }) };
        registration.current = checked;
      }
      let allowed;
      try { allowed = await checked.answer; }
      catch (error) {
        if (registration.current === checked) registration.current = undefined;
        throw error;
      }
      await withManagedNoteStorage(() => {
        if (closed) return;
        if (allowed && !ownedSlot.current && matchesManagedNoteDraft(localStorage, sessionStorage, key, draft)) return;
        const slot = ownedSlot.current ??= crypto.randomUUID();
        if (!allowed) removeManagedNoteDrafts(localStorage, sessionStorage, [target]);
        if (!allowed || !saveManagedNoteDraft(localStorage, sessionStorage, key, slot, draft)) {
          setDraft(current => matchesNoteTarget(noteDraftTarget(workspace.workspaceId, current?.action), target) ? null : current);
        }
      });
    }
    keep().catch(() => { /* Unregistered changes stay in this tab until the backend is available. */ });
    return () => { closed = true; };
  }, [convex, draft, key, registerDrafts, token, workspace.workspaceId]);

  const target = noteDraftTarget(workspace.workspaceId, draft?.action);
  const entryId = target?.entryId;
  const kind = target?.scope.kind;
  const scopeId = target?.scope.id;
  useEffect(() => {
    if (!checkErasure || !entryId || !kind || !scopeId) return;
    const target = { workspaceId: workspace.workspaceId, scope: { kind, id: scopeId }, entryId };
    const watch = convex.watchQuery(api.phone.botNoteErasures, { token, targets: [target] });
    function check() {
      try {
        if (!(registerDrafts && managedNoteWasErased(localStorage, target)) && watch.localQueryResult()?.[0] !== true) return;
        setDraft(current => matchesNoteTarget(noteDraftTarget(workspace.workspaceId, current?.action), target) ? null : current);
        clearErasedDrafts(sessionStorage, [{ key, target }], [true]);
        if (registerDrafts && !managedNoteWasErased(localStorage, target)) {
          withManagedNoteStorage(() => removeManagedNoteDrafts(localStorage, sessionStorage, [target])).catch(() => {});
        }
      } catch {
        // An unavailable backend provides no evidence that a draft was erased.
      }
    }
    const stop = watch.onUpdate(check);
    if (registerDrafts) window.addEventListener('storage', check);
    check();
    return () => {
      stop();
      if (registerDrafts) window.removeEventListener('storage', check);
    };
  }, [checkErasure, convex, entryId, key, kind, registerDrafts, scopeId, token, workspace.workspaceId]);

  function edit(action: Action | null) {
    setDraft(action ? { operationId: crypto.randomUUID(), action } : null);
    setProblem('');
  }

  async function submit(action?: Action) {
    if (waiting) return;
    const matchingRemoval = action?.kind === 'note.remove' && draft?.action.kind === 'note.remove' &&
      draft.action.entryId === action.entryId;
    const next = action && !matchingRemoval ? { action, operationId: crypto.randomUUID() } : draft;
    if (!next) return;
    setSending(true);
    setProblem('');
    setDraft(next);
    try {
      const commandId = await mutation({ token, runnerId: workspace.ownerRunnerId,
        input: { workspaceId: workspace.workspaceId, epoch: workspace.epoch, operationId: next.operationId, action: next.action },
      });
      setDraft(current => current?.operationId === next.operationId ? { ...next, commandId } : current);
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setSending(false);
    }
  }

  return { draft: draft?.action, result, waiting, edit, submit,
    problem: problem || (reply?.state === 'failed' ? reply.note || translate(msg('The Runner refused the action.')) : '') };
}

function Notes({ token, workspace, scope, checkErasure, registerDrafts }: {
  token: string; workspace: Workspace; scope: Workspace['notes'][number]; checkErasure: boolean; registerDrafts: boolean;
}) {
  const translate = useMessages();
  const action = useActionDraft(token, workspace, `notes:${scope.scope}:${scope.scopeId}`, checkErasure, registerDrafts);
  const initial = { scope: { kind: scope.scope, id: scope.scopeId }, expectedRevision: scope.revision };
  const draft = action.draft?.kind === 'note.edit' || action.draft?.kind === 'note.add' ? action.draft : undefined;
  const saved = action.result?.outcome === 'saved';
  const conflict = action.result?.outcome === 'conflict';
  const disabled = action.waiting || conflict;
  const removal = action.draft?.kind === 'note.remove' ? action.draft : undefined;
  return <details>
    <summary><T>Notes</T></summary>
    {scope.rows.map(row => <div key={row.id} className="bot-device-note">
      <p>{row.text}</p>
      {row.pinned ? null : <div className="bot-device-actions">
        <BotActionButton label={msg('Edit')} tooltip={msg('Edit this note')} disabled={disabled}
          onClick={() => action.edit({ kind: 'note.edit', ...initial, entryId: row.id, text: row.text })} />
        <BotActionButton label={msg('Remove')} tooltip={msg('Remove this note')} disabled={disabled || !!draft && !saved}
          onClick={() => void action.submit({ kind: 'note.remove', ...initial, entryId: row.id })} />
      </div>}
    </div>)}
    {removal && !saved && !scope.rows.some(row => row.id === removal.entryId) ?
      <BotActionButton label={msg('Retry removal')} disabled={disabled} onClick={() => void action.submit()} /> : null}
    <form onSubmit={event => {
      event.preventDefault();
      if (draft?.text.trim() && !disabled && !saved) void action.submit();
    }}>
      <label>{draft?.kind === 'note.edit' ? <T>Edit note</T> : <T>Add note</T>}<textarea value={draft?.text ?? ''} onChange={event => {
        const text = event.target.value;
        action.edit(draft && !saved ? { ...draft, text } : { kind: 'note.add', ...initial, text });
      }} rows={3} maxLength={300} disabled={disabled} /></label>
      <BotActionButton type="submit" primary label={msg('Save note')} disabled={disabled || saved || !draft?.text.trim()} />
    </form>
    {action.waiting ? <p role="status"><T>Waiting for Runner…</T></p> : null}
    {action.problem ? <p role="alert">{action.problem}</p> : null}
    {saved ? <BotActionButton label={msg('Clear saved draft')} onClick={() => action.edit(null)} /> : null}
    {conflict ? <div role="status">
      <h3><T>Notes changed on the Runner</T></h3>
      {action.result?.rows?.map(row => <p key={row.id}>{translate(msg('Saved: {value}'), { value: row.text })}</p>)}
      {draft?.text ? <p>{translate(msg('Draft: {value}'), { value: draft.text })}</p> : null}
      <div className="bot-device-actions">
        <BotActionButton label={msg('Use saved notes')} onClick={() => action.edit(null)} />
        {draft ? <BotActionButton label={msg('Continue editing my draft')} onClick={() => {
          if (action.result?.revision) action.edit({ ...draft, expectedRevision: action.result.revision });
        }} /> : null}
      </div>
    </div> : null}
  </details>;
}

function GroupView({ token, workspace, group, checkErasure, registerDrafts }: {
  token: string; workspace: Workspace; group: Workspace['groups'][number]; checkErasure: boolean; registerDrafts: boolean;
}) {
  const translate = useMessages();
  const action = useActionDraft(token, workspace, `group:${group.id}`);
  const text = action.draft?.kind === 'group.post' ? action.draft.text : '';
  const saved = action.result?.outcome === 'saved';
  const scope = workspace.notes.find(row => row.scope === 'group' && row.scopeId === group.id);
  return <details className="bot-device-card">
    <summary>{group.title}</summary>
    <p className="bot-device-meta"><BotWorkStatus status={group.status} />{group.queued ? <> · {translate(msg('{count} queued'), { count: group.queued })}</> : null}</p>
    {group.events.map(row => <p key={row.id}>{row.text}</p>)}
    {scope ? <Notes token={token} workspace={workspace} scope={scope} checkErasure={checkErasure} registerDrafts={registerDrafts} /> : null}
    <form onSubmit={event => { event.preventDefault(); if (text.trim() && !saved) void action.submit(); }}>
      <label><T>Message the Group</T><textarea value={text} rows={3} maxLength={30_000} onChange={event => {
        action.edit({ kind: 'group.post', groupId: group.id, text: event.target.value });
      }} disabled={action.waiting} /></label>
      <BotActionButton type="submit" primary label={msg('Post to Group')} disabled={!text.trim() || action.waiting || saved} />
    </form>
    {action.waiting ? <p role="status"><T>Waiting for Runner…</T></p> : null}
    {action.problem ? <p role="alert">{action.problem}</p> : null}
    {saved ? <BotActionButton label={msg('Clear sent draft')} onClick={() => action.edit(null)} /> : null}
  </details>;
}

const workStatus = new Map<string, ReactNode>([
  ['idle', <T>Idle</T>],
  ['reserved', <T>Reserved</T>],
  ['admitted', <T>Accepted</T>],
  ['queued', <T>Queued</T>],
  ['running', <T>Running</T>],
  ['waiting_work', <T>Waiting for replies</T>],
  ['finalizing', <T>Finishing</T>],
  ['done', <T>Done</T>],
  ['completed', <T>Done</T>],
  ['failed', <T>Failed</T>],
  ['interrupted', <T>Interrupted</T>],
  ['stopped', <T>Stopped</T>],
  ['returning', <T>Returning result</T>],
  ['returned', <T>Result returned</T>],
  ['uncertain', <T>Needs review</T>],
  ['cancelled', <T>Cancelled</T>],
  ['abandoned', <T>Wait ended</T>],
]);

function BotWorkStatus({ status }: { status: string }) {
  return <span className="bot-device-status">{workStatus.get(status) ?? <T>Unknown status</T>}</span>;
}

function TaskView({ token, workspace, task }: { token: string; workspace: Workspace; task: Workspace['tasks'][number] }) {
  const action = useWorkspaceAction(token, workspace);
  const busy = ['reserved', 'queued', 'running', 'waiting_work'].includes(task.status);
  return <li className="bot-device-row">
    <BotThreadLink threadId={task.threadId}>{task.title}</BotThreadLink>
    <BotWorkStatus status={task.status} />
    {busy ? <BotActionButton label={msg('Stop task')} disabled={action.command.busy} onClick={() => void action.send({
      kind: 'task.stop', taskId: task.id, expectedRevision: task.revision,
    })} /> : null}
    <CommandNote command={action.command} />
  </li>;
}

function StoredNoteSweep({ token }: { token: string }) {
  const convex = useConvex();
  useEffect(() => {
    const stops: (() => void)[] = [];
    try {
      const drafts = savedNoteDrafts(sessionStorage);
      for (let offset = 0; offset < drafts.length; offset += 32) {
        const batch = drafts.slice(offset, offset + 32);
        const watch = convex.watchQuery(api.phone.botNoteErasures, { token, targets: batch.map(draft => draft.target) });
        function check() {
          try {
            const answer = watch.localQueryResult();
            if (answer) clearErasedDrafts(sessionStorage, batch, answer);
          } catch {
            // Keep drafts if storage or the backend is unavailable.
          }
        }
        stops.push(watch.onUpdate(check));
        check();
      }
    } catch {
      // A tab with storage disabled has nothing to sweep.
    }
    return () => { for (const stop of stops) stop(); };
  }, [convex, token]);
  return null;
}

function ManagedNoteSweep({ token }: { token: string }) {
  const convex = useConvex();
  useEffect(() => {
    let closed = false;
    let checking = false;
    async function sweep() {
      if (checking || closed) return;
      checking = true;
      try {
        const storeId = await withManagedNoteStorage(() => managedNoteStoreId(localStorage, () => crypto.randomUUID()));
        let cursor: string | null = null;
        const visited = new Set<string>();
        do {
          if (closed) return;
          const page: FunctionReturnType<typeof api.phone.botNoteDraftErasures> = await convex.query(
            api.phone.botNoteDraftErasures, { token, storeId, ...(cursor === null ? {} : { cursor }) },
          );
          if (closed) return;
          if (page.targets.length) {
            const cleared = await withManagedNoteStorage(() => removeManagedNoteDrafts(localStorage, sessionStorage, page.targets));
            if (!closed && cleared.length) {
              await convex.mutation(api.phone.confirmBotNoteDraftErasures, { token, storeId, targets: cleared });
            }
          }
          cursor = page.cursor;
          if (cursor !== null && visited.has(cursor)) break;
          if (cursor !== null) visited.add(cursor);
        } while (cursor !== null);
      } catch {
        // A failed query or write stays pending until the next sweep.
      } finally {
        checking = false;
      }
    }
    void sweep();
    const timer = window.setInterval(() => { void sweep(); }, 10_000);
    return () => { closed = true; window.clearInterval(timer); };
  }, [convex, token]);
  return null;
}

export default function BotsPage({ token }: { token: string }) {
  const me = useLiveQuery(api.phone.me, { token });
  const backend = useBackendCapabilities(me);
  const capable = backendHasForkCapability(backend, ForkCapability.botWorkspaceProjection);
  const checkErasure = backendHasForkCapability(backend, ForkCapability.botNoteErasure);
  const registerDrafts = backendHasForkCapability(backend, ForkCapability.botNoteDraftErasure);
  const activityAvailable = backendHasForkCapability(backend, ForkCapability.botConversationLinks);
  const workspaces = useLiveQuery(api.phone.botWorkspaces, capable ? { token } : 'skip');
  return <main className="bot-device-page">
    <header className="bot-device-header">
      <a href="/" onClick={e => { e.preventDefault(); go('/'); }}><T>Threads</T></a>
      <h1><T>Bots</T></h1>
    </header>
    {checkErasure ? <StoredNoteSweep token={token} /> : null}
    {registerDrafts && navigator.locks ? <ManagedNoteSweep token={token} /> : null}
    {me && !capable ? <p><T>This backend needs an update to show Bots.</T></p> : null}
    {capable && workspaces === undefined ? <p><T>Loading Bots…</T></p> : null}
    {workspaces?.length === 0 ? <p><T>No Bot workspace is available on this device.</T></p> : null}
    {workspaces?.map(workspace => <div className="bot-device-workspace" key={`${workspace.ownerRunnerId}:${workspace.workspaceId}:${workspace.epoch}`}>
      {activityAvailable ? <div className="bot-device-card"><BotSchedules token={token} workspace={workspace} /></div> : null}
      <section className="bot-device-section">
        <h2><T>Bot profiles</T></h2>
        {workspace.profiles.length === 0 ? <p className="bot-device-meta"><T>No Bots available.</T></p> : null}
        {workspace.profiles.map(profile => <div className="bot-device-card" key={profile.id}>
          <ProfileEditor token={token} workspaceId={workspace.workspaceId} runnerId={workspace.ownerRunnerId} epoch={workspace.epoch} profile={profile}>
            {workspace.canStartConversations ? <StartConversation token={token} workspace={workspace} botId={profile.id} /> : null}
            {activityAvailable ? <BotConversations token={token} workspace={workspace} botId={profile.id} /> : null}
          </ProfileEditor>
          {workspace.notes.filter(scope => scope.scope === 'bot' && scope.scopeId === profile.id)
            .map(scope => <Notes key={scope.scopeId} token={token} workspace={workspace} scope={scope} checkErasure={checkErasure} registerDrafts={registerDrafts} />)}
        </div>)}
      </section>
      {workspace.groups.length > 0 ? <section className="bot-device-section">
        <h2><T>Groups</T></h2>
        {workspace.groups.map(group => <GroupView key={group.id} token={token} workspace={workspace} group={group} checkErasure={checkErasure} registerDrafts={registerDrafts} />)}
      </section> : null}
      {workspace.tasks.length > 0 ? <section className="bot-device-section">
        <h2><T>Tasks</T></h2>
        <ul className="bot-device-list">{workspace.tasks.map(task => <TaskView key={task.id} token={token} workspace={workspace} task={task} />)}</ul>
      </section> : null}
      {workspace.requests.length > 0 ? <section className="bot-device-section">
        <h2><T>Requests</T></h2>
        <ul className="bot-device-list">{workspace.requests.map(request => <li className="bot-device-row" key={request.id}>
          <BotThreadLink threadId={request.targetThreadId}><T>Bot request</T></BotThreadLink>
          <BotWorkStatus status={request.status} />
        </li>)}</ul>
      </section> : null}
    </div>)}
  </main>;
}

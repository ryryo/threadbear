// A runner opts in on its heartbeat. Everything here talks to Convex, even
// while the runner is asleep. Saving a thought never queues an agent turn.
import { useState } from 'react';
import { msg, T, useMessages } from 'gt-react';
import { useConvex, useMutation } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import { useLiveQuery } from './live';
import { useInbox } from './inbox';
import { errorText } from './command';
import { TaskList } from './project-tasks-view';
import { cleanTitle, isClosed, TASK_TITLE_MAX, type ProjectTask } from './project-tasks';
import { threadPath } from './route';
import * as Icon from './icons';

type Runner = { token: string; runnerId: string };
type Projects = Map<string, string>;
type HistoryPage = FunctionReturnType<typeof api.phone.taskActivity>;

function memberships(task: ProjectTask): string[] {
  return task.projectIds ?? (task.projectId && task.projectId !== 'unfiled' ? [task.projectId] : []);
}

function labels(task: ProjectTask, projects: Projects, translate: ReturnType<typeof useMessages>): string {
  const names = memberships(task).map((id) => projects.get(id) ?? translate(msg('Archived project')));
  return [...(names.length ? names : [translate(msg('No project'))]), ...(task.tags ?? [])].join(' · ');
}

export function TaskWorkspace({ token }: { token: string }) {
  const translate = useMessages();
  const enabled = useLiveQuery(api.phone.runners, { token })?.filter((r) => r.taskWorkspace);
  const [chosen, choose] = useState('');
  if (!enabled) return <div className="muted pad"><T>Loading…</T></div>;
  const runner = enabled.find((r) => r.runnerId === chosen) ?? enabled.find((r) => r.main) ?? enabled[0];
  if (!runner) return <div className="muted pad"><T>Turn on the Tasks experiment on your Mac to use this page.</T></div>;
  return (
    <main className="workspace">
      {enabled.length > 1 ? (
        <select title={translate(msg('Whose tasks to show'))} aria-label={translate(msg('Runner'))} value={runner.runnerId} onChange={(e) => choose(e.target.value)}>
          {enabled.map((r) => <option key={r.runnerId} value={r.runnerId}>{r.name}</option>)}
        </select>
      ) : null}
      <RunnerTasks key={runner.runnerId} token={token} runnerId={runner.runnerId} />
    </main>
  );
}

function RunnerTasks({ token, runnerId }: Runner) {
  const translate = useMessages();
  const live = useLiveQuery(api.phone.allTasks, { token, runnerId });
  const projects = useLiveQuery(api.phone.projects, { token });
  const threads = (useInbox() ?? []).filter((t) => t.runnerId === runnerId);
  const [selected, select] = useState<string>();
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  if (!live || !projects) return <div className="muted pad"><T>Loading…</T></div>;
  const names = new Map(projects.filter((p) => p.runnerId === runnerId).map((p) => [p.id, p.title]));
  const tags = [...new Set(live.flatMap((t) => t.tags ?? []))].sort();
  const task = live.find((t) => t.id === selected);
  const query = search.trim().toLowerCase();
  const shown = live.filter((t) => {
    if (query && ![t.title, t.details, labels(t, names, translate), '#' + t.number].join(' ').toLowerCase().includes(query)) return false;
    if (!filter) return true;
    if (filter === 'unfiled') return !memberships(t).length;
    if (filter.startsWith('tag:')) return t.tags?.includes(filter.slice(4));
    return memberships(t).includes(filter);
  });
  const open = shown.filter((t) => !isClosed(t.state)).length;
  return (
    <div className={'workspace-panes' + (task ? ' has-detail' : '')}>
      <section className="workspace-list">
        <header>
          <h1><T>Tasks</T></h1>
          <span className="muted">{translate(msg('{count} open'), { count: open })}</span>
          <select title={translate(msg('Filter by project or tag'))} aria-label={translate(msg('Filter tasks'))} value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">{translate(msg('All tasks'))}</option>
            <option value="unfiled">{translate(msg('No project'))}</option>
            <optgroup label={translate(msg('Projects'))}>{[...names].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</optgroup>
            <optgroup label={translate(msg('Tags'))}>{tags.map((tag) => <option key={tag} value={'tag:' + tag}>{tag}</option>)}</optgroup>
          </select>
          <input type="search" title={translate(msg('Search by title, number, details, project or tag'))} aria-label={translate(msg('Search tasks'))} value={search} onChange={(e) => setSearch(e.target.value)} placeholder={translate(msg('Search tasks'))} />
        </header>
        <Capture token={token} runnerId={runnerId} projects={names} saved={(id) => { setFilter(''); setSearch(''); select(id); }} />
        {shown.length ? (
          <TaskList token={token} runnerId={runnerId} projectId="unfiled" threads={threads} live={shown} workspace={{ selected, select, labels: (t) => labels(t, names, translate) }} />
        ) : <p className="muted">{live.length ? translate(msg('No matching tasks.')) : translate(msg('Add a task to come back to later.'))}</p>}
      </section>
      {task ? <TaskHistory key={task.id} token={token} runnerId={runnerId} task={task} projects={names} close={() => select(undefined)} /> : null}
    </div>
  );
}

function Capture({ token, runnerId, projects, saved }: Runner & { projects: Projects; saved: (id: string) => void }) {
  const translate = useMessages();
  const create = useMutation(api.phone.createTask);
  const [draft, setDraft] = useState('');
  const [projectIds, setProjects] = useState<string[]>([]);
  const [rawTags, setTags] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const title = cleanTitle(draft);
  const add = async () => {
    if (!title || busy) return;
    setBusy(true);
    setProblem('');
    const tags = [...new Set(rawTags.split(',').map((s) => s.trim()).filter(Boolean))];
    try {
      const made = await create({ token, runnerId, projectId: projectIds[0] ?? 'unfiled', projectIds, tags, title });
      setDraft('');
      setTags('');
      setProjects([]);
      saved(made.id);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="capture-task" onSubmit={(e) => { e.preventDefault(); void add(); }}>
      <div>
        <Icon.Plus />
        <input title={translate(msg('Save to Backlog without starting a thread'))} aria-label={translate(msg('New task'))} placeholder={translate(msg('Add a task for later…'))} disabled={busy} value={draft} maxLength={TASK_TITLE_MAX} onChange={(e) => setDraft(e.target.value)} />
        <button className="save-task" title={translate(msg('Add to Backlog'))} disabled={!title || busy}>{busy ? <span className="spinner" /> : translate(msg('Save'))}</button>
      </div>
      {draft || rawTags || projectIds.length ? (
        <div>
          <select title={translate(msg('Add up to 12 projects'))} aria-label={translate(msg('Add a project'))} value="" disabled={busy || projectIds.length >= 12} onChange={(e) => setProjects([...projectIds, e.target.value])}>
            <option value="" disabled>{projectIds.length ? translate(msg('Add project')) : translate(msg('No project'))}</option>
            {[...projects].filter(([id]) => !projectIds.includes(id)).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          {projectIds.map((id) => <button key={id} type="button" disabled={busy} title={translate(msg('Remove {name}'), { name: projects.get(id) ?? '' })} onClick={() => setProjects(projectIds.filter((p) => p !== id))}>{projects.get(id)} ×</button>)}
          <input title={translate(msg('Separate tags with commas'))} aria-label={translate(msg('Tags'))} placeholder={translate(msg('Tags, separated by commas'))} disabled={busy} value={rawTags} onChange={(e) => setTags(e.target.value)} />
        </div>
      ) : null}
      {problem ? <p className="tasks-problem" role="alert">{problem}</p> : null}
    </form>
  );
}

function TaskHistory({ token, runnerId, task, projects, close }: Runner & { task: ProjectTask; projects: Projects; close: () => void }) {
  const translate = useMessages();
  const args = { token, runnerId, taskId: task.id };
  const latest = useLiveQuery(api.phone.taskActivity, args);
  const convex = useConvex();
  const comment = useMutation(api.phone.commentTask);
  const [earlier, setEarlier] = useState<HistoryPage[]>([]);
  const [busy, setBusy] = useState<'loading' | 'saving'>();
  const [problem, setProblem] = useState('');
  const [body, setBody] = useState('');
  const [comments, showComments] = useState(false);
  const before = (earlier[0] ?? latest)?.before;
  // Once the user pages back, keep the first live page too. New changes
  // push rows off the head page while older pages keep their original cursor.
  const all = [...earlier.flatMap((p) => p.items), ...(latest?.items ?? [])];
  const items = [...new Map(all.map((item) => [item.id, item])).values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const save = async () => {
    if (!body.trim() || busy) return;
    setBusy('saving');
    setProblem('');
    try {
      await comment({ ...args, body: body.trim() });
      setBody('');
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  const load = async () => {
    if (!before || busy) return;
    setBusy('loading');
    setProblem('');
    try {
      const page = await convex.query(api.phone.taskActivity, { ...args, before });
      setEarlier([page, ...(earlier.length || !latest ? earlier : [latest])]);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <aside className="task-history">
      <header>
        <span className="muted">#{task.number} · {labels(task, projects, translate)}</span>
        <button title={translate(msg('Close task'))} aria-label={translate(msg('Close task'))} onClick={close}><Icon.Close /></button>
      </header>
      <h2>{task.title}</h2>
      {task.details ? <p>{task.details}</p> : null}
      {task.answer ? <p>{task.answer}</p> : null}
      {task.threadIds.map((id, i) => <a key={id} title={translate(msg('Open linked thread'))} href={threadPath(id)}>{translate(msg('Thread {number}'), { number: i + 1 })} ↗ </a>)}
      <header className="history-filter">
        <button title={translate(msg('Show comments and changes'))} aria-pressed={!comments} onClick={() => showComments(false)}><T>Activity</T></button>
        <button title={translate(msg('Only show comments'))} aria-pressed={comments} onClick={() => showComments(true)}><T>Comments</T></button>
      </header>
      {before ? <button title={translate(msg('Load older activity'))} disabled={!!busy} onClick={() => void load()}>{busy === 'loading' ? <span className="spinner" /> : translate(msg('Show older'))}</button> : null}
      {!latest ? <span className="spinner" /> : null}
      {items.filter((item) => !comments || item.kind === 'comment').map((item) => (
        <article key={item.id} className={item.kind}>
          <strong>{item.by === 'you' ? translate(msg('You')) : item.by === 'agent' ? translate(msg('Agent')) : translate(msg('Librarian'))}</strong>
          <time dateTime={item.createdAt}>{new Date(item.createdAt).toLocaleString()}</time>
          {item.threadId ? <a href={threadPath(item.threadId)} title={translate(msg('Open the source thread'))}> ↗</a> : null}
          <p>{item.body}</p>
        </article>
      ))}
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <textarea rows={3} maxLength={2000} disabled={busy === 'saving'} title={translate(msg('Leave a comment without starting a thread'))} aria-label={translate(msg('Comment'))} placeholder={translate(msg('Write a comment…'))} value={body} onChange={(e) => setBody(e.target.value)} />
        <button className="save-task" disabled={!body.trim() || !!busy} title={translate(msg('Add comment'))}>{busy === 'saving' ? <span className="spinner" /> : translate(msg('Comment'))}</button>
      </form>
      {problem ? <p role="alert" className="tasks-problem">{problem}</p> : null}
    </aside>
  );
}

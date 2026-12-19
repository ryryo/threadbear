// A runner opts in on its heartbeat. Everything here talks to Convex, even
// while the runner is asleep. Saving a thought never queues an agent turn.
import { useState } from 'react';
import { msg, T, useMessages } from 'gt-react';
import { useConvex, useMutation } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import { useLiveQuery } from './live';
import { useInbox } from './inbox';
import type { ThreadRow } from './sections';
import { errorText } from './command';
import { Mark, useTicks } from './project-tasks-view';
import { cleanTitle, isClosed, statusOf, threadLive, withTicks, TASK_TITLE_MAX, type ProjectTask, type Status } from './project-tasks';
import { counts, GROUPS, lines, loadView, quietKey, rows, saveView, sections, SORTS, VIEW_DEFAULT, when, workspaceGroup, type Line, type Show, type View } from './task-view';
import { MenuChoice, Pop } from './menu';
import { useClock } from './clock';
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
  const live = useLiveQuery(api.phone.allTasks, { token, runnerId });
  const projects = useLiveQuery(api.phone.projects, { token });
  const threads = (useInbox() ?? []).filter((t) => t.runnerId === runnerId);
  if (!live || !projects) return <div className="muted pad"><T>Loading…</T></div>;
  const names = new Map(projects.filter((p) => p.runnerId === runnerId).map((p) => [p.id, p.title]));
  return <TasksPage token={token} runnerId={runnerId} live={live} names={names} threads={threads} />;
}

// The page itself, given the runner's tasks (web/tasks-fixture.html shows it
// on sample ones).
export function TasksPage({ token, runnerId, live, names, threads }: Runner & { live: ProjectTask[]; names: Projects; threads: ThreadRow[] }) {
  const translate = useMessages();
  const [selected, select] = useState<string>();
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  const [view, keepView] = useState(loadView);
  const now = useClock();
  const setView = (v: View) => {
    keepView(v);
    saveView(v);
  };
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
  const byId = new Map(threads.map((t) => [t.threadId, t]));
  const status = (t: ProjectTask) => statusOf(t, (id) => {
    const row = byId.get(id);
    return row ? threadLive(row) : undefined;
  });
  const c = counts(shown.map((t) => [t, status(t)]), now);
  return (
    <div className={'workspace-panes' + (task ? ' has-detail' : '')}>
      <section className="workspace-list">
        <header>
          <h1><T>Tasks</T></h1>
          <span className="muted task-counts">
            <span title={translate(msg("Tasks here that aren't done or dropped"))}>{translate(msg('{count} open'), { count: c.open })}</span>
            {c.needsYou ? <span title={translate(msg('Open tasks here waiting on you'))}>{translate(c.needsYou === 1 ? msg('{count} needs you') : msg('{count} need you'), { count: c.needsYou })}</span> : null}
            {c.addedThisWeek ? <span title={translate(msg('Tasks here added in the last 7 days'))}>{translate(msg('{count} added this week'), { count: c.addedThisWeek })}</span> : null}
          </span>
          <select title={translate(msg('Filter by project or tag'))} aria-label={translate(msg('Filter tasks'))} value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">{translate(msg('All tasks'))}</option>
            <option value="unfiled">{translate(msg('No project'))}</option>
            <optgroup label={translate(msg('Projects'))}>{[...names].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</optgroup>
            <optgroup label={translate(msg('Tags'))}>{tags.map((tag) => <option key={tag} value={'tag:' + tag}>{tag}</option>)}</optgroup>
          </select>
          <input type="search" title={translate(msg('Search by title, number, details, project or tag'))} aria-label={translate(msg('Search tasks'))} value={search} onChange={(e) => setSearch(e.target.value)} placeholder={translate(msg('Search tasks'))} />
        </header>
        <div className="task-capture-row">
          <Capture token={token} runnerId={runnerId} projects={names} saved={(id) => { setFilter(''); setSearch(''); select(id); }} />
          <ViewMenus view={view} setView={setView} />
        </div>
        {shown.length ? (
          <WorkspaceList token={token} runnerId={runnerId} now={now} all={live} shown={shown} status={status} view={view} setView={setView} projects={names} selected={selected} select={select} />
        ) : <p className="muted">{live.length ? translate(msg('No matching tasks.')) : translate(msg('Add a task to come back to later.'))}</p>}
      </section>
      {task ? <TaskHistory key={task.id} token={token} runnerId={runnerId} task={task} projects={names} close={() => select(undefined)} /> : null}
    </div>
  );
}

const SWITCHES: { key: keyof Show; label: string }[] = [
  { key: 'closed', label: 'Done and dropped' },
  { key: 'subtaskRows', label: 'Subtasks as their own rows' },
  { key: 'agentAdded', label: 'Tasks agents added' },
];

// The three small menus beside the add box, as on the Mac: which tasks show,
// their order, and their headings. Each is blue while it's off its default.
function ViewMenus({ view, setView }: { view: View; setView: (v: View) => void }) {
  const translate = useMessages();
  const showing = SWITCHES.some(({ key }) => view.show[key] !== VIEW_DEFAULT.show[key]);
  return (
    <div className="task-tools">
      <Pop title={translate(msg('Choose which tasks show'))} icon={<Icon.Filter />} lit={showing}>
        {() =>
          SWITCHES.map(({ key, label }) => (
            <MenuChoice key={key} toggle icon={<Icon.Check />} label={label} on={view.show[key]} pick={() => setView({ ...view, show: { ...view.show, [key]: !view.show[key] } })} />
          ))
        }
      </Pop>
      <Pop title={`Sort tasks: ${SORTS.find((s) => s.sort === view.sort)?.label}`} icon={<Icon.Sort />} lit={view.sort !== VIEW_DEFAULT.sort}>
        {(close) =>
          SORTS.map(({ sort, label }) => (
            <MenuChoice key={sort} icon={<Icon.Sort />} label={label} on={view.sort === sort} pick={() => { setView({ ...view, sort }); close(); }} />
          ))
        }
      </Pop>
      <Pop title={`Group tasks: ${GROUPS.find((g) => g.group === view.group)?.label}`} icon={<Icon.Stack />} lit={view.group !== VIEW_DEFAULT.group}>
        {(close) =>
          GROUPS.map(({ group, label }) => (
            <MenuChoice key={group} icon={<Icon.Stack />} label={label} on={view.group === group} pick={() => { setView({ ...view, group }); close(); }} />
          ))
        }
      </Pop>
    </div>
  );
}

type ListProps = Runner & {
  now: number;
  all: ProjectTask[];
  shown: ProjectTask[];
  status: (t: ProjectTask) => Status;
  view: View;
  setView: (v: View) => void;
  projects: Projects;
  selected?: string;
  select: (id: string) => void;
};

// The one list: newest added first with no headings, until the menus say
// otherwise. A row with subtasks folds them, with a count, and opens them in
// place; agent subtasks nobody has touched for two weeks sink into one dim line.
function WorkspaceList({ token, runnerId, now, all, shown, status, view, setView, projects, selected, select }: ListProps) {
  const translate = useMessages();
  const { ticks, sending, problem, setProblem, tick } = useTicks(token, runnerId);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const flip = (set: ReadonlySet<string>, key: string) => {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    return next;
  };
  const pair = (t: ProjectTask): [ProjectTask, Status] => [t, status(t)];
  const allPairs = withTicks(all, ticks).map(pair);
  const shownIds = new Set(shown.map((t) => t.id));
  const matching = allPairs.filter(([t]) => shownIds.has(t.id));
  const list = lines(matching, allPairs, view.show, view.sort);
  const hidden = view.show.closed ? 0 : matching.filter(([, s]) => isClosed(s)).length;
  const byStatus = view.group === 'status';
  const parentOf = (t: ProjectTask) => (t.parentId ? all.find((p) => p.id === t.parentId && p.projectId === t.projectId) : undefined);

  const taskRow = (line: Line, depth: number, open: boolean | undefined, quiet: boolean, section: string) => {
    const t = line.task;
    const busy = sending.has(t.id);
    const note = t.details?.trim().split('\n')[0];
    const secondary: string[] = [];
    if (depth > 0) {
      secondary.push(workspaceGroup(t, line.status));
      if (note) secondary.push(t.by && t.by !== 'you' ? `Why: ${note.replace(/^Why:\s*/, '')}` : note);
    } else {
      secondary.push(labels(t, projects, translate));
      if (!byStatus) secondary.push(workspaceGroup(t, line.status));
      const parent = parentOf(t);
      if (parent) secondary.push(`Subtask of ${parent.title}`);
      else if (note) secondary.push(note);
    }
    return (
      <li key={`${section}:${depth}:${t.id}`} className={`task-row ${selected === t.id ? 'chosen' : ''} ${quiet ? 'quiet' : ''}`} style={{ paddingLeft: 4 + 18 * depth }}>
        <span className="task-fold">
          {open === undefined ? null : (
            <button title={`${open ? 'Hide' : 'Show'} subtasks of ${t.title}`} aria-label={`${open ? 'Hide' : 'Show'} subtasks of ${t.title}`} aria-expanded={open} onClick={() => setUnfolded(flip(unfolded, t.id))}>
              <Icon.Chevron className={open ? 'open' : ''} />
            </button>
          )}
        </span>
        <button
          className="task-tick"
          disabled={busy}
          aria-label={isClosed(t.state) ? `Open #${t.number} again` : t.type === 'question' ? `Mark #${t.number} settled` : `Mark #${t.number} done`}
          title={busy ? 'Saving it' : isClosed(t.state) ? 'Open it again' : t.type === 'question' ? 'Mark it settled' : 'Mark it done'}
          onClick={() => tick(t)}
        >
          {busy ? <span className="spinner" /> : <Mark status={line.status} question={t.type === 'question'} />}
        </button>
        <button className="task-body" onClick={() => select(t.id)} title={`Open task ${t.title}`}>
          <span className="task-text">
            <span className={`task-title ${isClosed(t.state) ? 'closed' : ''}`}>{t.title}</span>
            <span className="task-labels">{secondary.filter(Boolean).join(' · ')}</span>
          </span>
          {line.subtasks ? <span className="task-chip" title={`${line.subtasks[0]} of ${line.subtasks[1]} subtasks done`}><Icon.TurnDownRight />{translate(msg('{done} of {total}'), { done: line.subtasks[0], total: line.subtasks[1] })}</span> : null}
          {t.threadIds.length ? <span className="task-chip" title={`${t.threadIds.length} linked ${t.threadIds.length === 1 ? 'thread' : 'threads'}`}><Icon.Bubbles />{t.threadIds.length}</span> : null}
          <span className="task-when">{when(t, view.sort, now)}</span>
        </button>
      </li>
    );
  };

  return (
    <div className="task-sections">
      {problem ? (
        <div className="tasks-problem" role="alert">
          {problem}
          <button className="clear" title={translate(msg('Dismiss this note'))} aria-label={translate(msg('Dismiss this note'))} onClick={() => setProblem(undefined)}>
            <Icon.Close />
          </button>
        </div>
      ) : null}
      {sections(list, view.group, [...projects]).map((section) => {
        const folded = collapsed.has(section.key);
        return (
          <div key={section.key} className="task-group">
            {section.title ? (
              <button className="task-group-head" aria-expanded={!folded} title={`${folded ? 'Show' : 'Hide'} ${section.title} tasks`} onClick={() => setCollapsed(flip(collapsed, section.key))}>
                <span className="tasks-heading">{section.title}</span>
                <span className="count">{section.lines.length}</span>
                <Icon.ChevronDown />
              </button>
            ) : null}
            {folded ? null : (
              <ul className="task-list">
                {rows(section.lines, allPairs, unfolded, view.show, now).map((row) =>
                  row.kind === 'task' ? (
                    taskRow(row.line, row.depth, row.open, row.quiet, section.key)
                  ) : (
                    <li key={`${section.key}:quiet:${row.parent.id}`} className="task-row quiet" style={{ paddingLeft: 4 + 18 * row.depth }}>
                      <button
                        className="task-quiet"
                        aria-expanded={row.open}
                        title={`${row.open ? 'Hide' : 'Show'} ${row.count} quiet ${row.count === 1 ? 'subtask' : 'subtasks'} of ${row.parent.title}`}
                        onClick={() => setUnfolded(flip(unfolded, quietKey(row.parent.id)))}
                      >
                        <Icon.Chevron className={row.open ? 'open' : ''} />
                        {translate(msg('{count} quiet for over two weeks'), { count: row.count })}
                      </button>
                    </li>
                  ),
                )}
              </ul>
            )}
          </div>
        );
      })}
      {hidden ? (
        <button className="task-more" title={translate(msg('Show done and dropped tasks'))} onClick={() => setView({ ...view, show: { ...view.show, closed: true } })}>
          {translate(msg('{count} done or dropped'), { count: hidden })}
        </button>
      ) : null}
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

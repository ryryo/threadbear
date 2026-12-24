// A runner opts in on its heartbeat. Everything here talks to Convex, even
// while the runner is asleep. Saving a thought never queues an agent turn.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { msg, T, useMessages } from 'gt-react';
import { m } from './i18n/messages.ts';
import { useConvex, useMutation } from 'convex/react';
import type { FunctionReturnType } from 'convex/server';
import { api } from '../../convex/_generated/api';
import { useLiveQuery } from './live';
import { useInbox } from './inbox';
import type { ThreadRow } from './sections';
import { errorText } from './command';
import { useTicks } from './project-tasks-view';
import { Mark, NeedsYou, StatusWord } from './task-mark';
import { cleanTitle, isClosed, memberships, projectLabel, shownOf, STATUS_LABELS, threadLive, withTicks, TASK_TITLE_MAX, type ProjectTask, type Shown } from './project-tasks';
import { counts, GROUPS, lines, loadView, quietKey, rows, saveView, sections, SORTS, VIEW_DEFAULT, when, type Line, type Section, type Show, type View } from './task-view';
import { MenuChoice, Pop } from './menu';
import { useClock } from './clock';
import { go, threadPath, viewPath } from './route';
import * as Icon from './icons';
import { ActivityTimeline } from './task-activity-view';
import { getToday } from './days';
import { applySavedView, findSavedView, getViewChoice, getViewClock, isObject, matchesView, readTaskViews, resolveFilter } from './task-views';
import { deleteView, describeView, duplicateView, findBadgeHolder, getBadge, getCurrent, makeEmptyView, makeViewFromDraft, makeViewId, renameView, setBadge, setOrder, takeChange, updateView, VIEWS_MAX, type ParsedDraft, type ViewsEdit } from './task-view-edit';
import { findReading, makeConvexParser, type ReaderRunner } from './view-parse';
import { makeConvexAsker, type LibrarianAsker } from './task-librarian-ask';
import { LibrarianBox, LibrarianButton, type AnswerTasks } from './task-librarian-view';
import { ConditionLine, OrderTools, useOpen, useViewEditing, ViewMore, ViewTitle, type SavedViews, type ViewBadge } from './view-top';
import { BADGE_COLORS, type BadgeColor } from './task-views';
import { ViewDialog } from './view-dialog';
import { findTasksRunner } from './inbox-tasks';

type Runner = { token: string; runnerId: string };
// The open tasks an agent says it finished (phone:runners agentFinished, API 161).
type Finished = { taskId: string; threadId: string }[];
type Projects = Map<string, string>;
type HistoryPage = FunctionReturnType<typeof api.phone.taskActivity>;

const labels = (task: ProjectTask, projects: Projects) => [projectLabel(task, projects), ...(task.tags ?? [])].join(' · ');

// `open`: the task the address names (/tasks/<id>), as an Inbox task links to.
export function TaskWorkspace({ token, open }: { token: string; open?: string }) {
  const translate = useMessages();
  const enabled = useLiveQuery(api.phone.runners, { token })?.filter((r) => r.taskWorkspace);
  const [chosen, choose] = useState('');
  if (!enabled) return <div className="muted pad"><T>Loading…</T></div>;
  const runner = enabled.find((r) => r.runnerId === chosen) ?? findTasksRunner(enabled);
  if (!runner) return <div className="muted pad"><T>Turn on the Tasks experiment on your Mac to use this page.</T></div>;
  return (
    <main className="workspace">
      {enabled.length > 1 ? (
        <select title={translate(msg('Whose tasks to show'))} aria-label={translate(msg('Runner'))} value={runner.runnerId} onChange={(e) => choose(e.target.value)}>
          {enabled.map((r) => <option key={r.runnerId} value={r.runnerId}>{r.name}</option>)}
        </select>
      ) : null}
      <RunnerTasks key={runner.runnerId} token={token} runner={runner} open={open} />
    </main>
  );
}

function RunnerTasks({ token, runner, open }: { token: string; runner: ReaderRunner & { agentFinished?: Finished }; open?: string }) {
  const { runnerId } = runner;
  const live = useLiveQuery(api.phone.allTasks, { token, runnerId });
  const projects = useLiveQuery(api.phone.projects, { token });
  const prefs = useLiveQuery(api.phone.userPrefs, { token });
  const threads = (useInbox() ?? []).filter((t) => t.runnerId === runnerId);
  const convex = useConvex();
  const setPrefs = useMutation(api.phone.setUserPrefs);
  // The Mac's saved views, once it has synced any (an empty list too): the
  // list as it's kept, saved back whole on every change, and the runner
  // that reads a sentence into one.
  const now = useClock();
  const reading = findReading(runner, now);
  const asking = findReading(runner, now, 'askTask');
  const librarian = useMemo(() => makeConvexAsker(convex, token, runnerId, asking), [convex, token, runnerId, asking]);
  const saved = useMemo((): SavedViews | undefined => {
    if (prefs?.taskViews === undefined) return undefined;
    return {
      list: prefs.taskViews,
      rev: prefs.revs.taskViews ?? 0,
      save: async (list) => (await setPrefs({ token, patch: { taskViews: list } })).revs.taskViews ?? 0,
      parser: makeConvexParser(convex, token, runnerId, reading),
    };
  }, [prefs, setPrefs, convex, token, runnerId, reading]);
  if (!live || !projects || prefs === undefined) return <div className="muted pad"><T>Loading…</T></div>;
  const names = new Map(projects.filter((p) => p.runnerId === runnerId).map((p) => [p.id, p.title]));
  return <TasksPage token={token} runnerId={runnerId} live={live} names={names} threads={threads} saved={saved} finished={runner.agentFinished} open={open} librarian={librarian} />;
}

const NEW_VIEW = 'new-view';
let seeds = 0;
const makeSeed = () => Date.now() * 31 + (seeds += 1);

// The page itself, given the runner's tasks (web/tasks-fixture.html shows it
// on sample ones). With the synced saved views, the select offers them in
// place of No project and the tags, and a picked one gets the Mac's compact
// top (view-top.tsx) to change it from.
export function TasksPage({ token, runnerId, live, names, threads, saved: source, finished, open, librarian }: Runner & { live: ProjectTask[]; names: Projects; threads: ThreadRow[]; saved?: SavedViews; finished?: Finished; open?: string; librarian?: LibrarianAsker }) {
  const translate = useMessages();
  const [selected, select] = useState(open);
  // Back and Forward change the address under an open page.
  const [opened, setOpened] = useState(open);
  if (opened !== open) {
    setOpened(open);
    select(open);
  }
  const [filter, setFilter] = useState('');
  const [search, setSearch] = useState('');
  const [view, keepView] = useState(loadView);
  const [renaming, setRenaming] = useState<string>();
  const [dialog, setDialog] = useState<{ changing?: string }>();
  // A view a Tasks badge counts, waiting on Delete's question.
  const [deleting, setDeleting] = useState<{ id: string; name: string; color: BadgeColor }>();
  // The open view's ⋯ menu, which a right-click on its name opens too.
  const more = useOpen();
  const editing = useViewEditing(source);
  const now = useClock();
  const setView = (v: View) => {
    keepView(v);
    saveView(v);
  };
  const list = editing.edit.list;
  const views = source ? readTaskViews(list) : undefined;
  const tags = [...new Set(live.flatMap((t) => t.tags ?? []))].sort();
  const task = live.find((t) => t.id === selected);
  const query = search.trim().toLowerCase();
  const byId = new Map(threads.map((t) => [t.threadId, t]));
  const show = (t: ProjectTask) => shownOf(t, (id) => {
    const row = byId.get(id);
    return row ? threadLive(row) : undefined;
  });
  const choice = resolveFilter(filter, views);
  const saved = findSavedView(choice, views);
  const raw = saved ? (list.find((v) => isObject(v) && v.id === saved.id) as Record<string, unknown> | undefined) : undefined;
  const clock = getViewClock(now);
  const shown = live.filter((t) => {
    if (query && ![t.title, t.details, labels(t, names), '#' + t.number].join(' ').toLowerCase().includes(query)) return false;
    if (!choice) return true;
    if (saved) return matchesView(saved, t, show(t), clock);
    if (choice === 'unfiled') return !memberships(t).length;
    if (choice.startsWith('tag:')) return t.tags?.includes(choice.slice(4));
    return memberships(t).includes(choice);
  });
  const c = counts(shown.map((t) => [t, show(t)]), now);
  const full = list.length >= VIEWS_MAX;

  // A change from the page's top, picking `show` after it (the open view by default).
  const change = (next: unknown[], show = choice, note?: string) => {
    setRenaming(undefined);
    editing.change(next, choice, show, note);
    setFilter(show);
  };
  const changeOpen = (next: Record<string, unknown>) => saved && change(updateView(list, saved.id, () => next));
  const undo = () => {
    setRenaming(undefined);
    const back = editing.undo();
    if (back !== undefined) setFilter(back);
  };
  const undoHere = editing.edit.undo?.shownOn === choice ? undo : undefined;
  const note = editing.edit.note?.on === choice ? editing.edit.note.text : undefined;
  const pick = (value: string) => {
    editing.clearProblem();
    setRenaming(undefined);
    if (value !== NEW_VIEW) setFilter(value);
    else if (full) editing.setProblem(translate(msg('There’s room for {max} views. Delete one to make another.'), { max: VIEWS_MAX }));
    else setDialog({});
  };
  const closeDialog = useCallback(() => setDialog(undefined), []);
  const madeBy = (draft: ParsedDraft, said: string, note?: string) => {
    const changing = dialog?.changing;
    setDialog(undefined);
    if (changing) {
      setRenaming(undefined);
      editing.changeAll(updateView(list, changing, (v) => takeChange(v, draft)), choice, 'view:' + changing, note);
      setFilter('view:' + changing);
      return;
    }
    const made = makeViewFromDraft(draft, said, makeViewId(makeSeed(), list), list);
    change([...list, made], 'view:' + String(made.id), note);
  };
  const byHand = () => {
    setDialog(undefined);
    const made = makeEmptyView(makeViewId(makeSeed(), list), list);
    change([...list, made], 'view:' + String(made.id));
    setRenaming(String(made.id));
  };
  const changingView = dialog?.changing ? views?.find((v) => v.id === dialog.changing) : undefined;
  const changingRaw = changingView ? (list.find((v) => isObject(v) && v.id === changingView.id) as Record<string, unknown> | undefined) : undefined;

  const picker = (
    <select title={views ? translate(msg('Filter by view or project')) : translate(msg('Filter by project or tag'))} aria-label={translate(msg('Filter tasks'))} value={choice} onChange={(e) => pick(e.target.value)}>
      <option value="">{translate(msg('All tasks'))}</option>
      {views ? (
        views.map((v) => <option key={v.id} value={getViewChoice(v)}>{v.name}</option>)
      ) : <option value="unfiled">{translate(msg('No project'))}</option>}
      {views ? <option value={NEW_VIEW}>{translate(msg('＋ New view'))}</option> : null}
      <optgroup label={translate(msg('Projects'))}>{[...names].map(([id, name]) => <option key={id} value={id}>{name}</option>)}</optgroup>
      {views ? null : <optgroup label={translate(msg('Tags'))}>{tags.map((tag) => <option key={tag} value={'tag:' + tag}>{tag}</option>)}</optgroup>}
    </select>
  );
  const finder = <input type="search" title={translate(msg('Search by title, number, details, project or tag'))} aria-label={translate(msg('Search tasks'))} value={search} onChange={(e) => setSearch(e.target.value)} placeholder={translate(msg('Search tasks'))} />;
  const problem = editing.problem ? (
    <p className="tasks-problem" role="alert">
      {editing.problem}
      <button className="clear" title={translate(msg('Dismiss this note'))} aria-label={translate(msg('Dismiss this note'))} onClick={editing.clearProblem}><Icon.Close /></button>
    </p>
  ) : null;
  const applied = applySavedView(view, saved);
  // What the view asks for, which the Show switches can't turn off here.
  const forced = saved ? applySavedView({ ...view, show: { closed: false, subtaskRows: false, agentAdded: false } }, saved).show : VIEW_DEFAULT.show;
  const pressing = saved?.builtin === 'pressing';
  // The open view's Tasks badge: the colour it holds, and which other view
  // holds each of the rest, for the More menu's Tasks badge.
  const holds = raw ? getBadge(raw) : undefined;
  const badge: ViewBadge | undefined = saved
    ? {
        color: holds,
        holders: Object.fromEntries(BADGE_COLORS.flatMap((color) => {
          const holder = findBadgeHolder(list, color);
          return holder && holder.id !== saved.id ? [[color, holder.name]] : [];
        })),
        pick: (color) => change(setBadge(list, saved.id, color)),
      }
    : undefined;
  // A view a badge counts asks before it goes; any other goes at once, with Undo.
  const remove = () => {
    if (!saved) return;
    if (holds) setDeleting({ id: saved.id, name: saved.name, color: holds });
    else change(deleteView(list, saved.id), '');
  };
  return (
    <div className={'workspace-panes' + (task ? ' has-detail' : '')}>
      <section className="workspace-list">
        {saved && raw ? (
          <header className="view-top">
            <div className="view-top-line">
              <div
                className="view-top-name"
                onContextMenu={(e) => {
                  if (renaming === saved.id) return;
                  e.preventDefault();
                  if (!more.open) more.toggle();
                }}
              >
                <ViewTitle
                  name={saved.name}
                  renaming={renaming === saved.id}
                  canRename={!pressing}
                  start={() => setRenaming(saved.id)}
                  commit={(name) => {
                    setRenaming(undefined);
                    const next = renameView(list, saved.id, name);
                    if (next !== list) change(next);
                  }}
                  cancel={() => setRenaming(undefined)}
                />
                <ViewMore
                  name={saved.name}
                  full={full}
                  rename={() => setRenaming(saved.id)}
                  duplicate={() => {
                    const id = makeViewId(makeSeed(), list);
                    change(duplicateView(list, saved.id, id), 'view:' + id);
                  }}
                  remove={remove}
                  badge={badge!}
                  menu={more}
                />
                <span className="view-counts" title={translate(msg('Open tasks here, and those waiting on you'))}>{c.needsYou === 1 ? translate(msg('{open} open · {count} needs you'), { open: c.open, count: c.needsYou }) : translate(msg('{open} open · {count} need you'), { open: c.open, count: c.needsYou })}</span>
              </div>
              <OrderTools
                shown={applied}
                switches={view.show}
                forced={forced}
                setShow={(show) => setView({ ...view, show })}
                sort={(sort) => changeOpen(setOrder(raw, { sort }))}
                group={(group) => changeOpen(setOrder(raw, { group }))}
              />
              <div className="view-top-find">{picker}{finder}</div>
            </div>
            {pressing ? (
              <p className="view-pressing"><T>What the Tasks badge counts: overdue, due today or urgent.</T></p>
            ) : (
              <ConditionLine key={`${saved.id}:${editing.resets}`} view={raw} tasks={live} projects={names} today={getToday(now)} change={changeOpen} edit={() => { setRenaming(undefined); setDialog({ changing: saved.id }); }} undo={undoHere} />
            )}
            {note ? <p className="view-note">{note}</p> : null}
            {problem}
          </header>
        ) : (
          <>
            <header>
              <h1><T>Tasks</T></h1>
              <span className="muted task-counts">
                <span title={translate(msg('Tasks here that aren\'t done or dropped'))}>{translate(msg('{count} open'), { count: c.open })}</span>
                {c.needsYou ? <span title={translate(msg('Open tasks here waiting on you'))}>{c.needsYou === 1 ? translate(msg('{count} needs you'), { count: c.needsYou }) : translate(msg('{count} need you'), { count: c.needsYou })}</span> : null}
                {c.addedThisWeek ? <span title={translate(msg('Tasks here added in the last 7 days'))}>{translate(msg('{count} added this week'), { count: c.addedThisWeek })}</span> : null}
              </span>
              {picker}
              {finder}
            </header>
            {undoHere ? (
              <p className="view-gone muted">
                {describeUndone(editing.edit.undo, list)}
                <button type="button" className="view-undo" title={translate(msg('Put the views back as they were before that change'))} onClick={undoHere}>{translate(msg('Undo'))}</button>
              </p>
            ) : null}
            {problem}
          </>
        )}
        <div className="task-capture-row">
          <Capture token={token} runnerId={runnerId} projects={names} saved={(id) => { setFilter(''); setSearch(''); select(id); }} />
          {saved ? null : <ViewMenus view={view} setView={setView} />}
        </div>
        {shown.length ? (
          <WorkspaceList token={token} runnerId={runnerId} now={now} all={live} shown={shown} show={show} view={applied} showClosed={() => setView({ ...view, show: { ...view.show, closed: true } })} projects={names} selected={selected} select={select} finished={new Set(finished?.map((f) => f.taskId))} />
        ) : <p className="muted">{live.length ? translate(msg('No matching tasks.')) : translate(msg('Add a task to come back to later.'))}</p>}
      </section>
      {task ? <TaskHistory key={task.id} token={token} runnerId={runnerId} task={task} projects={names} librarian={librarian} tasks={{ list: live, show, open: select }} close={() => { select(undefined); if (open) go(viewPath('tasks')); }} /> : null}
      {deleting ? (
        <DeleteBadgeView
          name={deleting.name}
          color={deleting.color}
          cancel={() => setDeleting(undefined)}
          remove={() => {
            setDeleting(undefined);
            change(deleteView(list, deleting.id), '');
          }}
        />
      ) : null}
      {dialog && source && (!dialog.changing || changingView) ? (
        <ViewDialog
          key={dialog.changing ?? NEW_VIEW}
          changing={changingView && changingRaw ? { name: changingView.name, now: describeView(changingRaw, names) } : undefined}
          reading={source.parser.reading}
          parse={(text) => source.parser.parse(text, changingRaw ? getCurrent(changingRaw) : undefined)}
          take={madeBy}
          byHand={byHand}
          close={closeDialog}
        />
      ) : null}
    </div>
  );
}

// Deleting a view a Tasks badge counts asks first, in the Mac's words.
function DeleteBadgeView({ name, color, cancel, remove }: { name: string; color: BadgeColor; cancel: () => void; remove: () => void }) {
  const translate = useMessages();
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    keep.current?.focus();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && cancel();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [cancel]);
  return (
    <div className="confirm-back" onClick={cancel}>
      <div className="confirm" role="alertdialog" aria-modal="true" aria-labelledby="delete-view-title" onClick={(e) => e.stopPropagation()}>
        <h2 id="delete-view-title">{translate(msg('Delete “{name}”?'), { name })}</h2>
        <p className="muted">{translate(msg('The {color} Tasks badge counts this view. Delete it and that badge goes until you give another view its colour.'), { color: translate(color) })}</p>
        <div className="confirm-buttons">
          <button ref={keep} className="btn" title={translate(msg('Keep this view'))} onClick={cancel}>
            <T>Cancel</T>
          </button>
          <button className="btn primary" title={translate(msg('Delete this view and its Tasks badge'))} onClick={remove}>
            <T>Delete</T>
          </button>
        </div>
      </div>
    </div>
  );
}

// What the Undo on a page with no view open puts back: a view deleted.
function describeUndone(undo: ViewsEdit['undo'], list: unknown[]): string {
  const gone = undo?.list.find((v) => isObject(v) && typeof v.name === 'string' && !list.some((w) => isObject(w) && w.id === v.id));
  return isObject(gone) ? m(msg('Deleted “{name}”'), { name: String(gone.name) }) : m(msg('Changed.'));
}

const SWITCHES: { key: keyof Show; label: string }[] = [
  { key: 'closed', label: msg('Done and dropped') },
  { key: 'subtaskRows', label: msg('Subtasks as their own rows') },
  { key: 'agentAdded', label: msg('Tasks agents added') },
];

// The three small menus beside the add box: which tasks show, their order,
// and their headings. Each is blue while it's off its default. A saved view
// has the Mac's named ones in its top instead (view-top.tsx).
function ViewMenus({ view, setView }: { view: View; setView: (v: View) => void }) {
  const translate = useMessages();
  const showing = SWITCHES.some(({ key }) => view.show[key] !== VIEW_DEFAULT.show[key]);
  return (
    <div className="task-tools">
      <Pop title={translate(msg('Choose which tasks show'))} icon={<Icon.Filter />} lit={showing}>
        {() =>
          SWITCHES.map(({ key, label }) => (
            <MenuChoice key={key} toggle icon={<Icon.Check />} label={translate(label)} on={view.show[key]} pick={() => setView({ ...view, show: { ...view.show, [key]: !view.show[key] } })} />
          ))
        }
      </Pop>
      <Pop title={translate(msg('Sort tasks: {sort}'), { sort: translate(SORTS.find((s) => s.sort === view.sort)?.label ?? '') })} icon={<Icon.Sort />} lit={view.sort !== VIEW_DEFAULT.sort}>
        {(close) =>
          SORTS.map(({ sort, label }) => (
            <MenuChoice key={sort} icon={<Icon.Sort />} label={translate(label)} on={view.sort === sort} pick={() => { setView({ ...view, sort }); close(); }} />
          ))
        }
      </Pop>
      <Pop title={translate(msg('Group tasks: {group}'), { group: translate(GROUPS.find((g) => g.group === view.group)?.label ?? '') })} icon={<Icon.Stack />} lit={view.group !== VIEW_DEFAULT.group}>
        {(close) =>
          GROUPS.map(({ group, label }) => (
            <MenuChoice key={group} icon={<Icon.Stack />} label={translate(label)} on={view.group === group} pick={() => { setView({ ...view, group }); close(); }} />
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
  show: (t: ProjectTask) => Shown;
  view: View;
  showClosed: () => void;
  projects: Projects;
  selected?: string;
  select: (id: string) => void;
  finished: ReadonlySet<string>;
};

// The one list: newest added first with no headings, until the menus say
// otherwise. A row with subtasks folds them, with a count, and opens them in
// place; agent subtasks nobody has touched for two weeks sink into one dim line.
function WorkspaceList({ token, runnerId, now, all, shown, show, view, showClosed, projects, selected, select, finished }: ListProps) {
  const translate = useMessages();
  const { ticks, sending, problem, setProblem, tick } = useTicks(token, runnerId);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(new Set());
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const flip = (set: ReadonlySet<string>, key: string) => {
    const next = new Set(set);
    if (!next.delete(key)) next.add(key);
    return next;
  };
  const pair = (t: ProjectTask): [ProjectTask, Shown] => [t, show(t)];
  const allPairs = withTicks(all, ticks).map(pair);
  const shownIds = new Set(shown.map((t) => t.id));
  const matching = allPairs.filter(([t]) => shownIds.has(t.id));
  const list = lines(matching, allPairs, view.show, view.sort);
  const hidden = view.show.closed ? 0 : matching.filter(([, s]) => isClosed(s.status)).length;
  const byStatus = view.group === 'status';
  const parentOf = (t: ProjectTask) => (t.parentId ? all.find((p) => p.id === t.parentId && p.projectId === t.projectId) : undefined);

  const taskRow = (line: Line, depth: number, open: boolean | undefined, quiet: boolean, section: Section) => {
    const t = line.task;
    const busy = sending.has(t.id);
    const note = t.details?.trim().split('\n')[0];
    const secondary: string[] = [];
    if (depth > 0) {
      if (note) secondary.push(t.by && t.by !== 'you' ? translate(msg('Why: {note}'), { note: note.replace(/^Why:\s*/, '') }) : note);
    } else {
      secondary.push(labels(t, projects));
      const parent = parentOf(t);
      if (parent) secondary.push(translate(msg('Subtask of {title}'), { title: parent.title }));
      else if (note) secondary.push(note);
    }
    return (
      <li key={`${section.key}:${depth}:${t.id}`} className={`task-row ${selected === t.id ? 'chosen' : ''} ${quiet ? 'quiet' : ''}`} style={{ paddingLeft: 4 + 18 * depth }}>
        <span className="task-fold">
          {open === undefined ? null : (
            <button title={translate(open ? msg('Hide subtasks of {title}') : msg('Show subtasks of {title}'), { title: t.title })} aria-label={translate(open ? msg('Hide subtasks of {title}') : msg('Show subtasks of {title}'), { title: t.title })} aria-expanded={open} onClick={() => setUnfolded(flip(unfolded, t.id))}>
              <Icon.Chevron className={open ? 'open' : ''} />
            </button>
          )}
        </span>
        <button
          className="task-tick"
          disabled={busy}
          aria-label={isClosed(t.state) ? translate(msg('Open #{number} again'), { number: t.number }) : t.type === 'question' ? translate(msg('Mark #{number} settled'), { number: t.number }) : translate(msg('Mark #{number} done'), { number: t.number })}
          title={busy ? translate(msg('Saving it')) : isClosed(t.state) ? translate(msg('Open it again')) : t.type === 'question' ? translate(msg('Mark it settled')) : translate(msg('Mark it done'))}
          onClick={() => tick(t)}
        >
          {busy ? <span className="spinner" /> : <Mark status={line.status} question={t.type === 'question'} />}
        </button>
        <button className="task-body" onClick={() => select(t.id)} title={translate(msg('Open task {title}'), { title: t.title })}>
          <span className="task-text">
            <span className={`task-title ${isClosed(t.state) ? 'closed' : ''}`}>{t.title}</span>
            <span className="task-labels">{secondary.filter(Boolean).join(' · ')}</span>
          </span>
          {line.needsYou ? <NeedsYou /> : null}
          <StatusWord label={translate(STATUS_LABELS[line.status])} heading={byStatus ? translate(section.title) : undefined} />
          {line.subtasks ? <span className="task-chip" title={translate(msg('{done} of {total} subtasks done'), { done: line.subtasks[0], total: line.subtasks[1] })}><Icon.TurnDownRight />{translate(msg('{done} of {total}'), { done: line.subtasks[0], total: line.subtasks[1] })}</span> : null}
          {t.threadIds.length ? <span className="task-chip" title={t.threadIds.length === 1 ? translate(msg('1 linked thread')) : translate(msg('{count} linked threads'), { count: t.threadIds.length })}><Icon.Bubbles />{t.threadIds.length}</span> : null}
          {finished.has(t.id) && !isClosed(t.state) ? <span className="task-agent-finished" title={translate(msg('An agent says this is finished. Tick it to mark it done'))}>{translate(msg('Agent finished'))}</span> : null}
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
              <button className="task-group-head" aria-expanded={!folded} title={translate(folded ? msg('Show {title} tasks') : msg('Hide {title} tasks'), { title: translate(section.title) })} onClick={() => setCollapsed(flip(collapsed, section.key))}>
                <span className="tasks-heading">{translate(section.title)}</span>
                <span className="count">{section.lines.length}</span>
                <Icon.ChevronDown />
              </button>
            ) : null}
            {folded ? null : (
              <ul className="task-list">
                {rows(section.lines, allPairs, unfolded, view.show, now).map((row) =>
                  row.kind === 'task' ? (
                    taskRow(row.line, row.depth, row.open, row.quiet, section)
                  ) : (
                    <li key={`${section.key}:quiet:${row.parent.id}`} className="task-row quiet" style={{ paddingLeft: 4 + 18 * row.depth }}>
                      <button
                        className="task-quiet"
                        aria-expanded={row.open}
                        title={translate(row.open ? msg('Hide {count} quiet subtasks of {title}') : msg('Show {count} quiet subtasks of {title}'), { count: row.count, title: row.parent.title })}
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
        <button className="task-more" title={translate(msg('Show done and dropped tasks'))} onClick={showClosed}>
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

function TaskHistory({ token, runnerId, task, projects, librarian, tasks, close }: Runner & { task: ProjectTask; projects: Projects; librarian?: LibrarianAsker; tasks: AnswerTasks; close: () => void }) {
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
  const [asking, setAsking] = useState(false);
  const closeLibrarian = useCallback(() => setAsking(false), []);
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
        <span className="muted">#{task.number} · {labels(task, projects)}</span>
        {librarian ? <LibrarianButton open={asking} toggle={() => setAsking(!asking)} /> : null}
        <button title={translate(msg('Close task'))} aria-label={translate(msg('Close task'))} onClick={close}><Icon.Close /></button>
      </header>
      {librarian && asking ? <LibrarianBox taskId={task.id} asker={librarian} tasks={tasks} close={closeLibrarian} /> : null}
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
      <ActivityTimeline items={items.filter((item) => !comments || item.kind === 'comment')} />
      <form onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <textarea rows={3} maxLength={2000} disabled={busy === 'saving'} title={translate(msg('Leave a comment without starting a thread'))} aria-label={translate(msg('Comment'))} placeholder={translate(msg('Write a comment…'))} value={body} onChange={(e) => setBody(e.target.value)} />
        <button className="save-task" disabled={!body.trim() || !!busy} title={translate(msg('Add comment'))}>{busy === 'saving' ? <span className="spinner" /> : translate(msg('Comment'))}</button>
      </form>
      {problem ? <p role="alert" className="tasks-problem">{problem}</p> : null}
    </aside>
  );
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FakeClock } from '../../src/clock.ts';
import type { BodyDoc } from '../../src/full-sync.ts';
import { nullLogger } from '../../src/log.ts';
import type { PersistedEvent, ThreadSummary } from '../../src/protocol.ts';
import type { Notification } from '../../src/runner.ts';
import { GROUP_TASK_FOLDER_APPROVAL, GROUP_TASK_FOLDER_TITLE } from '../../src/runner/approvals.ts';
import { BACKEND_API_VERSION, ConvexSync, type MessageDoc, type SyncDeps, type ThreadDoc } from '../../src/sync.ts';
import { tick, tmpDir } from '../helpers/fakes.ts';

const ts = '2026-11-27T12:00:00.000Z';
const cwd = '/synthetic/private folder ';
const title = 'Private title, without any path';
const brief = 'Private brief, also without any path';
const result = `Agent result mentioning ${cwd}`;
const later = `Owner follow-up mentioning ${cwd}`;
const taskId = 'task-a';
const source = 'group-parent';
const firstId = `bot-task-input:${taskId}`;
type Summary = ThreadSummary & { localGroupTask?: true };
const summary = (id: string, extra: Partial<Summary> = {}): Summary => ({
  id, title, cwd, accountId: 'a', provider: 'claude', permissionMode: 'ask', status: 'idle', live: false, needsYou: false,
  preview: '', createdAt: ts, updatedAt: ts, lastActivityAt: ts, lastSeq: 0, lastSeenSeq: 0, ...extra,
});
const link = { botId: 'bot-a', conversationId: taskId, taskId };
const start = (threadId: string, seq: number, extra: Partial<Pick<Extract<PersistedEvent, { type: 'user.message' }>, 'origin' | 'botInput' | 'text'>> = {}): PersistedEvent => ({
  threadId, seq, ts, turnId: firstId, type: 'user.message', origin: 'runner', text: brief, images: [],
  botInput: { id: firstId, conversationId: taskId, task: { id: taskId, role: 'work' }, source: { kind: 'thread', threadId: source } }, ...extra,
});

function fixture() {
  const threads = new Map<string, Summary>();
  const logs = new Map<string, PersistedEvent[]>();
  const listeners = new Set<(n: Notification) => void>();
  const notify = (n: Notification) => { for (const fn of listeners) fn(n); };
  const put = (thread: Summary) => {
    threads.set(thread.id, thread);
    notify({ method: 'thread.updated', params: { thread } });
  };
  const save = (event: PersistedEvent) => {
    const events = logs.get(event.threadId) ?? [];
    events.push(event);
    logs.set(event.threadId, events);
    threads.get(event.threadId)!.lastSeq = event.seq;
    notify({ method: 'thread.event', params: { threadId: event.threadId, event } });
  };
  const host: SyncDeps['runner'] = {
    onNotification: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    list: () => [...threads.values()],
    get: id => threads.get(id)!,
    events: (id, { afterSeq, beforeSeq, limit }) => {
      const events = (logs.get(id) ?? []).filter(e => e.seq > (afterSeq ?? 0) && e.seq < (beforeSeq ?? Infinity));
      return { events: afterSeq !== undefined ? events.slice(0, limit) : events.slice(-(limit ?? Infinity)) };
    },
  };
  return { host, put, save };
}

function connect(runner: SyncDeps['runner'], full: boolean) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const clock = new FakeClock(Date.parse(ts));
  const sync = new ConvexSync({
    config: { enabled: true, url: 'https://fake.convex.cloud', runnerId: 'r1', full }, key: 'fixture-key',
    home: tmpDir('group-task-sync-'), runner, clock, log: nullLogger, version: 'test', startedAt: ts,
    subscriber: { subscribe: () => () => {}, close: () => {} },
    post: async (_kind, fn, args) => {
      calls.push({ fn, args });
      return fn === 'sync:heartbeat' ? { apiVersion: BACKEND_API_VERSION } : null;
    },
  });
  const rows = <T,>(fn: string, field: string) => calls.filter(c => c.fn === fn).flatMap(c => c.args[field] as T[]);
  return { sync, clock, calls,
    docs: () => rows<ThreadDoc>('sync:upsertThreads', 'threads'),
    index: () => rows<ThreadDoc>('sync:setThreadIndex', 'rows'),
    messages: () => rows<MessageDoc>('sync:appendMessages', 'messages'),
    bodies: () => rows<BodyDoc>('sync:appendBodies', 'bodies'),
  };
}

for (const tag of [{ localGroupFolder: true }, { localGroupTask: true }] as const) {
  const name = Object.keys(tag)[0];
  test(`${name} projects title and cwd before events, on activity, and in the remote index`, async t => {
    const f = fixture();
    const task = summary('task-thread', { botLink: link, keywords: 'words from the private brief', ...tag });
    const group = summary(source, { botLink: { botId: 'bot-a', conversationId: 'group-member', groupId: 'group-a' }, localGroupFolder: true });
    const ordinary = summary('ordinary', { botLink: link });
    f.put(task);
    f.put(group);
    f.put(ordinary);
    const c = connect(f.host, false);
    t.after(() => c.sync.stop());
    c.sync.start();
    await tick();
    await c.sync.flushNow();
    c.clock.advance(15_000);
    await tick();
    for (const rows of [c.docs(), c.index()]) {
      const row = rows.find(r => r.threadId === task.id)!;
      assert.ok(row, 'initial row exists');
      assert.equal(row.title, 'Group Task');
      assert.equal(row.cwd, '');
      assert.equal(row.keywords, undefined);
      assert.equal(rows.find(r => r.threadId === group.id)?.title, title, 'Group member is not a Task');
      assert.equal(rows.find(r => r.threadId === group.id)?.cwd, '');
      assert.equal(rows.find(r => r.threadId === ordinary.id)?.title, title);
      assert.equal(rows.find(r => r.threadId === ordinary.id)?.cwd, cwd);
      assert.ok(rows.every(r => !Object.hasOwn(r, name)), 'local marker does not go on the wire');
    }
    f.put({ ...task, status: 'waiting', needsYou: true, preview: result, asked: later, lastActivityAt: new Date(c.clock.now()).toISOString() });
    await c.sync.flushNow();
    c.clock.advance(15_000);
    await tick();
    for (const rows of [c.docs(), c.index()]) {
      const row = rows.findLast(r => r.threadId === task.id)!;
      assert.equal(row.needsYou, true);
      assert.equal(row.title, 'Group Task', 'thread row also supplies the push title');
      assert.equal(row.cwd, '');
      assert.equal(row.preview, result, 'the reply preview comes from the agent, not the task brief');
      assert.equal(row.asked, later, 'the owner snippet is not the runner brief');
    }
    assert.equal(task.title, title);
    assert.equal(task.cwd, cwd);
  });
}

for (const full of [false, true]) {
  test(`exact initial brief stays local in ${full ? 'Full Sync' : 'ordinary sync'} live delivery and restart replay`, async t => {
    const f = fixture();
    const task = summary('task-thread', { botLink: link, ...(full ? { localGroupTask: true } : { localGroupFolder: true }) });
    const group = summary(source, { botLink: { botId: 'bot-a', conversationId: 'group-member', groupId: 'group-a' }, localGroupFolder: true, status: 'waiting' });
    const ordinary = summary('ordinary', { botLink: link });
    f.put(task);
    f.put(group);
    f.put(ordinary);
    const c = connect(f.host, full);
    t.after(() => c.sync.stop());
    c.sync.start();
    await tick();
    await c.sync.flushNow();
    const initial = start(task.id, 2);
    f.save({ threadId: task.id, seq: 1, ts, type: 'system.note', text: 'A note before the brief' });
    f.save(initial);
    f.save(start(task.id, 3, { text: later, botInput: { id: 'bot-task-note:task-a:repeat', conversationId: taskId, task: { id: taskId, role: 'work' }, source: { kind: 'owner' } } }));
    f.save(start(task.id, 4, { text: brief, botInput: { id: firstId, conversationId: 'other', task: { id: taskId, role: 'work' }, source: { kind: 'thread', threadId: source } } }));
    f.save(start(task.id, 5, { text: brief, botInput: { id: firstId, conversationId: taskId, task: { id: taskId, role: 'result' }, source: { kind: 'thread', threadId: source } } }));
    f.save({ threadId: task.id, seq: 6, ts, type: 'assistant.text', text: result, itemId: 'reply' });
    f.save({ threadId: task.id, seq: 7, ts, type: 'tool.call', itemId: 'tool', name: 'ordinary', kind: 'mcp', title: 'ordinary tool', input: { note: brief } });
    f.save({ threadId: task.id, seq: 8, ts, type: 'tool.result', itemId: 'tool', ok: true, text: result, truncated: false, images: [] });
    f.save({ threadId: task.id, seq: 9, ts, type: 'user.message', text: brief, images: [] }); // Same words, user-authored.
    f.save(start(ordinary.id, 1));
    f.save(start(group.id, 1, { botInput: { id: 'ordinary-group-input', conversationId: group.botLink!.conversationId, source: { kind: 'runner' }, group: { groupId: 'group-a', roundId: 'round-a', callId: 'call-a' } } }));
    f.save({ threadId: group.id, seq: 2, ts, type: 'approval.requested', approvalId: 'approval-a', name: GROUP_TASK_FOLDER_APPROVAL, title: GROUP_TASK_FOLDER_TITLE, input: {}, options: ['deny'] });
    c.sync.reconnectNow('fixture reconnect');
    await c.sync.flushNow();
    const texts = (c: ReturnType<typeof connect>, threadId: string, seq: number) => c.messages().filter(m => m.threadId === threadId && m.seq === seq).map(m => m.text);
    const check = (c: ReturnType<typeof connect>) => {
      for (const [id, seq, expected] of [[task.id, 2, 'Group Task'], [task.id, 3, later], [task.id, 4, brief], [task.id, 5, brief], [task.id, 6, result], [task.id, 9, brief], [ordinary.id, 1, brief], [group.id, 1, brief]] as const) {
        const seen = texts(c, id, seq);
        assert.ok(seen.length, `message ${id}:${seq} was mirrored`);
        assert.deepEqual([...new Set(seen)], [expected]);
      }
    };
    check(c);
    assert.deepEqual(c.docs().findLast(r => r.threadId === group.id)?.pendingApproval, {
      approvalId: 'approval-a', kind: 'approval', seq: 2, name: GROUP_TASK_FOLDER_APPROVAL, title: GROUP_TASK_FOLDER_TITLE, options: ['deny'],
    });
    assert.deepEqual(c.bodies(), full ? [{ threadId: task.id, seq: 7, text: result, ok: true, input: JSON.stringify({ note: brief }) }] : []);
    assert.equal(f.host.events(task.id, { afterSeq: 1, limit: 1 }).events[0], initial);
    assert.partialDeepStrictEqual(initial, { text: brief });
    await c.sync.stop();
    const replay = connect(f.host, full);
    t.after(() => replay.sync.stop());
    replay.sync.start();
    await tick();
    await replay.sync.flushNow();
    check(replay);
  });
}

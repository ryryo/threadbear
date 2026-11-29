// Bounded discovery of dev servers the Runner already owns. No test starts a
// server, scans a port or reaches the network: every observation and every
// process start is a fixture, and the Browser route is a function.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { browserAct } from '../../src/browser-direct.ts';
import {
  buildListenerProbeCommand,
  collectOwnedListeners,
  DiscoveredDevServers,
  listenerProbeAbility,
  parseLsofListenerRows,
  sameProcessStart,
  type DevServerBrowser,
  type DevServerOwnerKind,
  type DevServerScope,
  type ExecutionHostKind,
  type ListenerProbe,
  type ListenerProbeCommand,
  type ListenerRowsRequest,
  type LsofListenerRow,
  type OwnedDevServerObservation,
  type OwnedListenerProcess,
  type OwnedStopTarget,
  type ProcessStart,
  type StopLauncherResult,
} from '../../src/browser_devservers/index.ts';

type BrowserCommand = Parameters<DevServerBrowser>[0];

const RUNNER_START: ProcessStart = { lstart: 'Mon Nov 29 17:00:00 2026', started: 'boot-a:100' };
const SERVER_START: ProcessStart = { lstart: 'Mon Nov 29 17:01:00 2026', started: 'boot-a:200' };
const SERVER_PID = 4242;
const SCOPE: DevServerScope = {
  runner: { id: 'runner-main', pid: 90, process: RUNNER_START },
  executionHost: { id: 'local', kind: 'local' },
  worktree: { key: '/Users/mike/private/repo-threads/7' },
  threadId: 'thread-7',
};

type ObservationOverrides = {
  runnerId?: string;
  runnerPid?: number;
  runnerStart?: ProcessStart;
  hostId?: string;
  hostKind?: ExecutionHostKind;
  worktreeKey?: string;
  ownerKind?: DevServerOwnerKind;
  threadId?: string;
  terminalId?: string | null;
  pid?: number;
  processStart?: ProcessStart;
  processName?: string;
  listenerHost?: string;
  port?: number;
  protocol?: 'http' | 'https';
  observedAt?: number;
};

function observation(overrides: ObservationOverrides = {}): OwnedDevServerObservation {
  return {
    runner: {
      id: overrides.runnerId ?? SCOPE.runner.id,
      pid: overrides.runnerPid ?? SCOPE.runner.pid,
      process: overrides.runnerStart ?? SCOPE.runner.process,
    },
    executionHost: {
      id: overrides.hostId ?? SCOPE.executionHost.id,
      kind: overrides.hostKind ?? SCOPE.executionHost.kind,
    },
    worktree: { key: overrides.worktreeKey ?? SCOPE.worktree.key },
    owner: {
      kind: overrides.ownerKind ?? 'agent',
      threadId: overrides.threadId ?? 'thread-7',
      terminalId: overrides.terminalId === undefined ? null : overrides.terminalId,
    },
    process: {
      pid: overrides.pid ?? SERVER_PID,
      start: overrides.processStart ?? SERVER_START,
      ...(overrides.processName === undefined ? {} : { name: overrides.processName }),
    },
    listener: {
      host: overrides.listenerHost ?? '127.0.0.1',
      port: overrides.port ?? 5173,
      ...(overrides.protocol === undefined ? {} : { protocol: overrides.protocol }),
    },
    observedAt: overrides.observedAt ?? 1_000,
  };
}

function listenerOwner(overrides: ObservationOverrides = {}): OwnedListenerProcess {
  const owner = observation(overrides);
  return {
    runner: owner.runner,
    executionHost: owner.executionHost,
    worktree: owner.worktree,
    owner: owner.owner,
    process: owner.process,
  };
}

function recordingBrowser(): { browser: DevServerBrowser; commands: BrowserCommand[] } {
  const commands: BrowserCommand[] = [];
  return {
    commands,
    browser: async (command) => {
      commands.push(command);
      return { status: 'done' };
    },
  };
}

test('shows only this Runner and worktree, with an opaque row and a loopback URL', () => {
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => SERVER_START,
  });

  const result = catalog.observe([
    observation({
      listenerHost: '0.0.0.0',
      protocol: 'https',
      processName: '/Users/mike/private/node',
    }),
  ]);

  assert.equal(result.state, 'ready');
  assert.equal(result.servers.length, 1);
  const server = result.servers[0]!;
  assert.equal(server.url, 'https://localhost:5173');
  assert.equal(server.port, 5173);
  assert.equal(server.protocol, 'https');
  assert.equal(server.owner, 'agent');
  assert.equal(server.threadId, 'thread-7');
  assert.equal(server.terminalId, null);
  assert.equal(server.processName, 'node');
  assert.equal('pid' in server, false);
  assert.equal('worktreeKey' in server, false);
  assert.equal('start' in server, false);
  assert.doesNotMatch(JSON.stringify(server), /Users\/mike|private/);
});

test('maps loopback aliases and keeps port order, while refusing every other host', () => {
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => SERVER_START,
  });

  const result = catalog.observe([
    observation({ listenerHost: '0.0.0.0', port: 3000 }),
    observation({ listenerHost: '[::1]', port: 3001 }),
    observation({ listenerHost: '::1', port: 3002 }),
    observation({ listenerHost: 'localhost', port: 3003 }),
    observation({ listenerHost: '127.0.0.1', port: 8443 }),
    observation({ listenerHost: '192.168.1.10', port: 3004 }),
    observation({ listenerHost: 'localhost.evil.example', port: 3005 }),
    observation({ listenerHost: '127.0.0.1', port: 0 }),
  ]);

  assert.deepEqual(
    result.servers.map((server) => server.url),
    [
      'http://localhost:3000',
      'http://[::1]:3001',
      'http://[::1]:3002',
      'http://localhost:3003',
      'https://127.0.0.1:8443',
    ],
  );
  assert.equal(result.refusals.filter((refusal) => refusal.code === 'invalid-listener').length, 3);
});

test('refuses another Runner, host, worktree or thread without echoing their names', () => {
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => SERVER_START,
  });

  const result = catalog.observe([
    observation({ runnerId: 'runner-other-SENTINEL' }),
    observation({ runnerPid: 91 }),
    observation({ runnerStart: { lstart: 'Mon Nov 29 16:00:00 2026', started: 'boot-b:9' } }),
    observation({ hostId: 'ssh-SENTINEL-box', hostKind: 'remote' }),
    observation({ hostId: 'host-SENTINEL' }),
    observation({ worktreeKey: '/Users/mike/private/SENTINEL-worktree' }),
    observation({ threadId: 'thread-SENTINEL' }),
    observation({ pid: SCOPE.runner.pid }),
  ]);

  assert.equal(result.servers.length, 0);
  const codes = new Set(result.refusals.map((refusal) => refusal.code));
  for (const code of [
    'other-runner',
    'stale-runner',
    'remote-unsupported',
    'other-host',
    'other-worktree',
    'other-thread',
    'invalid-process',
  ] as const) {
    assert.ok(codes.has(code), code);
  }
  const text = JSON.stringify(result);
  assert.doesNotMatch(text, /SENTINEL/);
});

test('a remote execution host is explicitly unsupported, not presented as local', async () => {
  const remoteScope: DevServerScope = {
    ...SCOPE,
    executionHost: { id: 'ssh-tailnet-box', kind: 'remote' },
  };
  const catalog = new DiscoveredDevServers(remoteScope, {
    now: () => 1_000,
    inspectProcess: () => SERVER_START,
  });
  const result = catalog.observe([observation()]);
  assert.equal(result.state, 'remote-unsupported');
  assert.equal(result.servers.length, 0);
  assert.deepEqual(result.refusals.map((refusal) => refusal.code), ['remote-unsupported']);

  const { browser, commands } = recordingBrowser();
  const opened = await catalog.open('srv_missing', browser);
  assert.equal(opened.status, 'refused');
  assert.equal(opened.status === 'refused' ? opened.code : undefined, 'remote-unsupported');
  assert.equal(commands.length, 0);

  let stopped = 0;
  const stopResult = await catalog.stop('srv_missing', {
    stop: async () => {
      stopped += 1;
      return { status: 'stopped' };
    },
  });
  assert.equal(stopResult.status, 'refused');
  assert.equal(stopResult.status === 'refused' ? stopResult.code : undefined, 'remote-unsupported');
  assert.equal(stopped, 0);
  assert.doesNotMatch(JSON.stringify(result) + JSON.stringify(opened), /ssh-tailnet-box|Users\/mike/);
});

test('expired observations disappear and cannot be opened', async () => {
  let now = 1_000;
  const catalog = new DiscoveredDevServers(SCOPE, {
    ttlMs: 100,
    now: () => now,
    inspectProcess: () => SERVER_START,
  });
  const observed = catalog.observe([observation({ observedAt: 1_000 })]);
  const id = observed.servers[0]!.id;

  now = 1_101;
  const { browser, commands } = recordingBrowser();
  const opened = await catalog.open(id, browser);
  assert.equal(opened.status, 'refused');
  assert.equal(opened.status === 'refused' ? opened.code : undefined, 'expired');
  assert.equal(commands.length, 0);

  const listed = catalog.list();
  assert.equal(listed.servers.length, 0);
  assert.deepEqual(listed.refusals.map((refusal) => refusal.code), ['expired']);
});

test('a future observation and a missing scope are refused without dispatch', async () => {
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => SERVER_START,
  });
  const future = catalog.observe([observation({ observedAt: 7_000 })]);
  assert.deepEqual(future.refusals.map((refusal) => refusal.code), ['future-observation']);
  assert.equal(future.servers.length, 0);

  const invalid = new DiscoveredDevServers(
    { ...SCOPE, worktree: { key: '' } },
    { now: () => 1_000, inspectProcess: () => SERVER_START },
  );
  const result = invalid.observe([observation()]);
  assert.equal(result.state, 'invalid-scope');
  assert.equal(result.servers.length, 0);

  const malformed = catalog.observe([
    null as unknown as OwnedDevServerObservation,
  ]);
  assert.deepEqual(malformed.refusals.map((refusal) => refusal.code), ['invalid-observation']);

  const { browser, commands } = recordingBrowser();
  const opened = await invalid.open('srv_missing', browser);
  assert.equal(opened.status, 'refused');
  assert.equal(opened.status === 'refused' ? opened.code : undefined, 'invalid-scope');
  assert.equal(commands.length, 0);
});

test('a reused PID is detected by start identity, not by the number alone', async () => {
  let inspected: ProcessStart | null = SERVER_START;
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => inspected,
  });
  const observed = catalog.observe([observation()]);
  const id = observed.servers[0]!.id;

  assert.ok(
    sameProcessStart(
      { lstart: 'Mon Nov 29 17:01:00 2026', started: 'boot-a:200' },
      { lstart: 'Tue Nov 30 09:00:00 2026', started: 'boot-a:200' },
    ),
  );
  assert.ok(
    !sameProcessStart(
      { lstart: 'Mon Nov 29 17:01:00 2026', started: 'boot-a:200' },
      { lstart: 'Mon Nov 29 17:01:00 2026', started: 'boot-a:999' },
    ),
  );

  inspected = { lstart: 'Tue Nov 30 09:00:00 2026', started: 'boot-a:999' };
  const checked = await catalog.check(id);
  assert.equal(checked.status, 'reused');

  const { browser, commands } = recordingBrowser();
  const opened = await catalog.open(id, browser);
  assert.equal(opened.status, 'refused');
  assert.equal(opened.status === 'refused' ? opened.code : undefined, 'reused');
  assert.equal(commands.length, 0);

  inspected = null;
  const gone = await catalog.check(id);
  assert.equal(gone.status, 'gone');
});

test('open rechecks and uses the existing Browser open route exactly once', async () => {
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => SERVER_START,
  });
  const observed = catalog.observe([observation()]);
  const id = observed.servers[0]!.id;
  const { browser, commands } = recordingBrowser();

  const opened = await catalog.open(id, browser);
  assert.equal(opened.status, 'opened');
  assert.equal(commands.length, 1);
  const command = commands[0]!;
  if (command.action !== 'open') assert.fail(`expected open, got ${command.action}`);
  assert.equal(command.url, 'http://127.0.0.1:5173');
  assert.equal(browserAct.safeParse(command).success, true);

  const refusedBrowser: DevServerBrowser = async () => ({
    status: 'not_executed',
    reason: 'The app refused.',
  });
  const browserRefused = await catalog.open(id, refusedBrowser);
  assert.equal(browserRefused.status, 'browser-refused');
  assert.equal(
    browserRefused.status === 'browser-refused' ? browserRefused.result.status : undefined,
    'not_executed',
  );

  const controller = new AbortController();
  controller.abort();
  const cancelled = await catalog.open(id, browser, controller.signal);
  assert.equal(cancelled.status, 'refused');
  assert.equal(cancelled.status === 'refused' ? cancelled.code : undefined, 'cancelled');
  assert.equal(commands.length, 1);

  const unknown = await catalog.open('srv_unknown', browser);
  assert.equal(unknown.status, 'refused');
  assert.equal(unknown.status === 'refused' ? unknown.code : undefined, 'unknown');
  assert.equal(commands.length, 1);

  const throwing: DevServerBrowser = async () => {
    throw new Error('/Users/mike/private/Browser');
  };
  const failed = await catalog.open(id, throwing);
  assert.equal(failed.status, 'refused');
  assert.equal(failed.status === 'refused' ? failed.code : undefined, 'browser-failed');
  assert.doesNotMatch(JSON.stringify(failed), /Users\/mike/);
});

test('stop hands one rechecked process to the launcher, with no group or arbitrary PID', async () => {
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => SERVER_START,
  });
  const observed = catalog.observe([observation()]);
  const id = observed.servers[0]!.id;
  const targets: OwnedStopTarget[] = [];
  let signaled: number | null = null;

  const stopped = await catalog.stop(id, {
    stop: async (target) => {
      targets.push(target);
      if (!(await target.verify())) return { status: 'refused' };
      signaled = target.pid;
      return { status: 'stopped' };
    },
  });

  assert.equal(stopped.status, 'stopped');
  assert.equal(targets.length, 1);
  const target = targets[0]!;
  assert.equal(target.pid, SERVER_PID);
  assert.equal(target.port, 5173);
  assert.equal(target.protocol, 'http');
  assert.equal(target.worktreeKey, SCOPE.worktree.key);
  assert.equal('pgid' in target, false);
  assert.equal('group' in target, false);
  assert.equal(signaled, SERVER_PID);
  assert.equal(catalog.list().servers.length, 0);
  assert.doesNotMatch(JSON.stringify(stopped), /Users\/mike|repo-threads/);
});

test('stop never reaches the launcher after a reused PID, and its verify sees a late reuse', async () => {
  let inspected: ProcessStart = SERVER_START;
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => inspected,
  });
  const observed = catalog.observe([observation()]);
  const id = observed.servers[0]!.id;
  let calls = 0;
  const launcher = {
    stop: async (target: OwnedStopTarget): Promise<StopLauncherResult> => {
      calls += 1;
      return (await target.verify()) ? { status: 'stopped' } : { status: 'refused' };
    },
  };

  inspected = { lstart: 'Tue Nov 30 09:00:00 2026', started: 'boot-a:999' };
  const reusedBefore = await catalog.stop(id, launcher);
  assert.equal(reusedBefore.status, 'refused');
  assert.equal(reusedBefore.status === 'refused' ? reusedBefore.code : undefined, 'reused');
  assert.equal(calls, 0);

  let reads = 0;
  const lateCatalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => {
      reads += 1;
      return reads === 1 ? SERVER_START : { lstart: 'Tue Nov 30 09:00:00 2026', started: 'boot-a:999' };
    },
  });
  const lateObserved = lateCatalog.observe([observation()]);
  const lateId = lateObserved.servers[0]!.id;
  let lateCalls = 0;
  const lateStopped = await lateCatalog.stop(lateId, {
    stop: async (target) => {
      lateCalls += 1;
      return (await target.verify()) ? { status: 'stopped' } : { status: 'refused' };
    },
  });
  assert.equal(lateStopped.status, 'launcher-refused');
  assert.equal(lateCalls, 1);
});

test('stop rejects a numeric PID in place of a candidate id, and launcher failures stay value-free', async () => {
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => SERVER_START,
  });
  const observed = catalog.observe([observation()]);
  const id = observed.servers[0]!.id;
  let calls = 0;
  const launcher = {
    stop: async (): Promise<StopLauncherResult> => {
      calls += 1;
      return { status: 'stopped' };
    },
  };

  const numeric = await catalog.stop(String(SERVER_PID) as unknown as string, launcher);
  assert.equal(numeric.status, 'refused');
  assert.equal(numeric.status === 'refused' ? numeric.code : undefined, 'unknown');
  assert.equal(calls, 0);

  const thrown = await catalog.stop(id, {
    stop: async () => {
      throw new Error('/Users/mike/private/launcher');
    },
  });
  assert.equal(thrown.status, 'failed');
  assert.doesNotMatch(JSON.stringify(thrown), /Users\/mike|4242/);

  const refused = await catalog.stop(id, {
    stop: async () => ({ status: 'refused' }),
  });
  assert.equal(refused.status, 'launcher-refused');
  assert.doesNotMatch(JSON.stringify(refused), /Users\/mike|repo-threads/);

  const notFound = await catalog.stop(id, {
    stop: async () => ({ status: 'not-found' }),
  });
  assert.equal(notFound.status, 'refused');
  assert.equal(notFound.status === 'refused' ? notFound.code : undefined, 'gone');
  assert.equal(catalog.list().servers.length, 0);
});

test('one process claiming one port collapses, but different owners on a port are refused', () => {
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => SERVER_START,
  });
  const same = catalog.observe([observation(), observation()]);
  assert.equal(same.servers.length, 1);

  const conflict = catalog.observe([
    observation({ pid: 4242 }),
    observation({ pid: 4343 }),
    observation({ pid: 4444, ownerKind: 'terminal', terminalId: 'term-1' }),
  ]);
  assert.equal(conflict.servers.length, 0);
  assert.deepEqual(conflict.refusals.map((refusal) => refusal.code), ['ambiguous']);
});

test('a terminal owner keeps its terminal id, and process labels cannot carry a secret', () => {
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 1_000,
    inspectProcess: () => SERVER_START,
  });
  const result = catalog.observe([
    observation({
      ownerKind: 'terminal',
      terminalId: 'term-1',
      processName: '/Users/mike/private/sk-live-abcdefghijklmnop',
    }),
  ]);
  assert.equal(result.servers.length, 1);
  assert.equal(result.servers[0]!.terminalId, 'term-1');
  assert.equal(result.servers[0]!.processName, '[REDACTED]');
  assert.doesNotMatch(JSON.stringify(result), /Users\/mike|sk-live/);
});

test('collector asks lsof for exactly the proven PIDs with listener-only selectors', async () => {
  const commands: ListenerProbeCommand[] = [];
  const reads: number[] = [];
  const probe: ListenerProbe = async (command) => {
    commands.push(command);
    return { code: 0, stdout: 'p4242\ncnode\nn127.0.0.1:5173\n' };
  };
  const result = await collectOwnedListeners(
    {
      scope: SCOPE,
      owners: [listenerOwner({ pid: 4343 }), listenerOwner({ pid: 4242 })],
    },
    {
      platform: 'darwin',
      lsof: '/usr/sbin/lsof',
      probe,
      now: () => 1_000,
      inspectProcess: (pid) => {
        reads.push(pid);
        return SERVER_START;
      },
    },
  );

  assert.equal(result.state, 'ready');
  assert.equal(result.ability.supported, true);
  assert.equal(commands.length, 1);
  const command = commands[0]!;
  assert.equal(command.command, '/usr/sbin/lsof');
  assert.deepEqual(command.args, [
    '-nP',
    '-a',
    '-p',
    '4242,4343',
    '-iTCP',
    '-sTCP:LISTEN',
    '-F',
    'pcn',
  ]);
  assert.equal(command.timeoutMs, 5_000);
  assert.equal(command.maxOutputBytes, 1024 * 1024);
  assert.ok(command.args.includes('-a'), '-a keeps -p and -iTCP an AND');
  assert.ok(!command.args.some((arg) => arg.startsWith('-iTCP:')), 'no port selector');
  assert.deepEqual([...reads].sort((left, right) => left - right), [4242, 4242, 4343, 4343]);

  assert.equal(result.observations.length, 1);
  const collected = result.observations[0]!;
  assert.equal(collected.process.pid, 4242);
  assert.equal(collected.process.start.started, SERVER_START.started);
  assert.equal(collected.listener.host, '127.0.0.1');
  assert.equal(collected.listener.port, 5173);
  assert.equal(collected.observedAt, 1_000);
});

test('listener parser reads exact lsof rows and fails an unreadable selected field', () => {
  const rows = parseLsofListenerRows(
    'p4242\ncnode\nn*:5173\nn[::1]:5174\nn127.0.0.1:5173\nn[::1]:5174\n',
  );
  assert.deepEqual(rows, [
    { pid: 4242, processName: 'node', host: '*', port: 5173 },
    { pid: 4242, processName: 'node', host: '[::1]', port: 5174 },
    { pid: 4242, processName: 'node', host: '127.0.0.1', port: 5173 },
  ]);
  assert.throws(() => parseLsofListenerRows('p4242\nnnot-an-address\n'), /invalid address/);
  assert.throws(() => parseLsofListenerRows('n127.0.0.1:1\np4242\n'), /before its process/);
  const built = buildListenerProbeCommand([4343, 4242], { lsof: '/usr/sbin/lsof' });
  assert.deepEqual(built?.args, [
    '-nP',
    '-a',
    '-p',
    '4242,4343',
    '-iTCP',
    '-sTCP:LISTEN',
    '-F',
    'pcn',
  ]);
  assert.equal(buildListenerProbeCommand([]), null);
  assert.equal(listenerProbeAbility('darwin').supported, true);
  assert.equal(listenerProbeAbility('linux').supported, false);
});

test('collector refuses absent, stale and foreign owners before asking for listeners', async () => {
  let probes = 0;
  const absent = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      probe: async () => {
        probes += 1;
        return { code: 0, stdout: '' };
      },
      inspectProcess: () => null,
    },
  );
  assert.equal(absent.state, 'ready');
  assert.equal(absent.observations.length, 0);
  assert.deepEqual(absent.refusals.map((refusal) => refusal.code), ['absent-owner']);
  assert.equal(probes, 0);

  const stale = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      probe: async () => {
        probes += 1;
        return { code: 0, stdout: '' };
      },
      inspectProcess: () => ({ lstart: 'Tue Nov 30 09:00:00 2026', started: 'boot-a:999' }),
    },
  );
  assert.equal(stale.observations.length, 0);
  assert.deepEqual(stale.refusals.map((refusal) => refusal.code), ['stale-owner']);
  assert.equal(probes, 0);

  const commands: ListenerProbeCommand[] = [];
  const foreign = await collectOwnedListeners(
    {
      scope: SCOPE,
      owners: [
        listenerOwner({ pid: 4242 }),
        listenerOwner({ pid: 4343, worktreeKey: '/Users/mike/private/SENTINEL-worktree' }),
      ],
    },
    {
      platform: 'darwin',
      lsof: '/usr/sbin/lsof',
      probe: async (command) => {
        commands.push(command);
        return { code: 0, stdout: 'p4242\ncnode\nn127.0.0.1:5173\n' };
      },
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(foreign.observations.length, 1);
  assert.deepEqual(foreign.refusals.map((refusal) => refusal.code), ['other-worktree']);
  assert.deepEqual(commands[0]?.args, [
    '-nP',
    '-a',
    '-p',
    '4242',
    '-iTCP',
    '-sTCP:LISTEN',
    '-F',
    'pcn',
  ]);
  assert.doesNotMatch(JSON.stringify(foreign), /SENTINEL/);

  const ambiguous = await collectOwnedListeners(
    {
      scope: SCOPE,
      owners: [
        listenerOwner({ pid: 4242 }),
        listenerOwner({ pid: 4242, processStart: { lstart: 'other', started: 'boot-a:999' } }),
      ],
    },
    {
      platform: 'darwin',
      probe: async () => {
        probes += 1;
        return { code: 0, stdout: '' };
      },
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(ambiguous.observations.length, 0);
  assert.deepEqual(ambiguous.refusals.map((refusal) => refusal.code), ['ambiguous-owner']);
  assert.equal(probes, 0);
});

test('collector does not run a command when there are no owners', async () => {
  let probes = 0;
  const result = await collectOwnedListeners(
    { scope: SCOPE, owners: [] },
    {
      platform: 'darwin',
      probe: async () => {
        probes += 1;
        return { code: 0, stdout: '' };
      },
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(result.state, 'ready');
  assert.equal(result.observations.length, 0);
  assert.equal(result.refusals.length, 0);
  assert.equal(probes, 0);
});

test('collector drops a generation that changes during its probe', async () => {
  let reads = 0;
  const result = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      probe: async () => ({ code: 0, stdout: 'p4242\ncnode\nn127.0.0.1:5173\n' }),
      inspectProcess: () => {
        reads += 1;
        return reads === 1
          ? SERVER_START
          : { lstart: 'Tue Nov 30 09:00:00 2026', started: 'boot-a:999' };
      },
    },
  );
  assert.equal(reads, 2, 'one generation before and one after');
  assert.equal(result.observations.length, 0);
  assert.deepEqual(result.refusals.map((refusal) => refusal.code), ['stale-owner']);
});

test('collector refuses non-loopback, unexpected and conflicting-port rows', async () => {
  const nonLoopback = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      probe: async () => ({
        code: 0,
        stdout: 'p4242\ncnode\nn192.168.1.10:5173\np9999\ncevil\nn127.0.0.1:5174\n',
      }),
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(nonLoopback.observations.length, 0);
  assert.deepEqual(nonLoopback.refusals.map((refusal) => refusal.code).sort(), [
    'invalid-listener',
    'unexpected-owner',
  ]);

  const conflictingPorts = await collectOwnedListeners(
    {
      scope: SCOPE,
      owners: [listenerOwner({ pid: 4242 }), listenerOwner({ pid: 4343 })],
    },
    {
      platform: 'darwin',
      probe: async () => ({
        code: 0,
        stdout: 'p4242\ncnode\nn127.0.0.1:5173\np4343\ncpython3\nn[::1]:5173\n',
      }),
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(conflictingPorts.observations.length, 0);
  assert.deepEqual(conflictingPorts.refusals.map((refusal) => refusal.code), ['ambiguous']);
});

test('collector bounds owners, output, time and listener rows', async () => {
  const twoOwners = [listenerOwner({ pid: 4242 }), listenerOwner({ pid: 4343 })];
  const tooManyOwners = await collectOwnedListeners(
    { scope: SCOPE, owners: twoOwners },
    {
      platform: 'darwin',
      maxOwners: 1,
      probe: async () => ({ code: 0, stdout: '' }),
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(tooManyOwners.state, 'unavailable');
  assert.deepEqual(tooManyOwners.refusals.map((refusal) => refusal.code), ['too-many-owners']);

  const timedOut = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      probe: async () => ({ code: 0, stdout: '', timedOut: true }),
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(timedOut.state, 'unavailable');
  assert.deepEqual(timedOut.refusals.map((refusal) => refusal.code), ['probe-timeout']);

  const oversized = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      maxOutputBytes: 10,
      probe: async () => ({ code: 0, stdout: 'p4242\ncnode\nn127.0.0.1:5173\n' }),
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(oversized.state, 'unavailable');
  assert.deepEqual(oversized.refusals.map((refusal) => refusal.code), ['probe-output-limit']);

  const malformed = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      probe: async () => ({ code: 0, stdout: 'p4242\nnnot-an-address\n' }),
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(malformed.state, 'unavailable');
  assert.deepEqual(malformed.refusals.map((refusal) => refusal.code), ['probe-malformed']);

  const failed = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      probe: async () => ({ code: 2, stdout: '' }),
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(failed.state, 'unavailable');
  assert.deepEqual(failed.refusals.map((refusal) => refusal.code), ['probe-failed']);

  const failedWithNote = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      probe: async () => ({ code: 1, stdout: '', stderr: 'lsof: cannot read' }),
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(failedWithNote.state, 'unavailable');
  assert.deepEqual(failedWithNote.refusals.map((refusal) => refusal.code), ['probe-failed']);

  let emptyReads = 0;
  const empty = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      probe: async () => ({ code: 1, stdout: '' }),
      inspectProcess: () => {
        emptyReads += 1;
        return SERVER_START;
      },
    },
  );
  assert.equal(empty.state, 'ready');
  assert.equal(empty.observations.length, 0);
  assert.equal(emptyReads, 2, 'generation is still checked after an empty answer');

  const tooManyRows = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      maxListeners: 1,
      probe: async () => ({
        code: 0,
        stdout: 'p4242\ncnode\nn127.0.0.1:5173\nn127.0.0.1:5174\n',
      }),
      inspectProcess: () => SERVER_START,
    },
  );
  assert.equal(tooManyRows.state, 'unavailable');
  assert.deepEqual(tooManyRows.refusals.map((refusal) => refusal.code), ['too-many-listeners']);
});

test('collector reports precise platform, remote and cancellation ability without a probe', async () => {
  let probes = 0;
  const probe: ListenerProbe = async () => {
    probes += 1;
    return { code: 0, stdout: '' };
  };

  const linux = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner()] },
    { platform: 'linux', probe, inspectProcess: () => SERVER_START },
  );
  assert.equal(linux.state, 'unavailable');
  assert.equal(linux.ability.supported, false);
  assert.deepEqual(linux.refusals.map((refusal) => refusal.code), ['platform-unsupported']);

  const remote = await collectOwnedListeners(
    {
      scope: { ...SCOPE, executionHost: { id: 'ssh-box', kind: 'remote' } },
      owners: [listenerOwner()],
    },
    { platform: 'darwin', probe, inspectProcess: () => SERVER_START },
  );
  assert.equal(remote.state, 'unavailable');
  assert.deepEqual(remote.refusals.map((refusal) => refusal.code), ['remote-unsupported']);

  const controller = new AbortController();
  controller.abort();
  const remoteOwner = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ hostId: 'ssh-owner', hostKind: 'remote' })] },
    { platform: 'darwin', probe, inspectProcess: () => SERVER_START },
  );
  assert.equal(remoteOwner.observations.length, 0);
  assert.deepEqual(remoteOwner.refusals.map((refusal) => refusal.code), ['remote-unsupported']);

  const cancelled = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner()] },
    { platform: 'darwin', probe, inspectProcess: () => SERVER_START, signal: controller.signal },
  );
  assert.equal(cancelled.state, 'unavailable');
  assert.deepEqual(cancelled.refusals.map((refusal) => refusal.code), ['cancelled']);
  assert.equal(probes, 0);
});

test('collector accepts a structured CEF host-probe result without running lsof', async () => {
  const requests: ListenerRowsRequest[] = [];
  const rows: LsofListenerRow[] = [
    { pid: 4242, processName: 'node', host: '0.0.0.0', port: 5173 },
  ];
  const result = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      lsof: '/should/not/run',
      listenerRows: async (next) => {
        requests.push(next);
        return rows;
      },
      probe: async () => {
        throw new Error('/should/not/run');
      },
      inspectProcess: () => SERVER_START,
      now: () => 2_000,
    },
  );
  assert.equal(result.state, 'ready');
  assert.equal(result.observations.length, 1);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.pids[0], 4242);
  assert.equal(requests[0]?.timeoutMs, 5_000);
  assert.equal(requests[0]?.maxListeners, 200);
  assert.equal(result.observations[0]!.listener.host, 'localhost');
  assert.equal(result.observations[0]!.observedAt, 2_000);
});

test('collected rows feed the catalog and the existing Browser open route with no PID in the result', async () => {
  const collected = await collectOwnedListeners(
    { scope: SCOPE, owners: [listenerOwner({ pid: 4242 })] },
    {
      platform: 'darwin',
      probe: async () => ({ code: 0, stdout: 'p4242\ncnode\nn127.0.0.1:5173\n' }),
      inspectProcess: () => SERVER_START,
      now: () => 3_000,
    },
  );
  const catalog = new DiscoveredDevServers(SCOPE, {
    now: () => 3_000,
    inspectProcess: () => SERVER_START,
  });
  const listed = catalog.observe(collected.observations);
  assert.equal(listed.servers.length, 1);
  const server = listed.servers[0]!;
  assert.equal(server.url, 'http://127.0.0.1:5173');
  assert.equal(server.processName, 'node');
  assert.equal('pid' in server, false);
  assert.equal('start' in server, false);
  assert.doesNotMatch(JSON.stringify(listed.servers), /4242|Users\/mike|repo-threads/);

  const { browser, commands } = recordingBrowser();
  const opened = await catalog.open(server.id, browser);
  assert.equal(opened.status, 'opened');
  const command = commands[0]!;
  if (command.action !== 'open') assert.fail(`expected open, got ${command.action}`);
  assert.equal(browserAct.safeParse(command).success, true);
});

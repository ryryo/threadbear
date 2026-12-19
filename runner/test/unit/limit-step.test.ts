// scripts/limit-step.mjs, which check.sh runs the Swift steps through so a
// frozen one can't hold up every landing (an xctest in a modal alert, 7 Nov).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PATIENCE_MS } from '../helpers/patience.ts';
import { tmpDir } from '../helpers/tmp.ts';

const SCRIPT = path.join(import.meta.dirname, '..', '..', '..', 'scripts', 'limit-step.mjs');
// Skip /usr/bin/sample in unit tests: CoreSymbolication can stall under load,
// and none of these assertions inspect sample frames.
const TEST_ENV = { ...process.env, THREADBEAR_LIMIT_STEP_SAMPLE: 'off' };
// Under background-priority load (taskpolicy -b), starting node + bash + ps
// can take tens of seconds; give spawnSync and the dummy sleeps plenty of
// headroom so the silence/total limit, not spawnSync, decides the exit code.
const SPAWN_TIMEOUT_MS = 180_000;

function run(script: string, limits = ['--silence', '1', '--total', '300']) {
  return spawnSync(process.execPath, [SCRIPT, ...limits, '--', 'bash', '-c', script], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, env: TEST_ENV });
}

function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function assertGone(pid: number, message: string) {
  // A delivered signal can precede reaping, especially at background priority.
  const until = Date.now() + PATIENCE_MS;
  while (alive(pid) && Date.now() < until) await new Promise((done) => setTimeout(done, 50));
  assert.equal(alive(pid), false, message);
}

test('a step that finishes keeps its output and exit code', () => {
  const ok = run('echo out; echo err >&2');
  assert.ifError(ok.error);
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout, 'out\n');
  assert.equal(ok.stderr, 'err\n');
  assert.equal(run('exit 3').status, 3);
});

test('a step that stays quiet past the limit is killed, naming the test that was running', () => {
  const started = Date.now();
  const r = run(`echo "Test Case '-[A b]' started."; echo "Test Case '-[A b]' passed (0.1 seconds)."; echo "Test Case '-[A frozen]' started."; exec sleep 300`);
  assert.ifError(r.error);
  assert.equal(r.status, 124);
  assert.ok(Date.now() - started < SPAWN_TIMEOUT_MS, 'not left to run to the end');
  assert.match(r.stdout, /limit-step: error: no output for 1 s/);
  assert.match(r.stdout, /still running: -\[A frozen\]$/m);
  assert.doesNotMatch(r.stdout, /still running:.*-\[A b\]/);
});

test('Swift Testing tests count too, whatever their symbol', () => {
  const r = run(`printf '\\e[1m◇\\e[0m Test first() started.\\n✔ Test first() passed after 0.1 seconds.\\n􀟈 Test second() started.\\n'; exec sleep 300`);
  assert.ifError(r.error);
  assert.equal(r.status, 124);
  assert.match(r.stdout, /still running: second\(\)$/m);
});

test('a step that keeps printing still stops at the total limit', () => {
  const r = run('while :; do echo tick; sleep 0.2; done', ['--silence', '300', '--total', '1']);
  assert.ifError(r.error);
  assert.equal(r.status, 124);
  assert.match(r.stdout, /error: still going after 1 s/);
  assert.match(r.stdout, /no test was running\. Last line: tick/);
});

test('what a step started goes too, even in a process group of its own', async () => {
  // As swift test starts xctest: `set -m` gives each background job its own group.
  const dir = tmpDir('limit-step-');
  const pidFile = path.join(dir, 'pid');
  const r = run(`set -m; sleep 300 & echo $! >"${pidFile}"; wait`);
  assert.ifError(r.error);
  assert.equal(r.status, 124);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  await assertGone(pid, 'the frozen process is gone');
});

test('a process that ignores SIGTERM goes too, even when the step itself stops at once', async () => {
  const dir = tmpDir('limit-step-');
  const pidFile = path.join(dir, 'pid');
  // The ignored signal carries through exec; the bash above it dies on SIGTERM.
  const r = run(`(trap '' TERM; exec sleep 300) & echo $! >"${pidFile}"; wait`);
  assert.ifError(r.error);
  assert.equal(r.status, 124);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  await assertGone(pid, 'it got the SIGKILL');
});

test('a late stop check still sends SIGKILL before its final deadline', async (t) => {
  const dir = tmpDir('limit-step-');
  const pidFile = path.join(dir, 'pid');
  const count = path.join(dir, 'count');
  const late = path.join(dir, 'late');
  const clock = path.join(dir, 'clock.mjs');
  // The third ps is the first stop check, after the initial tree and the
  // post-sample tree. Advance its clock past both deadlines without a sleep.
  fs.writeFileSync(path.join(dir, 'ps'), `#!/bin/sh\nn=0\n[ ! -f "${count}" ] || read n <"${count}"\nn=$((n + 1))\nprintf '%s\\n' "$n" >"${count}"\nif [ "$n" -ge 3 ]; then : >"${late}"; fi\nexec /bin/ps "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(clock, `import fs from 'node:fs';\nconst now = Date.now;\nDate.now = () => now() + (fs.existsSync(${JSON.stringify(late)}) ? 10_000 : 0);\n`);
  t.after(() => {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    }
  });
  const r = spawnSync(process.execPath, ['--import', clock, SCRIPT, '--silence', '1', '--total', '300', '--', 'bash', '-c', `(trap '' TERM; exec sleep 300) & echo $! >"${pidFile}"; wait`], {
    encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, env: { ...TEST_ENV, PATH: `${dir}:${process.env.PATH}` },
  });
  assert.ifError(r.error);
  assert.equal(r.status, 124);
  assert.ok(fs.existsSync(late), 'the stop check crossed both deadlines');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  await assertGone(pid, 'a delayed timer must not skip SIGKILL');
});

test('a process holding the output open after the step exits does not hold up the check', (t) => {
  const dir = tmpDir('limit-step-');
  const pidFile = path.join(dir, 'pid');
  const started = Date.now();
  t.after(() => {
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    }
  });
  const r = run(`sleep 300 & echo $! >"${pidFile}"; exit 0`, ['--silence', '300', '--total', '300']);
  assert.ifError(r.error);
  assert.equal(r.status, 0);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.ok(pid > 0);
  assert.equal(alive(pid), true, `returned after sleeper ended (${Date.now() - started} ms)`);
});

test('a command that cannot start says so', () => {
  const r = spawnSync(process.execPath, [SCRIPT, '--silence', '1', '--total', '1', '--', '/no/such/command'], { encoding: 'utf8' });
  assert.equal(r.status, 127);
  assert.match(r.stderr, /limit-step: error: couldn't run/);
});

test('wrong arguments are refused rather than running with no limit', () => {
  assert.equal(spawnSync(process.execPath, [SCRIPT, '--', 'true'], { encoding: 'utf8' }).status, 2);
  assert.equal(spawnSync(process.execPath, [SCRIPT, '--silence', '1', '--total', '1'], { encoding: 'utf8' }).status, 2);
});

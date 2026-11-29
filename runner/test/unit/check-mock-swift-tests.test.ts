// The frozen Swift app and BearDock only build or test when explicitly
// requested. Test the real check.sh with stand-ins that record Swift calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function checkout() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'tb-check-mock-'));
  const put = (rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  const copy = (rel: string) => put(rel, fs.readFileSync(path.join(repo, rel), 'utf8'));
  copy('check.sh');
  fs.chmodSync(path.join(root, 'check.sh'), 0o755);
  copy('scripts/swift-freeze.sh');
  fs.chmodSync(path.join(root, 'scripts/swift-freeze.sh'), 0o755);
  copy('runner/scripts/find-node.sh');
  copy('scripts/limit-step.mjs');
  copy('runner/test/helpers/failed-files-reporter.mjs');
  // Stand-ins for the other checks.
  put('runner/package.json', JSON.stringify({ scripts: { typecheck: 'true' } }));
  put('runner/node_modules/.keep', '');
  put('runner/test/helpers/clean-env.ts', '');
  put('runner/test/unit/ok.test.ts', "import { test } from 'node:test';\ntest('ok', () => {});\n");
  put('package.json', JSON.stringify({ scripts: { 'convex:typecheck': 'true', 'web:typecheck': 'true', 'web:test': 'true', lint: 'true', 'lint:files': 'true' } }));
  put('node_modules/.keep', '');
  put('app/Tools/ok.mjs', '');
  put('mock-runner/ok.mjs', '');
  put('mock-runner/node_modules/.keep', '');
  put('desktop/.keep', '');
  put('dock/.keep', '');
  put('ios/ThreadbearKit/.keep', '');
  put('runner/test/deploy/run.sh', 'exit 0\n');
  put('site/scripts/build.mjs', '');
  put('scripts/build-bot-profile-panel.mjs', '');
  put('scripts/build-bot-create-panel.mjs', '');
  put('scripts/i18n-check.ts', '');
  put('scripts/i18n.test.ts', '');
  put('features/verify-pairing.mjs', '');
  put('features/package.json', JSON.stringify({ scripts: { typecheck: 'true' } }));
  put('features/node_modules/.keep', '');
  // swift and cargo that only record what they were asked.
  const log = path.join(root, 'calls.log');
  put('bin/swift', `#!/bin/bash\necho "swift \${PWD##*/} $*" >>'${log}'\n`);
  put('bin/cargo', `#!/bin/bash\necho "cargo $*" >>'${log}'\n`);
  fs.chmodSync(path.join(root, 'bin/swift'), 0o755);
  fs.chmodSync(path.join(root, 'bin/cargo'), 0o755);
  return { root, log };
}

function run(c: { root: string; log: string }, flags: string[], changed: string[], extra: NodeJS.ProcessEnv = {}) {
  fs.rmSync(c.log, { force: true });
  const list = path.join(c.root, '.changed');
  fs.writeFileSync(list, changed.join('\n') + (changed.length ? '\n' : ''));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${path.join(c.root, 'bin')}:${process.env.PATH}`,
    THREADBEAR_CHECK_CHANGED_FILE: list,
    THREADBEAR_NODE: process.execPath,
    TMPDIR: c.root,
    // As if Xcode is there, so the swift test steps run rather than skip.
    DEVELOPER_DIR: '/Applications/Xcode.app/Contents/Developer',
    ...extra,
  };
  for (const k of Object.keys(env)) if (/^THREAD(BEAR|BARE)_CHECK_HOST$/.test(k)) delete env[k];
  const r = spawnSync('bash', [path.join(c.root, 'check.sh'), ...flags, '--local'], { env, encoding: 'utf8', timeout: 120_000 });
  const calls = fs.existsSync(c.log) ? fs.readFileSync(c.log, 'utf8').trim().split('\n') : [];
  return { status: r.status, out: (r.stdout ?? '') + (r.stderr ?? ''), swift: calls.filter((l) => l.startsWith('swift ')) };
}

const FILTERED = 'swift app test --disable-keychain --filter MockRunnerTests|RunnerAuthTests|GoldenTranscriptTests';

test('ordinary checks leave the Swift app and BearDock out even when their files changed', () => {
  const c = checkout();
  try {
    const changes = ['app/Sources/Threadbear/X.swift', 'dock/Sources/BearDock/X.swift', 'mock-runner/server.mjs', 'check.sh'];
    for (const flags of [[], ['--quick'], ['--runner'], ['--all'], ['--quick', '--all']]) {
      const r = run(c, flags, changes);
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(r.swift.filter((call) => /^swift (app|dock) /.test(call)), [], r.out);
      assert.equal(r.swift.includes('swift ThreadbearKit test --disable-keychain'), flags.includes('--all'), r.out);
    }
    const ios = run(c, ['--quick'], ['ios/ThreadbearKit/X.swift']);
    assert.equal(ios.status, 0, ios.out);
    assert.deepEqual(ios.swift, ['swift ThreadbearKit test --disable-keychain'], ios.out);
  } finally {
    fs.rmSync(c.root, { recursive: true, force: true });
  }
});

test('--app opts into the full Swift suite, and --only can run an individual step', () => {
  const c = checkout();
  try {
    const suite = run(c, ['--app'], ['runner/src/x.ts']);
    assert.equal(suite.status, 0, suite.out);
    assert.deepEqual(suite.swift, ['swift app build --disable-keychain', 'swift app test --disable-keychain', 'swift dock test --disable-keychain'], suite.out);

    const steps = [
      ['app release build', 'swift app build -c release --product Threadbear --disable-keychain'],
      ['app mock tests', FILTERED],
      ['app tests', 'swift app test --disable-keychain'],
      ['dock tests', 'swift dock test --disable-keychain'],
    ];
    for (const [name, command] of steps) {
      const r = run(c, ['--quick', '--only', name], ['runner/src/x.ts']);
      assert.equal(r.status, 0, r.out);
      assert.deepEqual(r.swift, [command], r.out);
      assert.match(r.out, /--only ran:/);
    }
  } finally {
    fs.rmSync(c.root, { recursive: true, force: true });
  }
});

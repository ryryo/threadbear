import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { AccountRegistry } from '../../../src/accounts.ts';
import { checkGroupFolderRoots } from '../../../src/bots/group-folder.ts';
import { groupProtectedConfigPaths } from '../../../src/bots/group-protected-paths.ts';
import { tmpDir } from '../../helpers/fakes.ts';

function fixture(t: TestContext) {
  const base = tmpDir('group-protected-paths-');
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'runner');
  const userHome = path.join(base, 'user');
  const cfg = {
    home, userHome,
    accountsDir: path.join(home, 'accounts'),
    tokenStatsAccountsDir: path.join(base, 'extra-accounts'),
    tokenStatsLimitsFile: path.join(base, 'extra-accounts', 'limits.json'),
    claudeMainDir: path.join(base, 'custom-claude'),
    claudeMainJson: path.join(base, 'custom-profile', 'profile.json'),
    codexMainDir: path.join(base, 'custom-codex'),
  };
  const dir = (...parts: string[]) => {
    const target = path.join(base, ...parts);
    fs.mkdirSync(target, { recursive: true });
    return target;
  };
  const file = (target: string) => {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'synthetic fixture');
    return target;
  };
  const paths = () => groupProtectedConfigPaths(cfg);
  return { cfg, dir, file, paths };
}

function spyOnDiscoveryAndContents(t: TestContext): string[] {
  const calls: string[] = [];
  t.mock.method(AccountRegistry.prototype, 'list', () => { calls.push('AccountRegistry.list'); return []; });
  const denied = (method: string) => () => { calls.push(method); throw new Error(`Unexpected content access: ${method}`); };
  for (const method of ['readFileSync', 'readFile', 'openSync', 'open', 'readSync', 'read', 'createReadStream'] as const) {
    t.mock.method(fs, method, denied(method));
  }
  for (const method of ['readFile', 'open'] as const) t.mock.method(fs.promises, method, denied(`promises.${method}`));
  return calls;
}

test('Group protection does not call account discovery or open config files', t => {
  const f = fixture(t);
  t.mock.property(process, 'env', {});
  f.file(path.join(f.cfg.claudeMainDir, 'settings.json'));
  f.file(path.join(f.cfg.codexMainDir, 'config.toml'));
  const calls = spyOnDiscoveryAndContents(t);
  const roots = f.paths();
  for (const root of [f.cfg.home, f.cfg.accountsDir, f.cfg.tokenStatsAccountsDir, f.cfg.tokenStatsLimitsFile,
    f.cfg.claudeMainDir, f.cfg.claudeMainJson, f.cfg.codexMainDir, path.join(f.cfg.userHome, '.gemini')]) {
    assert.ok(roots.includes(root), `missing protected location: ${root}`);
  }
  assert.doesNotThrow(() => checkGroupFolderRoots(f.dir('work'), roots));
  assert.deepEqual(calls, []);
});

test('numbered account candidates protect both roots, without authenticating or deduplicating by login ID', t => {
  const f = fixture(t);
  t.mock.property(process, 'env', {});
  const first = f.dir('unregistered-claude');
  const shadowed = f.dir('shadowed-claude');
  const noAuth = f.dir('unregistered-codex');
  const work = f.dir('work');
  f.dir('extra-accounts');
  f.dir('runner', 'accounts');
  fs.symlinkSync(first, path.join(f.cfg.tokenStatsAccountsDir, 'claude-2'), 'junction');
  fs.symlinkSync(shadowed, path.join(f.cfg.accountsDir, 'claude-2'), 'junction');
  fs.symlinkSync(noAuth, path.join(f.cfg.accountsDir, 'codex-3'), 'junction');
  fs.symlinkSync(work, path.join(f.cfg.accountsDir, 'claude-work'), 'junction');
  f.file(path.join(f.cfg.accountsDir, 'codex-88'));
  const calls = spyOnDiscoveryAndContents(t);
  const roots = f.paths();
  for (const target of [first, shadowed, noAuth]) {
    assert.throws(() => checkGroupFolderRoots(target, roots), /overlaps a protected/);
    assert.throws(() => checkGroupFolderRoots(path.join(target, 'child'), roots), /overlaps a protected/);
  }
  if (process.platform === 'win32') assert.throws(() => checkGroupFolderRoots(first.toUpperCase(), roots), /overlaps a protected/);
  assert.doesNotThrow(() => checkGroupFolderRoots(work, roots));
  assert.deepEqual(calls, []);
});

test('known settings and credential links protect their external destinations without opening them', t => {
  const f = fixture(t);
  const gemini = f.dir('custom-gemini');
  const grok = f.dir('custom-grok');
  t.mock.property(process, 'env', { GEMINI_HOME: gemini, GROK_HOME: grok });
  const files = [
    f.cfg.claudeMainJson,
    path.join(f.cfg.userHome, '.claude.json'),
    path.join(f.cfg.userHome, '.claude', 'settings.json'),
    path.join(f.cfg.claudeMainDir, 'settings.json'),
    path.join(f.cfg.accountsDir, 'claude-4', 'threadbear-token.json'),
    path.join(f.cfg.codexMainDir, 'config.toml'),
    path.join(f.cfg.tokenStatsAccountsDir, 'codex-5', 'auth.json'),
    path.join(f.cfg.userHome, '.grok', 'config.toml'),
    path.join(f.cfg.userHome, '.grok', 'auth.json'),
    path.join(f.cfg.userHome, '.grok', 'trusted_folders.toml'),
    path.join(grok, 'trusted_folders.toml'),
    path.join(f.cfg.userHome, '.cursor', 'cli-config.json'),
    path.join(f.cfg.userHome, '.config', 'opencode', 'opencode.jsonc'),
    path.join(gemini, 'settings.json'),
    path.join(gemini, 'oauth_creds.json'),
    path.join(gemini, 'antigravity', 'mcp_config.json'),
    path.join(gemini, 'antigravity-acp', 'settings.json'),
    path.join(gemini, 'antigravity-acp', 'acp_token.json'),
  ];
  const external = files.map((_, i) => f.dir('external', String(i)));
  for (const [i, link] of files.entries()) {
    const target = f.file(path.join(external[i], 'synthetic'));
    fs.mkdirSync(path.dirname(link), { recursive: true });
    try {
      fs.symlinkSync(path.relative(path.dirname(link), target), link, 'file');
    } catch (error) {
      if (process.platform === 'win32' && ['EACCES', 'EPERM', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        t.skip('Windows file symlinks are not permitted');
        return;
      }
      throw error;
    }
  }
  const unrelated = f.dir('external-unrelated');
  const calls = spyOnDiscoveryAndContents(t);
  const roots = f.paths();
  assert.ok(roots.includes(gemini));
  assert.ok(roots.includes(grok));
  for (const [i, link] of files.entries()) {
    assert.ok(roots.includes(link), `missing protected location: ${link}`);
    assert.throws(() => checkGroupFolderRoots(external[i], roots), /overlaps a protected/);
  }
  assert.doesNotThrow(() => checkGroupFolderRoots(unrelated, roots));
  assert.deepEqual(calls, []);
});

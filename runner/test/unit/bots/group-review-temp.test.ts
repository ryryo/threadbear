import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { scrubGroupReviewTemps } from '../../../src/bots/group-review-temp.ts';

function fixture(t: TestContext) {
  const home = fs.mkdtempSync(join(tmpdir(), 'tb-group-review-temp-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return { home, root: join(home, 'bots', 'reviews'), groupId: randomUUID() };
}

const tempName = (groupId: string, pid = process.pid, hex = '0123abcd') => `.group-${groupId}.json.${pid}.${hex}.tmp`;
const fsutil = new URL('../../../src/fsutil.ts', import.meta.url).href;

function interruptedWrite(final: string): string {
  // Stop the actual writer after fsync and close, before the first rename.
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { atomicWriteFileSync } from ${JSON.stringify(fsutil)};
    fs.renameSync = () => process.exit(42);
    atomicWriteFileSync(process.argv[1], 'synthetic proposal body', 0o600);
  `, final], { encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.status, 42, child.stderr);
  const root = join(final, '..');
  const orphan = fs.readdirSync(root).find(name => name.includes(`.json.${child.pid}.`));
  assert.ok(orphan, 'the interrupted writer left a temp');
  return join(root, orphan);
}

void test('a missing review root is not created', t => {
  const { root, groupId, home } = fixture(t);
  scrubGroupReviewTemps(root, groupId);
  assert.deepEqual(fs.readdirSync(home), []);
});

void test('scrubs an interrupted first checkpoint without touching other files or subdirectories', t => {
  const { root, groupId } = fixture(t);
  const final = join(root, `group-${groupId}.json`);
  const orphan = interruptedWrite(final);
  assert.equal(fs.existsSync(final), false);
  assert.equal(fs.readFileSync(orphan, 'utf8'), 'synthetic proposal body');
  const orphanName = fs.readdirSync(root)[0];
  const others = [
    orphanName.replace(groupId, randomUUID()),
    orphanName.replace('.group-', '.team-'),
    orphanName.replace(groupId, `${groupId}-extra`),
    orphanName.replace(/\.(\d+)\./, '.0$1.'),
    orphanName.replace(/[0-9a-f]{8}\.tmp$/, '0123ABCD.tmp'),
    `${orphanName}.backup`,
    orphanName.slice(1),
    join('nested', orphanName),
  ];
  fs.mkdirSync(join(root, 'nested'));
  for (const name of others) fs.writeFileSync(join(root, name), 'keep');
  scrubGroupReviewTemps(root, groupId);
  assert.equal(fs.existsSync(orphan), false);
  assert.equal(fs.existsSync(final), false);
  for (const name of others) assert.equal(fs.readFileSync(join(root, name), 'utf8'), 'keep', name);
  scrubGroupReviewTemps(root, groupId);
});

void test('does not unlink a live writer temp and can retry after the writer removes it', t => {
  const { root, groupId } = fixture(t);
  fs.mkdirSync(root, { recursive: true });
  const live = join(root, tempName(groupId));
  fs.writeFileSync(live, 'in flight');
  assert.throws(() => scrubGroupReviewTemps(root, groupId), /still running/);
  assert.equal(fs.readFileSync(live, 'utf8'), 'in flight');
  fs.unlinkSync(live);
  scrubGroupReviewTemps(root, groupId);
});

void test('fails closed for exact-name links and directories without visiting their targets', t => {
  const { home, root, groupId } = fixture(t);
  fs.mkdirSync(root, { recursive: true });
  const target = join(home, 'unrelated');
  fs.writeFileSync(target, 'keep');
  const link = join(root, tempName(groupId));
  fs.symlinkSync(target, link, 'file');
  assert.throws(() => scrubGroupReviewTemps(root, groupId), /regular file/);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep');
  fs.unlinkSync(link);
  fs.mkdirSync(link);
  fs.writeFileSync(join(link, 'child'), 'keep');
  assert.throws(() => scrubGroupReviewTemps(root, groupId), /regular file/);
  assert.equal(fs.readFileSync(join(link, 'child'), 'utf8'), 'keep');
});

void test('rejects a symlink at the review root or its Bot workspace directory', t => {
  const { home, root, groupId } = fixture(t);
  const external = join(home, 'external');
  const orphan = interruptedWrite(join(external, 'reviews', `group-${groupId}.json`));
  const bots = join(home, 'bots');
  fs.mkdirSync(bots);
  fs.symlinkSync(join(external, 'reviews'), root, 'junction');
  assert.throws(() => scrubGroupReviewTemps(root, groupId), /directory/);
  assert.ok(fs.existsSync(orphan));
  fs.unlinkSync(root);
  fs.rmdirSync(bots);
  fs.symlinkSync(external, bots, 'junction');
  assert.throws(() => scrubGroupReviewTemps(root, groupId), /directory/);
  assert.ok(fs.existsSync(orphan));
});

void test('a failed unlink leaves cleanup pending; a later retry removes the remnant', t => {
  const { root, groupId } = fixture(t);
  const final = join(root, `group-${groupId}.json`);
  const orphan = interruptedWrite(final);
  const unlink = fs.unlinkSync;
  const injected = t.mock.method(fs, 'unlinkSync', (file: Parameters<typeof unlink>[0]) => {
    if (file === orphan) throw Object.assign(new Error('injected unlink refusal'), { code: 'EACCES' });
    unlink(file);
  });
  assert.throws(() => scrubGroupReviewTemps(root, groupId), { code: 'EACCES' });
  assert.equal(fs.readFileSync(orphan, 'utf8'), 'synthetic proposal body');
  injected.mock.restore();
  scrubGroupReviewTemps(root, groupId);
  assert.equal(fs.existsSync(orphan), false);
});

void test('invalid Group IDs fail closed', t => {
  const { root, groupId } = fixture(t);
  assert.throws(() => scrubGroupReviewTemps(root, `../${groupId}`));
});

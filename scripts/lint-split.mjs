#!/usr/bin/env node
// package.json's lint:files, split by folder so the whole lint fits in the
// heap check.sh gives it. One `eslint .` keeps every tsconfig's program
// alive at once — runner's, convex's, web's, features' and relay's, each
// with the type checker's instantiations for the files already linted —
// and this fork's copy peaks past the 4096 MB check.sh caps it at
// (check.sh appends --max-old-space-size=4096 after any NODE_OPTIONS, and
// the last one wins, so nothing outside can raise it). It died out of
// memory minutes in, near the end of the run (19 Dec 2026).
//
// The split changes nothing lint sees. Type-aware rules read the program
// of the tsconfig the file's in, and that program is the same whether the
// run covers one folder or all of them: `eslint runner` builds runner's
// program exactly as the runner part of `eslint .` does. Rules that look
// across files (mikecann-lint/no-import-cycle) only ever saw inside one
// program, and the chunks are the program boundaries, so nothing they
// caught is lost. eslint-suppressions.json counts per file and rule, which
// a chunk boundary doesn't move. What changes is peak memory: each child
// exits and frees its program before the next starts. Measured on the
// fork: `runner` alone peaks at 3.9 GB of footprint and passes; the rest
// are far smaller.
//
// The catch-all at the end is what keeps this honest: `.` minus the chunks
// lints whatever they don't cover (eslint.config.mjs, shared/, anything
// new that appears at the root), so no file can slip out of lint by not
// being in the chunk list. Double coverage would only cost time; a gap
// would lint less, and there is none.
//
// Given real file arguments rather than `.` (a landing linting what it
// changed), this runs one eslint over exactly those, as lint:files always
// has.
//
//   node scripts/lint-split.mjs .              the whole lint, in chunks
//   node scripts/lint-split.mjs . --quiet      the same, with eslint flags for every chunk
//   node scripts/lint-split.mjs <files...>     one pass over the files given
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const eslint = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js');
const FLAGS = ['--max-warnings', '0', '--no-warn-ignored', '--pass-on-unpruned-suppressions'];
// Small first, so a quick chunk reports its problems before the runner's
// minutes. runner is last: it's most of the lint.
const CHUNKS = ['relay', 'convex', 'features', 'web', 'runner'];

/** Run one eslint, output straight through. Returns its exit code. */
function run(args) {
  const r = spawnSync(process.execPath, [eslint, ...FLAGS, ...args], { cwd: root, stdio: 'inherit' });
  if (r.error) throw r.error;
  if (r.signal) {
    console.error(`lint-split: eslint died on ${r.signal}`);
    return 1;
  }
  return r.status ?? 1;
}

const targets = process.argv.slice(2);
if (targets[0] === '.') {
  // eslint flags after the `.` (npm run lint -- --quiet, --fix) go to
  // every chunk; dropping out to one eslint over `.` here would be the
  // out-of-memory this file exists to avoid.
  const extra = targets.slice(1);
  const chunks = CHUNKS.filter((dir) => fs.existsSync(path.join(root, dir)));
  const failed = [];
  for (const dir of chunks) {
    if (run([dir, ...extra]) !== 0) failed.push(dir);
  }
  // Everything the chunks don't cover, so the union is the whole tree.
  const ignores = chunks.flatMap((dir) => ['--ignore-pattern', `${dir}/**`]);
  if (run(['.', ...ignores, ...extra]) !== 0) failed.push('(everything else)');
  if (failed.length) {
    console.error(`\nlint-split: problems in ${failed.join(', ')}`);
    process.exit(1);
  }
} else {
  process.exit(run(targets));
}

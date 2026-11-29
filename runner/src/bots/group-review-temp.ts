import fs from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';

const groupIdSchema = z.uuid();
// The suffix emitted by atomicWriteFileSync: a positive decimal PID and four random bytes.
const atomicTempSuffix = /^([1-9]\d*)\.[0-9a-f]{8}\.tmp$/;

export function groupReviewTempId(name: string): string | undefined {
  const parts = /^\.group-([^.]+)\.json\.(.+)$/.exec(name);
  if (parts && groupIdSchema.safeParse(parts[1]).success && atomicTempSuffix.test(parts[2])) return parts[1];
  return undefined;
}

/** Call under the owner's write lock. `root` is the review directory within
 * the caller's trusted Runner home, not a directory from a pack or a request. */
export function scrubGroupReviewTemps(root: string, groupId: string, beforeUnlink?: () => void): void {
  const prefix = `.group-${groupIdSchema.parse(groupId)}.json.`;
  const reviews = resolve(root);
  // Check both the Bot workspace and the review directory without following links.
  for (const folder of [dirname(reviews), reviews]) {
    const entry = fs.lstatSync(folder, { throwIfNoEntry: false });
    if (!entry) return;
    if (!entry.isDirectory()) throw new Error('Group review temp cleanup requires a real directory.');
  }

  for (const name of fs.readdirSync(reviews)) {
    if (!name.startsWith(prefix)) continue;
    const match = atomicTempSuffix.exec(name.slice(prefix.length));
    if (!match) continue;
    const file = join(reviews, name);
    const entry = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!entry) continue; // The writer may already have finished its rename.
    if (!entry.isFile()) throw new Error('A Group review temp must be a regular file.');

    // As in removeTempFiles, a draining Runner may still be writing during
    // handover. Unlike that best-effort sweep, only ESRCH proves this PID dead.
    try {
      process.kill(Number(match[1]), 0);
      throw new Error('A Group review temp belongs to a writer that is still running.');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
    beforeUnlink?.();
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

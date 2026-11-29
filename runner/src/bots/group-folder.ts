import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, parse } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { foldersOverlap } from './privacy-folders.ts';
import type { BotWorkspaceIdentity } from './repository.ts';

export const absoluteGroupFolder = z.string().refine(path =>
  path.isWellFormed() && !path.includes('\0') && isAbsolute(path) &&
  // On Windows a rooted path without a drive still depends on the current drive.
  (process.platform !== 'win32' || parse(path).root.length > 1), 'Choose an absolute Group folder.');

const integer = z.string().regex(/^-?\d+$/);
export const groupFolderBinding = z.strictObject({
  canonicalPath: absoluteGroupFolder,
  device: integer, inode: integer, birthtimeNs: integer,
  owner: z.strictObject({ workspaceId: z.uuid(), ownerRunnerId: z.string().min(1), epoch: z.int().positive() }),
});
export type GroupFolderBinding = z.infer<typeof groupFolderBinding>;

export function sameGroupWorkspaceOwner(a: BotWorkspaceIdentity, b: BotWorkspaceIdentity): boolean {
  return a.workspaceId === b.workspaceId && a.ownerRunnerId === b.ownerRunnerId && a.epoch === b.epoch;
}

export function identifyGroupFolder(folder: string, owner: BotWorkspaceIdentity): GroupFolderBinding {
  const bytes = realpathSync.native(absoluteGroupFolder.parse(folder), { encoding: 'buffer' });
  const canonicalPath = bytes.toString('utf8');
  if (!Buffer.from(canonicalPath, 'utf8').equals(bytes)) throw new Error('Choose a Group folder with a path that can be represented as UTF-8.');
  const stat = lstatSync(canonicalPath, { bigint: true });
  if (!stat.isDirectory()) throw new Error('Choose an existing directory for this Group.');
  return groupFolderBinding.parse({ canonicalPath, device: String(stat.dev), inode: String(stat.ino), birthtimeNs: String(stat.birthtimeNs), owner });
}

// Recheck just before using a saved cwd; never follow a replacement or fall
// back to another cwd. This is an identity check, not an OS sandbox.
export function requireGroupFolder(binding: GroupFolderBinding, owner: BotWorkspaceIdentity, selectedPath = binding.canonicalPath): string {
  if (!sameGroupWorkspaceOwner(binding.owner, owner)) throw new Error('The Group folder workspace ownership changed. Choose the folder again.');
  let current: GroupFolderBinding;
  try { current = identifyGroupFolder(selectedPath, owner); }
  catch (cause) { throw new Error('The Group folder is no longer available. Choose it again.', { cause }); }
  if (!isDeepStrictEqual(binding, current)) throw new Error('The Group folder changed. Choose it again.');
  return binding.canonicalPath;
}

export function checkGroupFolderRoots(folder: string, protectedRoots: readonly string[]): void {
  if (protectedRoots.some(root => foldersOverlap(folder, root))) {
    throw new Error('The Group folder overlaps a protected Runner, CLI or Private Bot folder.');
  }
}

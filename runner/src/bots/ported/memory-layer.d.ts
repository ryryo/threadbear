export type MemoryLayerStep = { action: 'write'; path: string; text: string } | { action: 'remove'; path: string };
export type MemoryLayerTarget = { file: string; entryId: string; fingerprint: string };
export function teamLayerEntryFingerprint(raw: string): string;

type MemoryFile = ReturnType<typeof import('./memory-entries.js').parseMemory> & { topic?: string; content: string };
export function makeRoom(files: readonly MemoryFile[], limit: number, lines: string[], keep: string, today: string):
  { lines: string[]; steps: Extract<MemoryLayerStep, { action: 'write' }>[]; moved: string[] };
export function roomInTopic(files: readonly Pick<MemoryFile, 'topic' | 'content'>[], topic: string, length: number): string;

export type MemoryLayerPlan = {
  steps: MemoryLayerStep[];
  row: {
    op: 'move';
    scope: 'team';
    file: string;
    to: string;
    actor: 'user';
    actorName: 'user';
    after: string;
    mainChanges: { before?: string; after?: string }[];
  };
};

/**
 * Plan a Team note's promotion to MEMORY.md or demotion to a shared topic.
 * Pass a settled snapshot with MEMORY.md first and every existing topic in name
 * order, including unlinked topics. File names must already be validated flat
 * Markdown names in the authorized Team root. An absent main file has empty content.
 * Paths in the plan are relative to that root; the steps form one ordered intent.
 * The row describes the DS Bot move, not a ready-to-publish Runner history row:
 * the caller must integrate its format and erasure handling before publication.
 * Returns undefined if the requested layer is already set; throws if the entry cannot be matched.
 * The caller supplies the local YYYY-MM-DD and the configured text-only resident
 * budget (defaults to the DS Bot Team limit). That budget never evicts pins.
 */
export function planTeamMemoryLayer(
  snapshot: readonly { readonly file: string; readonly content: string }[],
  options: ({ target: MemoryLayerTarget; text?: never; topic?: never } | { target?: never; text: string; topic?: string | null }) &
    { always: boolean; today: string; residentLimit?: number },
): MemoryLayerPlan | undefined;

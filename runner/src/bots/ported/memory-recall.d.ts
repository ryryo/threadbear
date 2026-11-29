export type MemoryRecallSource = { readonly tag: string; readonly label: string };

/** DS Bot's display labels for a source whose identity and access are already settled. */
export function memoryRecallSource(kind: 'own' | 'team' | 'group'): MemoryRecallSource;
export function memoryRecallSource(kind: 'bot', botName?: string): MemoryRecallSource;

export type MemoryRecallSnapshot = MemoryRecallSource & {
  /** Configured resident limit, measured in characters of entry text. */
  readonly mainLimit: number;
  /** Resident MEMORY.md text. Pass an empty string if it does not exist. */
  readonly main: string;
  /** All authorized topics, including unlinked files, in the caller's chosen order. */
  readonly topics: readonly { readonly topic: string; readonly content: string }[];
};

export type MemoryRecallArgs = {
  readonly query?: string;
  readonly topic?: string;
};

/**
 * Render DS Bot's explicit recall response. Pass fresh, authorized snapshots in
 * scope precedence order (DS Bot defaults to own, current group if any, then
 * team). The caller owns scope resolution, read errors, and permissions. This
 * function neither reads files nor filters expiration; like upstream explicit
 * recall it uses all entries in the supplied Markdown. Source labels are for
 * display only. Entry IDs are not used as keys across snapshots.
 */
export function memoryRecall(snapshots: readonly MemoryRecallSnapshot[], args?: MemoryRecallArgs): string;

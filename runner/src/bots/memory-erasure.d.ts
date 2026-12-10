import type { MemoryChange } from './ported/personal-memory.js';

export function eraseMemoryCopies(id: string, files: readonly { file: string; content: string }[], history: readonly MemoryChange[], allowMissing?: boolean): {
  rows: MemoryChange[];
  steps: { path: string; action: 'write'; text: string }[];
};

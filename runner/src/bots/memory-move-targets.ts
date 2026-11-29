import { createHmac, randomBytes } from 'node:crypto';
import type { MemoryHistoryScope } from './memory-move-history.ts';

export type MemoryDestination = MemoryHistoryScope & { name: string; teamId: string; available: boolean };
type Selection = { source: MemoryHistoryScope; destination: MemoryHistoryScope; revision: string };
const sameScope = (a: MemoryHistoryScope, b: MemoryHistoryScope) => a.kind === b.kind && a.id === b.id;
const scopeOf = ({ kind, id }: MemoryHistoryScope): MemoryHistoryScope => ({ kind, id });

export function memoryMovePlaces(source: MemoryHistoryScope, teamId: string, places: readonly MemoryDestination[]): MemoryDestination[] {
  return places.filter(place => place.available && place.teamId === teamId && !sameScope(place, source));
}

/** The target's revision belongs to the menu the owner saw. Keep it if a
 * retry arrives after another poll or after the destination was written. */
export class MemoryMoveTargets {
  private readonly secret = randomBytes(32);
  private readonly selections = new Map<string, Selection>();

  list(source: MemoryHistoryScope, places: readonly MemoryDestination[], revisionOf: (target: MemoryHistoryScope) => string | undefined) {
    return places.flatMap(place => {
      const destination = scopeOf(place);
      const revision = revisionOf(destination);
      if (revision === undefined) return [];
      const selection = { source: scopeOf(source), destination, revision };
      const key = createHmac('sha256', this.secret).update(JSON.stringify(selection)).digest('hex');
      if (!this.selections.has(key) && this.selections.size >= 4_096) {
        const oldest = this.selections.keys().next().value;
        if (oldest) this.selections.delete(oldest);
      }
      this.selections.set(key, selection);
      return [{ key, kind: place.kind, name: place.name }];
    });
  }

  resolve(source: MemoryHistoryScope, key: string, allowed: readonly MemoryDestination[]) {
    const selection = this.selections.get(key);
    if (!selection || !sameScope(source, selection.source) || !allowed.some(place => place.available && sameScope(place, selection.destination))) {
      throw new Error('Choose a current destination from this memory panel.');
    }
    return { destination: selection.destination, revision: selection.revision };
  }
}

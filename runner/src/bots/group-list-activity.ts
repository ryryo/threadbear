import { z } from 'zod';
import type { GroupEvent } from './group-store.ts';

const savedAt = z.iso.datetime();

/** The last user post in saved ledger order, including one still waiting for a round. */
export function lastUserPostAtMs(events: readonly GroupEvent[]): number | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const { kind, schedule, at } = events[i];
    // Only scheduled delivery adds `schedule` to a post. Bot output, admission
    // and stop records have their own kinds; no display label identifies a post.
    if (kind !== 'post' || schedule !== undefined || !savedAt.safeParse(at).success) continue;
    const ms = Date.parse(at);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

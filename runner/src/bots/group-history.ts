// Derived from Fei-Craft/DS-Bot d104d9ca18d69a35460f14e15dff4d553181433a,
// ds-bot/src/host/groups.js (unseenLines and roomPrompt).
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0.

const ROOM_LOG_MAX = 60;
const ROOM_FIRST_LOOK = 12;
const ROOM_DELTA_MAX = 24;
const ROOM_EARLIER_MAX = 8;

export type GroupHistoryLine = { seq: number; botId?: string };

// A member's own lines are already in its Session, so only the others' are news.
function unseenLines<T extends GroupHistoryLine>(room: { log: readonly T[]; seen: Record<string, number> }, memberId: string): T[] {
  const since = room.seen[memberId];
  if (since === undefined) return room.log.slice(-ROOM_FIRST_LOOK);
  return room.log.filter(line => line.seq > since && line.botId !== memberId).slice(-ROOM_DELTA_MAX);
}

export function groupHistoryFor<T extends GroupHistoryLine>(rows: readonly T[], memberId: string,
  seen: number | undefined, roundStart: number, offeredThrough: number) {
  const log = rows.filter(line => line.seq <= offeredThrough).slice(-ROOM_LOG_MAX);
  const lines = unseenLines({ log, seen: seen === undefined ? {} : { [memberId]: seen } }, memberId);
  const earlier = lines.filter(line => line.seq < roundStart).slice(-ROOM_EARLIER_MAX);
  const current = lines.filter(line => line.seq >= roundStart);
  return { earlier, current };
}

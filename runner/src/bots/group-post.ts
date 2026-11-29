import { z } from 'zod';
import { PERMISSION_MODES } from '../protocol.ts';
import type { GroupEvent } from './group-store.ts';

const id = z.uuid();
export const groupSchedule = z.object({ id, ceiling: z.enum(PERMISSION_MODES), settingsRevision: z.int().positive() });
export type GroupSchedule = z.infer<typeof groupSchedule>;
export const groupPost = z.object({
  schedule: groupSchedule.optional(),
  reviewLanguage: z.enum(['en', 'ja']).optional(),
  eventId: id, seq: z.int().positive(), operationId: z.string().min(1).max(128),
  text: z.string().min(1).max(30_000), calleeIds: z.array(id), ordered: z.boolean(),
  mentions: z.array(z.object({ start: z.int().nonnegative(), end: z.int().positive(), botIds: z.array(id) })).default([]),
});
export type GroupPost = z.infer<typeof groupPost>;
export type GroupReviewLanguage = NonNullable<GroupPost['reviewLanguage']>;

export function readGroupPost(row: GroupEvent | undefined): GroupPost | undefined {
  if (row?.kind !== 'post') return;
  const parsed = groupPost.safeParse({ ...row, eventId: row.id });
  return parsed.success ? parsed.data : undefined;
}

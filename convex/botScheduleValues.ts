import { v } from 'convex/values';

export const botScheduleTarget = v.union(
  v.object({ kind: v.literal('conversation'), botId: v.string(), conversationId: v.string(), threadId: v.string() }),
  v.object({ kind: v.literal('newConversation'), botId: v.string() }),
  v.object({ kind: v.literal('group'), groupId: v.string() }),
);

export const botScheduleRevision = v.object({ id: v.string(), updatedAt: v.string() });

export const botExactTiming = v.union(
  v.object({ kind: v.literal('every'), everySeconds: v.number() }),
  v.object({ kind: v.literal('daily'), time: v.string(), timeZone: v.string() }),
  v.object({ kind: v.literal('weekly'), time: v.string(), timeZone: v.string(), weekdays: v.array(v.number()) }),
);

// The internal editor receipt slice only parks recurring config. No lease,
// delivery history, request, or execution override can enter this storage.
export const botParkedSchedule = v.object({
  id: v.string(), runnerId: v.string(), title: v.string(), text: v.string(), whenText: v.string(), paused: v.boolean(),
  createdAt: v.string(), updatedAt: v.string(), nextRunAt: v.string(), runs: v.literal(0),
  botTarget: botScheduleTarget, botTiming: botExactTiming, botCeiling: v.optional(v.string()),
});

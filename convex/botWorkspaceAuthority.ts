import type { QueryCtx } from './_generated/server';

export type BotWorkspaceRead = Pick<QueryCtx, 'db'>;

// A Runner mirrors only the workspace it owns to its own runnerId row. There
// is no cross-Runner ownership authority: visibility is the mirrored row's
// own workspace identity matching the ask.
export async function visibleBotWorkspace(ctx: BotWorkspaceRead, { runnerId, workspaceId, epoch }: {
  runnerId: string; workspaceId: string; epoch: number;
}) {
  const row = await ctx.db.query('botWorkspaces').withIndex('by_runnerId', q => q.eq('runnerId', runnerId)).unique();
  const workspace = row?.workspace;
  return workspace && workspace.workspaceId === workspaceId && workspace.epoch === epoch ? workspace : undefined;
}

export function botConversationStart(args: Record<string, unknown> | undefined) {
  const action = args?.action;
  if (typeof args?.workspaceId !== 'string' || typeof args.epoch !== 'number' || !action || typeof action !== 'object' ||
      !('kind' in action) || action.kind !== 'conversation.start' || !('botId' in action) || typeof action.botId !== 'string') return undefined;
  return { workspaceId: args.workspaceId, epoch: args.epoch, action: { kind: action.kind, botId: action.botId } };
}

export async function visibleStartedConversation(ctx: BotWorkspaceRead, runnerId: string, threadId: string, start: NonNullable<ReturnType<typeof botConversationStart>>) {
  const workspace = await visibleBotWorkspace(ctx, { runnerId, workspaceId: start.workspaceId, epoch: start.epoch });
  if (!workspace?.profiles.some(bot => bot.id === start.action.botId)) return undefined;
  const t = await ctx.db.query('threads').withIndex('by_threadId', q => q.eq('threadId', threadId)).unique();
  return t?.runnerId === runnerId && t.botLink?.botId === start.action.botId && !t.botLink.taskId && !t.botLink.groupId
    ? threadId : undefined;
}

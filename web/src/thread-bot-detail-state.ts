import type { FunctionReturnType } from 'convex/server';
import type { api } from '../../convex/_generated/api';

export type ThreadBotDetailReply = FunctionReturnType<typeof api.phone.threadBotDetail>;
type Ready = Extract<ThreadBotDetailReply, { status: 'ready' }>;
export type ThreadBotDetailIdentity = Pick<Ready, 'botId' | 'conversationId' | 'workspaceId'>;

export function resolveThreadBotDetail(reply: ThreadBotDetailReply | undefined, requestId: string, threadId: string, expired: boolean,
  selected?: ThreadBotDetailIdentity): { status: 'waiting' | 'unavailable' } |
    { status: 'ready'; profile: Ready['profile']; identity: ThreadBotDetailIdentity } {
  if (!reply || reply.requestId !== requestId) return { status: 'waiting' };
  if (reply.status === 'unavailable' || reply.threadId !== threadId ||
      reply.profile.id !== reply.botId || expired) return { status: 'unavailable' };
  const { botId, conversationId, workspaceId } = reply;
  if (selected && (selected.botId !== botId || selected.conversationId !== conversationId ||
      selected.workspaceId !== workspaceId)) return { status: 'unavailable' };
  return { status: 'ready', profile: reply.profile, identity: { botId, conversationId, workspaceId } };
}

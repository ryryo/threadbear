import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveThreadBotDetail, type ThreadBotDetailReply } from './thread-bot-detail-state.ts';

const reply: ThreadBotDetailReply = {
  status: 'ready', threadId: 'second-conversation', requestId: 'current-request',
  botId: 'same-bot', conversationId: 'second-conversation-record', runnerId: 'new-owner',
  workspaceId: 'workspace', epoch: 2, checkedAt: 10, expiresAt: 50,
  profile: { id: 'same-bot', name: 'Writer', role: 'Editor', instructions: 'Use one page', revision: 3 },
};

test('a paired Bot detail accepts only the current connection request and exact Thread', () => {
  const resolve = (response?: ThreadBotDetailReply, requestId = 'current-request', now = 20) =>
    resolveThreadBotDetail(response, requestId, 'second-conversation', response?.status === 'ready' && response.expiresAt <= now);
  const identity = { botId: reply.botId, conversationId: reply.conversationId, workspaceId: reply.workspaceId };
  assert.deepEqual(resolve(reply), { status: 'ready', profile: reply.profile, identity });
  assert.deepEqual(resolve(reply, 'reconnect-request'), { status: 'waiting' });
  assert.deepEqual(resolve({ ...reply, threadId: 'first-conversation' }), { status: 'unavailable' });
  assert.deepEqual(resolve({ ...reply, profile: { ...reply.profile, id: 'different-bot' } }), { status: 'unavailable' });
  assert.deepEqual(resolve(reply, 'current-request', 50), { status: 'unavailable' });
  assert.deepEqual(resolve({ status: 'unavailable', requestId: 'current-request' }), { status: 'unavailable' });
  assert.deepEqual(resolve({ status: 'unavailable', requestId: 'old-request' }), { status: 'waiting' });
  assert.equal(resolveThreadBotDetail({ ...reply, conversationId: 'a replacement conversation' },
    'current-request', reply.threadId, false, identity).status, 'unavailable');
  assert.equal(resolveThreadBotDetail({ ...reply, runnerId: 'next verified owner', epoch: 3 },
    'current-request', reply.threadId, false, identity).status, 'ready');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { groupCapability, groupPostProgress, groupDraftKey, readGroupDraft, resolveGroupDetail } from './group-conversation-state.ts';

const locator = { runnerId: 'mac/a', workspaceId: 'ws', epoch: 2, groupId: 'group' };
const requestId = 'new-request';
const ready = { ...locator, status: 'ready' as const, requestId, checkedAt: 9, expiresAt: 11,
  group: { id: 'group', title: 'Usually the same title', status: 'idle', queued: 0, events: [] } };

test('the selected current owner and live request must both authorize the Group view', () => {
  assert.equal(resolveGroupDetail(ready, locator, requestId, false).status, 'ready');
  assert.equal(resolveGroupDetail(ready, locator, requestId, true).status, 'unavailable');
  assert.equal(resolveGroupDetail({ ...ready, requestId: 'old-request' }, locator, requestId, false).status, 'waiting');
  assert.equal(resolveGroupDetail({ ...ready, expiresAt: 8 }, locator, requestId, false).status, 'unavailable');
  assert.equal(resolveGroupDetail({ ...ready, group: null } as unknown as typeof ready, locator, requestId, false).status, 'unavailable');
  assert.equal(resolveGroupDetail({ ...ready, group: { ...ready.group, id: 'different' } }, locator, requestId, false).status, 'unavailable');
  for (const other of [{ runnerId: 'other' }, { workspaceId: 'other' }, { epoch: 3 }, { groupId: 'different' }]) {
    assert.equal(resolveGroupDetail(ready, { ...locator, ...other }, requestId, false).status, 'unavailable');
  }
  for (const group of [
    { ...ready.group, status: 'future' },
    { ...ready.group, queued: -1 },
    { ...ready.group, events: [{ id: 'same', text: 'one' }, { id: 'same', text: 'two' }] },
    { ...ready.group, events: Array.from({ length: 21 }, (_, i) => ({ id: `id-${i}`, text: 'line' })) },
  ]) {
    assert.equal(resolveGroupDetail({ ...ready, group }, locator, requestId, false).status, 'unavailable');
  }
});

test('only the durable event identity can replace the pending copy, even if earlier text is identical', () => {
  const done = { state: 'done' as const, result: { outcome: 'saved', eventId: 'new' } };
  const earlier = [{ id: 'earlier', text: '同じ投稿' }];
  assert.deepEqual(groupPostProgress({ state: 'failed', delivery: 'uncertain' }, earlier), { state: 'unknown' });
  assert.deepEqual(groupPostProgress({ state: 'failed' }, earlier), { state: 'unknown' });
  assert.deepEqual(groupPostProgress({ state: 'failed', delivery: 'not-delivered' }, earlier), { state: 'failed' });
  assert.deepEqual(groupPostProgress({ state: 'taken' }, earlier), { state: 'waiting' });
  assert.deepEqual(groupPostProgress({ state: 'done', result: { outcome: 'saved', threadId: 'member' } }, earlier), { state: 'unknown' });
  assert.deepEqual(groupPostProgress({ state: 'done', result: { outcome: 'saved', eventId: '  ' } }, earlier), { state: 'unknown' });
  assert.deepEqual(groupPostProgress({ ...done, state: 'delivered' } as unknown as typeof done, earlier), { state: 'unknown' });
  assert.deepEqual(groupPostProgress(done, earlier), { state: 'saved', eventId: 'new', mirrored: false });
  assert.deepEqual(groupPostProgress(done, [...earlier, { id: 'new', text: '同じ投稿' }]), { state: 'saved', eventId: 'new', mirrored: true });
});

test('drafts are scoped by the pairing and whole exact locator', () => {
  const pairing = 'first-fingerprint';
  assert.notEqual(groupDraftKey(locator, pairing), groupDraftKey(locator, 'second-fingerprint'));
  assert.notEqual(groupDraftKey(locator, pairing), groupDraftKey({ ...locator, epoch: 3 }, pairing));
  assert.notEqual(groupDraftKey(locator, pairing), groupDraftKey({ ...locator, runnerId: 'different' }, pairing));
  assert.notEqual(groupDraftKey({ ...locator, runnerId: 'a:b', workspaceId: 'c' }, pairing),
    groupDraftKey({ ...locator, runnerId: 'a', workspaceId: 'b:c' }, pairing));
  assert.equal(readGroupDraft({ operationId: 'op', text: '下書き' })?.text, '下書き');
  assert.equal(readGroupDraft({ operationId: 'op', action: { kind: 'group.post', text: '下書き', groupId: 'group' } }), null);
  assert.equal(readGroupDraft({ text: 'text', operationId: '' }), null);
});

test('only a backend with no Group capability keeps the legacy view', () => {
  assert.equal(groupCapability(undefined), 'checking');
  assert.equal(groupCapability({}), 'legacy');
  assert.equal(groupCapability({ groupDetail: 1 }), 'paired');
  for (const groupDetail of [null, 0, 2, '1', undefined]) {
    assert.equal(groupCapability({ groupDetail }), 'unavailable');
  }
});

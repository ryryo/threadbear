import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { ProfileCreationUnconfirmed, ProfilePanelServer, type ProfileCreationNotice } from '../../../src/bots/profile-panel.ts';

test('the create view can submit only on its own local lease, without access to Bot editing', async t => {
  const profile = { id: randomUUID(), name: 'Existing', role: '', instructions: '', revision: 1 };
  const panel = new ProfilePanelServer({ read: () => profile, countMemory: () => 0, update: () => assert.fail('cannot edit') });
  t.after(() => panel.dispose());
  const opened = await panel.open(profile.id, () => true, () => assert.fail('cannot navigate'));
  const origin = new URL(opened.url).origin;
  const form = {
    operationId: randomUUID(), generation: 'a'.repeat(64), name: '校正者', color: 'blue', avatar: { shape: 'star' },
  };
  const result = { botId: randomUUID(), threadId: randomUUID(), conversationId: randomUUID() };
  let connected = true;
  let failAfterReserve = true;
  const wanted: object[] = [];
  const notices: ProfileCreationNotice[] = [];
  const creation = await panel.openCreation(() => connected, {
    catalog: () => ({ models: [], generation: form.generation }),
    notify: notice => notices.push(notice),
    create: value => {
      wanted.push(value);
      if (failAfterReserve) {
        failAfterReserve = false;
        throw new ProfileCreationUnconfirmed('The saved Bot could not be opened.');
      }
      return result;
    },
  });
  const headers = (id: string, at = origin) => ({ Origin: at, 'X-Threadbear-Profile': id, 'Content-Type': 'application/json' });
  const send = (id: string, draft: object, at = origin) => fetch(origin + '/api/creation/submit', {
    method: 'POST', headers: headers(id, at), body: JSON.stringify(draft),
  });
  assert.equal((await send(opened.id, form)).status, 403);
  assert.equal((await send(creation.id, { ...form, accountId: 'other' })).status, 400);
  assert.equal((await send(creation.id, form, 'https://elsewhere.example')).status, 403);
  assert.equal((await fetch(origin + '/api/profile', { headers: headers(creation.id) })).status, 403);
  assert.deepEqual(await (await fetch(origin + '/api/creation/catalog', { headers: headers(creation.id) })).json(), { models: [], generation: form.generation });
  const interrupted = await send(creation.id, form);
  assert.equal(interrupted.status, 503);
  assert.deepEqual(await interrupted.json(), { error: 'The saved Bot could not be opened.' });
  assert.deepEqual(notices, []);
  assert.deepEqual(await (await send(creation.id, form)).json(), result);
  assert.deepEqual(wanted, [form, form]);
  assert.deepEqual(notices, [{ id: creation.id, operationId: form.operationId, result }]);
  connected = false;
  assert.equal((await send(creation.id, form)).status, 403);
  connected = true;
  const cancel = (id: string, at = origin) => fetch(origin + '/api/creation/cancel', { method: 'POST', headers: headers(id, at) });
  assert.equal((await cancel(creation.id, 'https://elsewhere.example')).status, 403);
  assert.equal((await cancel(creation.id)).status, 200);
  assert.equal((await send(creation.id, form)).status, 403);
  assert.deepEqual(notices, [{ id: creation.id, operationId: form.operationId, result }, { id: creation.id }]);
});

test('a reopened creation can only acknowledge the receipt delivered on that lease', async t => {
  const operationId = randomUUID();
  const result = { botId: randomUUID(), threadId: randomUUID(), conversationId: randomUUID() };
  const panel = new ProfilePanelServer({ read: () => undefined, countMemory: () => 0, update: () => assert.fail('cannot edit') });
  t.after(() => panel.dispose());
  const pending: string[] = [];
  const actions = {
    catalog: () => ({ previousCreation: { operationId, name: '編集者' } }),
    create: () => assert.fail('a resumed view cannot propose a second creation'),
    resume: (id: string) => { assert.equal(id, operationId); return result; },
    acknowledge: (id: string) => pending.push(id),
  };
  const stale = await panel.openCreation(() => true, actions);
  const view = await panel.openCreation(() => true, actions);
  const origin = new URL(view.url).origin;
  const resume = (id: string) => fetch(origin + '/api/creation/resume', { method: 'POST',
    headers: { Origin: origin, 'X-Threadbear-Profile': id, 'Content-Type': 'application/json' }, body: JSON.stringify({ operationId }) });
  assert.equal((await resume(stale.id)).status, 403);
  panel.close(stale.id, operationId);
  assert.deepEqual(pending, []);
  assert.deepEqual(await (await resume(view.id)).json(), result);
  panel.close(view.id, randomUUID());
  assert.deepEqual(pending, []);
  const current = await panel.openCreation(() => true, actions);
  assert.deepEqual(await (await resume(current.id)).json(), result);
  panel.close(current.id, operationId);
  assert.deepEqual(pending, [operationId]);
});

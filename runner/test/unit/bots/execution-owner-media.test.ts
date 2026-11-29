import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { makeHarness, tmpDir } from '../../helpers/fakes.ts';

// A retry carries the original inbox path, not the copy kept in the Thread.
test('an accepted keyed send with an image can be retried after the inbox copy is gone', async t => {
  const botLink = { botId: 'bot', conversationId: 'chat' };
  const h = makeHarness(undefined, {}, { botContext: () => 'Context', resolveBotExecution: () => ({
    ...botLink, operationId: 'op', accountId: 'claude-3', provider: 'claude', model: 'model-b', effort: null,
  }) });
  t.after(() => h.runner.shutdown());
  const { thread } = h.runner.create({ accountId: 'claude-3', text: 'First turn' });
  const st = h.runner.mustGet(thread.id);
  st.rec.botLink = botLink;
  h.adapter.last.init();
  const src = path.join(tmpDir(), 'inbox.png');
  fs.writeFileSync(src, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+pP0sAAAAASUVORK5CYII=', 'base64'));
  const images = [{ path: src, mediaType: 'image/png' as const }];
  const opts = { submissionId: randomUUID(), botSource: { kind: 'owner' as const } };
  const admitted = h.runner.send(thread.id, 'With a picture', images, opts);
  assert.notEqual(st.rec.queue[0]?.images[0]?.path, src);
  fs.unlinkSync(src);
  assert.deepEqual(h.runner.send(thread.id, 'With a picture', images, opts), admitted);
  assert.equal(st.rec.queue.length, 1);
});

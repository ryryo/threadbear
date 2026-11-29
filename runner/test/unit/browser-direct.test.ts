import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DesktopBrowserBroker, identifyDesktopPeer } from '../../src/browser-direct.ts';

test('a result can only settle its original desktop request once', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  let id = '';
  const outcome = broker.run(desktop, 'thread-a', { action: 'click', tab: 'tab-a', ref: 'ref' }, undefined, (request) => {
    id = request.id;
    assert.equal(request.thread, 'thread-a');
    assert.equal(request.tab, 'tab-a');
  });
  assert.equal(broker.complete({}, id, { status: 'done' }), false);
  assert.equal(broker.complete(desktop, id, { status: 'done' }), true);
  assert.equal(broker.complete(desktop, id, { status: 'done' }), false);
  assert.deepEqual(await outcome, { status: 'done' });
});

test('desktop replacement does not replay a possibly dispatched mutation', async () => {
  const broker = new DesktopBrowserBroker<object>();
  const desktop = {};
  let sent = 0;
  const outcome = broker.run(desktop, 'thread-a', { action: 'open', url: 'https://example.com' }, undefined, () => { sent++; });
  broker.disconnected(desktop);
  assert.equal((await outcome).status, 'outcome_unknown');
  assert.equal(sent, 1);
});

test('OS process-generation and bundle checks reject moved sockets and replaced apps', async () => {
  const original = { pid: 14, started: 'generation-1' };
  const executable = '/Applications/Threadbear GPUI.app/Contents/MacOS/threadbear-gpui';
  const code = { executable, hash: '3'.repeat(40) };
  const identity = (second = original, running = code) => {
    let calls = 0;
    return identifyDesktopPeer({
      holder: async () => (++calls === 1 ? original : second),
      bundle: async () => code,
      process: async () => running,
    });
  };
  assert.equal(await identity(), true);
  assert.equal(await identity({ ...original, started: 'generation-2' }), false);
  assert.equal(await identity({ ...original, pid: 15 }), false);
  assert.equal(await identity(original, { ...code, hash: '7'.repeat(40) }), false);
  assert.equal(await identity(original, { ...code, executable: '/tmp/threadbear-gpui' }), false);
});

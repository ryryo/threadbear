import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = readFileSync(new URL('../src/bots.rs', import.meta.url), 'utf8');

function section(start: string, end: string) {
  const first = source.indexOf(start);
  assert.notEqual(first, -1, `Missing ${start}`);
  const last = source.indexOf(end, first + start.length);
  assert.notEqual(last, -1, `Missing ${end}`);
  return source.slice(first, last);
}

test('the native Cancel button issues one write, then checks the original request only if its reply fails', () => {
  const button = section('tr!("Cancel request")', 'if self.bots.request_abandonment');
  assert.match(button, /cancel_bot_request/);
  assert.doesNotMatch(button, /bot_write|After::Requests/);
  const cancel = section('fn cancel_bot_request(', 'fn visible_review_target(');
  assert.equal(cancel.match(/"bots\.requests\.cancel"/g)?.length, 1);
  assert.match(cancel, /"expectedRevision": revision/);
  assert.match(cancel, /if reply\.is_ok\(\)[^]*load_bot_requests[^]*return;[^]*request_operation_is_current[^]*"bots\.requests\.get"/);
  assert.match(cancel, /"threadId": view\.0, "requestId": id/);
  assert.doesNotMatch(cancel, /error\.message|\["result"\]|request_result = Some/);
});

test('the persisted row must match the original ID, source, and revision before it can replace the card', () => {
  const cancel = section('fn cancel_bot_request(', 'fn visible_review_target(');
  assert.match(cancel, /row\["sourceThreadId"\]\.as_str\(\)\? != view\.0/);
  assert.match(cancel, /saved\.id == id && saved\.revision >= revision/);
  assert.match(cancel, /saved\.state\.status == "cancelled" && saved\.revision > revision/);
  assert.match(cancel, /finish_request_operation[^]*\*card = saved/);
});

test('request reads and cancellation share a view-scoped operation, not the shared Bot busy flag', () => {
  const operations = section('fn load_bot_requests(', 'fn visible_review_target(');
  for (const method of ['fn load_bot_requests(', 'fn load_bot_request_result(', 'fn cancel_bot_request(']) {
    const start = operations.indexOf(method);
    assert.notEqual(start, -1, `Missing ${method}`);
    const next = operations.indexOf('\n    fn ', start + 1);
    const body = operations.slice(start, next === -1 ? undefined : next);
    assert.match(body, /request_operation\.begin/);
    assert.match(body, /finish_request_operation/);
    assert.doesNotMatch(body, /bots\.busy\s*=/);
  }
  const view = section('fn visible_request_source(', 'fn load_bot_requests(');
  assert.match(view, /bots\.view_revision[^]*connected_session\(\)/);
  assert.match(view, /finish_request_operation[^]*visible_request_source[^]*request_operation\.finish/);
});

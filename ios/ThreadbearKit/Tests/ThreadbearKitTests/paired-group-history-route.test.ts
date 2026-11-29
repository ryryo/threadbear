import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const view = source('Threadbear/DeviceBotsView.swift');
const backend = source('ThreadbearKit/Sources/ThreadbearKit/Backend.swift');
const route = view.slice(view.indexOf('private struct DevicePairedGroupView'), view.indexOf('private struct DeviceGroupAccess'));

test('the existing paired Group conversation gives history and the ordinary composer separate guards', () => {
  assert.match(route, /history\.presentation\(scope: access\?\.id/);
  assert.match(route, /case \.compact:[\s\S]*preview\?\.events/);
  assert.match(route, /case let \.rich\(snapshot\)/);
  assert.match(route, /if let access \{ composer\(access\) \}/);
  assert.match(route, /draft\.observe\(current\)/);
  assert.match(route, /\.task\(id: access\?\.id\)/);
  assert.doesNotMatch(view.slice(view.indexOf('private struct DeviceBotGroupView'), view.indexOf('private struct DevicePairedGroupView')), /PhoneGroupHistory|Load earlier/);
});

test('the selected conversation tears down rich scope before installing a new socket read and preserves the visit', () => {
  assert.match(view, /readTask\?\.cancel\(\)\s+history\?\.suspend\(\)\s+read = nil\s+guard up/);
  assert.match(route, /@State private var history = PhoneGroupHistoryVisit\(\)/);
  assert.match(route, /\.onDisappear \{\s*conversationVisible = false\s+history\.suspend\(\)/);
  assert.match(route, /\.focusState|@FocusState/);
  assert.match(route, /olderAnchor/);
  assert.match(route, /scrollTo\(y:/);
});

test('Convex uses dedicated history endpoints instead of a Group or Thread command', () => {
  for (const endpoint of ['authority', 'request', 'status', 'consume', 'cancel']) {
    assert.ok(backend.includes(`"pairedGroupHistory:${endpoint}"`), endpoint);
  }
  assert.match(backend, /"locator": \.object/);
  assert.match(backend, /"cursor"\] = \.string\(cursor\)/);
  assert.match(backend, /live\("phone:groupDetail"/);
});

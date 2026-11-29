import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const source = (path: string) => readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');
const view = source('Threadbear/DeviceBotsView.swift');
const route = view.slice(view.indexOf('private struct DevicePairedGroupView'), view.indexOf('private struct DeviceGroupAccess'));

test('the normal conversation uses generic Latest to reload a live history gap instead of scrolling the old window', () => {
  assert.match(route, /latest: \{[\s\S]*?guard access\.current\(\) != nil else \{ return \}[\s\S]*?history\.latest\(scope: access\.id\)/);
  assert.match(route, /latestAction: history\.latestAction\(scope: access\.id\)/);
  assert.match(route, /if latestAction != nil \|\| !metrics\.nearLatest/);
  assert.match(route, /Button \{\s*if latestAction != nil \{ latest\(\) \}\s*else \{ position\.scrollTo\(edge: \.bottom\) \}/);
  assert.match(route, /else if latestAction == \.retry \{\s*Label\("Couldn’t load the latest messages\. Retry"/);
  assert.match(route, /\.disabled\(latestAction == \.busy \|\| latestAction == \.loading\)/);
  assert.match(route, /Label\("Latest", systemImage: "arrow.down"\)/);
  assert.match(route, /\.id\(history\.timelineId\(scope: access\.id\)\)/);
  assert.match(route, /defaultScrollAnchor\(\.bottom, for: \.initialOffset\)/);
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const ios = (file: string) => readFileSync(new URL(`../../../${file}`, import.meta.url), 'utf8');
const kit = (file: string) => ios(`ThreadbearKit/Sources/ThreadbearKit/${file}.swift`);
const view = ios('Threadbear/DeviceBotsView.swift');
const gate = view.slice(view.indexOf('private struct DeviceGroupGate'), view.indexOf('private struct DevicePairedGroupDetails'));
const visit = kit('PhoneGroupHistoryVisit');

test('phone:me only opts into history with literal 1, without breaking ordinary identity', () => {
  const identity = kit('Models').split('public struct PhoneIdentity:')[1]?.split('/// Only a missing capability')[0];
  assert.ok(identity);
  assert.match(identity, /@OptionalPhoneField public var groupHistory: Int\?/);
  assert.match(identity, /supportsGroupHistory: Bool \{ groupHistory == 1 \}/);
  assert.match(identity, /public init\(name: String, expiresAt: Date\?, apiVersion: Int\? = nil, pushOff: Bool\? = nil, site: String\? = nil\)/);
  assert.match(kit('Backend'), /public func me\(\) async throws -> PhoneIdentity \{\s*try Self\.decode\(PhoneIdentity\.self, try await transport\.query\("phone:me", args\(\)\)\)/);
});

test('the selected Group propagates the current socket read’s identity rather than an AppModel cache', () => {
  assert.match(gate, /var supportsGroupHistory = false/);
  assert.match(gate, /let identity = try await backend\.me\(\)\s+guard matches\(\) else \{ return \}\s+if identity\.groupDetail == \.paired \{\s+read\?\.supportsGroupHistory = identity\.supportsGroupHistory/);
  assert.match(gate, /read\?\.state\.requestId == requestId[\s\S]*read\?\.socket == backend\.groupHistorySocket/);
  assert.match(gate, /supportsGroupHistory: read\.supportsGroupHistory/);
  assert.match(view, /history\.follow\(scope: access\.id, supportsHistory: access\.supportsGroupHistory/);
  assert.doesNotMatch(gate, /model\.apiVersion|model\.supportsGroupHistory/);
});

test('capability-off enters the sticky closed-or-compact path before any history call', () => {
  assert.match(visit, /guard supportsHistory else \{\s*probe = \.absent\s*return\s*\}[\s\S]*for try await value in backend\.groupHistoryAuthority\(locator\)/);
  assert.match(visit, /case \.absent: return hasObservedRich \? \.closed : \.compact/);
  assert.match(visit, /hasObservedRich = true/);
  assert.doesNotMatch(visit.slice(visit.indexOf('public func suspend()'), visit.indexOf('public func follow(')), /hasObservedRich\s*=/);
  assert.match(view, /if let access \{ composer\(access\) \}/);
});

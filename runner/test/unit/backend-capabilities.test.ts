// Backend advertisements and legacy-number fallbacks against the shared
// matrix (shared/cases/backend-capabilities.json). The same file is run by
// the website and phones so their copies cannot drift apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { backendCapabilitiesOf, backendStatusReport, FORK_CAPABILITIES, legacyForkFloor, type BackendAdvertisement } from '../../src/backend-api.ts';

type Case = {
  name: string;
  input: BackendAdvertisement;
  proof?: { botWorkspaceAvailable?: boolean; botWorkspaceMovePending?: boolean };
  expect: { upstreamApiVersion: number; forkCapabilities: string[]; legacyForkFloor: number };
};

const file = JSON.parse(fs.readFileSync(new URL('../../../shared/cases/backend-capabilities.json', import.meta.url), 'utf8')) as { cases: Case[] };

test('backend capability cases match the shared matrix', () => {
  assert.ok(file.cases.length >= 15);
  for (const c of file.cases) {
    const provenCapabilities = [
      ...(c.proof?.botWorkspaceAvailable === true ? ['bot.workspaceProjection' as const] : []),
      ...(c.proof?.botWorkspaceMovePending === true ? ['bot.workspaceOwnership' as const] : []),
    ];
    const got = backendCapabilitiesOf(c.input, { legacyForkProven: provenCapabilities.length > 0, provenCapabilities });
    assert.equal(got.upstreamApiVersion, c.expect.upstreamApiVersion, `${c.name}: upstream`);
    assert.deepEqual([...got.forkCapabilities].sort(), [...c.expect.forkCapabilities].sort(), `${c.name}: capabilities`);
    assert.equal(legacyForkFloor(typeof c.input.apiVersion === 'number' ? c.input.apiVersion : 0), c.expect.legacyForkFloor, `${c.name}: legacy fork floor`);
  }
});

test('positive fork evidence uses only the supported 124-140 numeric floor', () => {
  for (const version of [104, 112, 121, 123]) {
    assert.equal(backendCapabilitiesOf({ apiVersion: version }, { legacyForkProven: true }).forkCapabilities.size, 0, `API ${version}`);
  }
  for (const [version, count] of [[124, 1], [131, 2], [134, 5], [137, 8], [138, 9], [139, 10], [140, 11]] as const) {
    const got = backendCapabilitiesOf({ apiVersion: version }, { legacyForkProven: true });
    assert.deepEqual([...got.forkCapabilities], [...FORK_CAPABILITIES.slice(0, count)], `API ${version}`);
  }
});

test('backend status reports exact upstream and fork capability gaps, with legacy fallback', () => {
  const missing = backendStatusReport({ apiVersion: 140, expected: 140, upstreamApiVersion: 128, expectedUpstream: 129, forkCapabilities: FORK_CAPABILITIES.slice(1) });
  assert.equal(missing.ok, false);
  assert.match(missing.line, /upstream API 128/);
  assert.match(missing.line, /expects 129/);
  assert.match(missing.line, new RegExp(FORK_CAPABILITIES[0]));
  assert.equal(backendStatusReport({ apiVersion: 140, expected: 140, upstreamApiVersion: 129, expectedUpstream: 129, forkCapabilities: [...FORK_CAPABILITIES] }).ok, true);
  const legacy = backendStatusReport({ apiVersion: 139, expected: 140 });
  assert.equal(legacy.ok, false);
  assert.equal(legacy.line, 'the backend is on API 139, this runner expects 140');
});

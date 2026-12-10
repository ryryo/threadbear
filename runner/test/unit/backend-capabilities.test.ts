// Backend advertisements against the shared matrix
// (shared/cases/backend-capabilities.json). The same file is run by the
// website and Android so their copies cannot drift apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { backendCapabilitiesOf, backendStatusReport, FORK_CAPABILITIES, type BackendAdvertisement } from '../../src/backend-api.ts';

type Case = {
  name: string;
  input: BackendAdvertisement;
  expect: { upstreamApiVersion: number; forkCapabilities: string[] };
};

const file = JSON.parse(fs.readFileSync(new URL('../../../shared/cases/backend-capabilities.json', import.meta.url), 'utf8')) as { cases: Case[] };

test('backend capability cases match the shared matrix', () => {
  assert.ok(file.cases.length >= 10);
  for (const c of file.cases) {
    const got = backendCapabilitiesOf(c.input);
    assert.equal(got.upstreamApiVersion, c.expect.upstreamApiVersion, `${c.name}: upstream`);
    assert.deepEqual([...got.forkCapabilities].sort(), [...c.expect.forkCapabilities].sort(), `${c.name}: capabilities`);
  }
});

test('backend status reports exact upstream and fork capability gaps', () => {
  const missing = backendStatusReport({ apiVersion: 134, expected: 134, upstreamApiVersion: 128, expectedUpstream: 134, forkCapabilities: FORK_CAPABILITIES.slice(1) });
  assert.equal(missing.ok, false);
  assert.match(missing.line, /upstream API 128/);
  assert.match(missing.line, /expects 134/);
  assert.match(missing.line, new RegExp(FORK_CAPABILITIES[0]));
  assert.equal(backendStatusReport({ apiVersion: 134, expected: 134, upstreamApiVersion: 134, expectedUpstream: 134, forkCapabilities: [...FORK_CAPABILITIES] }).ok, true);
  const numericOnly = backendStatusReport({ apiVersion: 134, expected: 134 });
  assert.equal(numericOnly.ok, false);
  assert.match(numericOnly.line, /upstream API 134, this runner expects 134/);
  assert.match(numericOnly.line, /missing fork capabilities/);
});

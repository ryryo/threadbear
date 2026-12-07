// node --test web/src/backend-capabilities.test.ts
// The website uses the runner's copy of this rule; these shared cases keep
// that exact behavior pinned with the phones (shared/cases/backend-capabilities.json).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { backendCapabilitiesOf, legacyForkFloor, type BackendAdvertisement } from './backend-api.ts';

type Case = {
  name: string;
  input: BackendAdvertisement;
  proof?: { botWorkspaceAvailable?: boolean; botWorkspaceMovePending?: boolean };
  expect: { upstreamApiVersion: number; forkCapabilities: string[]; legacyForkFloor: number };
};

const file = JSON.parse(readFileSync(new URL('../../shared/cases/backend-capabilities.json', import.meta.url), 'utf8')) as { cases: Case[] };

test('backend capability cases match the shared matrix', () => {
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

test('Bot schedules and conversations are gated by their conversation-links capability', () => {
  const bots = readFileSync(new URL('./bots.tsx', import.meta.url), 'utf8');
  assert.match(bots, /activityAvailable = backendHasForkCapability\(backend, ForkCapability\.botConversationLinks\)/);
  assert.doesNotMatch(bots, /activityAvailable = backendHasForkCapability\(backend, ForkCapability\.botScheduleIntervals\)/);
});

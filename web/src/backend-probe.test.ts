import assert from 'node:assert/strict';
import test from 'node:test';
import { legacyWorkspaceProofMatches } from './backend-probe-proof.ts';

test('legacy workspace proof only applies to the same connection, token and scalar', () => {
  const connection = {};
  const proof = { connection, token: 'pairing', legacy: 140 };
  assert.equal(legacyWorkspaceProofMatches(proof, connection, 'pairing', 140), true);
  assert.equal(legacyWorkspaceProofMatches(proof, {}, 'pairing', 140), false, 'a pairing switch must not inherit proof');
  assert.equal(legacyWorkspaceProofMatches(proof, connection, 'other-token', 140), false);
  assert.equal(legacyWorkspaceProofMatches(proof, connection, 'pairing', 139), false);
  assert.equal(legacyWorkspaceProofMatches(undefined, connection, 'pairing', 140), false);
});

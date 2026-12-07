// Positive legacy fork detection for the website. A numeric-only backend is
// never evidence on its own; only a normal answer from this authenticated,
// read-only, fork-only endpoint proves the workspace projection exists. Even
// `false` is proof: the endpoint itself answered. Auth, network and missing
// function failures leave the backend unproven and enable nothing.
import { useConvex } from 'convex/react';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../../convex/_generated/api';
import { ForkCapability, backendCapabilitiesOf, legacyForkFloor, type BackendAdvertisement, type BackendCapabilities } from './backend-api.ts';
import { legacyWorkspaceProofMatches, type LegacyWorkspaceProof } from './backend-probe-proof.ts';

const workspaceProbes = new WeakMap<object, Map<string, Promise<boolean>>>();

// Several surfaces can mount the hook for the same pairing at once. They share
// only the in-flight read, not its successful proof: each hook still ties the
// proof it exposes to its own current connection, token and scalar.
function probeWorkspace(connection: object, query: () => Promise<unknown>, token: string, legacy: number): Promise<boolean> {
  const key = `${token}:${legacy}`;
  let forConnection = workspaceProbes.get(connection);
  if (!forConnection) workspaceProbes.set(connection, forConnection = new Map());
  const existing = forConnection.get(key);
  if (existing) return existing;
  const request = query().then(answer => typeof answer === 'boolean', () => false)
    .finally(() => {
      if (forConnection.get(key) === request) forConnection.delete(key);
    });
  forConnection.set(key, request);
  return request;
}

export function useBackendCapabilities(token: string, me: BackendAdvertisement | undefined): BackendCapabilities {
  const convex = useConvex();
  const plain = backendCapabilitiesOf(me ?? {});
  const legacy = plain.legacyApiVersion;
  const canProbe = me !== undefined && !plain.capabilitiesAdvertised && legacyForkFloor(legacy) > 0;
  const [proof, setProof] = useState<LegacyWorkspaceProof>();
  // Compare the connection, pairing token and scalar during render, not only
  // in an effect cleanup: one render after a pairing switch must not inherit
  // the previous backend's proof.
  const workspaceProven = canProbe && legacyWorkspaceProofMatches(proof, convex, token, legacy);

  useEffect(() => {
    if (!canProbe) return;
    let closed = false;
    void probeWorkspace(convex, () => convex.query(api.phone.botWorkspaceAvailable, { token }), token, legacy).then((proven) => {
      if (!closed && proven) setProof({ connection: convex, token, legacy });
    });
    return () => { closed = true; };
  }, [convex, token, canProbe, legacy]);

  return useMemo(() => backendCapabilitiesOf(me ?? {}, {
    legacyForkProven: workspaceProven,
    provenCapabilities: workspaceProven ? [ForkCapability.botWorkspaceProjection] : [],
  }), [me, workspaceProven]);
}

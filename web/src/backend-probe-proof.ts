export type LegacyWorkspaceProof = { connection: object; token: string; legacy: number };

export function legacyWorkspaceProofMatches(proof: LegacyWorkspaceProof | undefined, connection: object, token: string, legacy: number): boolean {
  return proof?.connection === connection && proof.token === token && proof.legacy === legacy;
}

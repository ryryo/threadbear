// Re-exported here so backend code has a Convex-local import path. The
// canonical definitions live with the runner's feature detection because both
// sides must use the same capability names and legacy rules.
export { FORK_CAPABILITIES, LEGACY_API_VERSION, type ForkCapability } from '../runner/src/backend-capabilities.ts';

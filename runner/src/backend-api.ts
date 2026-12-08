// Compatibility import path for runner code. The implementation is shared
// with Convex and the website in backend-capabilities.ts.
export {
  FORK_CAPABILITIES,
  ForkCapability,
  LEGACY_API_VERSION,
  UPSTREAM_API_VERSION,
  CURRENT_BACKEND_CAPABILITIES,
  backendCapabilitiesFor,
  backendCapabilitiesOf,
  backendStatusReport,
  backendHasForkCapability,
  backendHasUpstreamApi,
  legacyForkFloor,
  legacyForkFloorWithEvidence,
  legacyUpstreamFloor,
  type BackendAdvertisement,
  type BackendCapabilities,
  type BackendVersionStatus,
} from './backend-capabilities.ts';

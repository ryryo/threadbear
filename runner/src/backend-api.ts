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
  backendHasForkCapability,
  backendHasUpstreamApi,
  legacyForkFloor,
  legacyForkFloorWithEvidence,
  legacyUpstreamFloor,
  type BackendAdvertisement,
  type BackendCapabilities,
} from './backend-capabilities.ts';

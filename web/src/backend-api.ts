// Web import path for the shared backend feature detection. Legacy numeric
// fallback is deliberately conservative; exact deployments advertise
// upstreamApiVersion and forkCapabilities through phone:me.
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
  legacyUpstreamFloor,
  type BackendAdvertisement,
  type BackendCapabilities,
} from '../../runner/src/backend-capabilities.ts';

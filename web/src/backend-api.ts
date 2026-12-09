// Web import path for the shared backend feature detection. Legacy numeric
// fallback is deliberately conservative; exact deployments advertise
// upstreamApiVersion and forkCapabilities through phone:me.
export {
  ForkCapability,
  backendCapabilitiesFor,
  backendCapabilitiesOf,
  backendHasForkCapability,
  backendHasUpstreamApi,
  legacyForkFloor,
  type BackendAdvertisement,
  type BackendCapabilities,
} from '../../runner/src/backend-capabilities.ts';

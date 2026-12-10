// Web import path for the shared backend feature detection. Deployments
// advertise upstreamApiVersion and forkCapabilities through phone:me.
export {
  ForkCapability,
  backendCapabilitiesFor,
  backendCapabilitiesOf,
  backendHasForkCapability,
  backendHasUpstreamApi,
  type BackendAdvertisement,
  type BackendCapabilities,
} from '../../runner/src/backend-capabilities.ts';

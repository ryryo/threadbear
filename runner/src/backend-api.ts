// Compatibility import path for runner code. The implementation is shared
// with Convex and the website in backend-capabilities.ts.
export {
  FORK_CAPABILITIES,
  ForkCapability,
  UPSTREAM_API_VERSION,
  CURRENT_BACKEND_CAPABILITIES,
  backendCapabilitiesOf,
  backendStatusReport,
  backendHasForkCapability,
  backendHasUpstreamApi,
  type BackendAdvertisement,
  type BackendCapabilities,
} from './backend-capabilities.ts';

// Convex-local import path for the canonical capability definitions, which
// live with the runner's feature detection. The in-memory backend test loader
// does not implement re-export syntax, so bind and export the values here.
import { FORK_CAPABILITIES as forkCapabilities } from '../runner/src/backend-capabilities.ts';

export const FORK_CAPABILITIES = forkCapabilities;

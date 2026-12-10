// The website reads the backend's explicit capability advertisement as sent
// by phone:me. There is no numeric or endpoint probing fallback.
import { useMemo } from 'react';
import { backendCapabilitiesOf, type BackendAdvertisement, type BackendCapabilities } from './backend-api.ts';

export function useBackendCapabilities(me: BackendAdvertisement | undefined): BackendCapabilities {
  return useMemo(() => backendCapabilitiesOf(me ?? {}), [me]);
}

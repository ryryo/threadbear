import { useCallback, useSyncExternalStore } from 'react';

export function usePairingExpiry(expiresAt: number | undefined): boolean {
  const expired = useCallback(() => expiresAt === undefined || Date.now() >= expiresAt, [expiresAt]);
  const subscribe = useCallback((notify: () => void) => {
    if (expiresAt === undefined) return () => {};
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const remaining = expiresAt - Date.now();
      if (remaining <= 0) notify();
      else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [expiresAt]);
  return useSyncExternalStore(subscribe, expired, () => true);
}

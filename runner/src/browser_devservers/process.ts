// The same process-start reading proc.ts gives the Runner: lstart on every
// platform, plus Linux's boot id and /proc ticks when it has them. Kept in a
// small adapter so the catalog and the listener collector share one default
// and tests can inject a generation sequence.

import { processInfo } from '../proc.ts';
import type { ProcessStart } from './types.ts';

export function inspectProcessNow(pid: number): ProcessStart | null {
  const info = processInfo(pid);
  if (!info) return null;
  return info.started === undefined
    ? { lstart: info.lstart }
    : { lstart: info.lstart, started: info.started };
}

import { notExecuted, type BrowserControl, type BrowserResult } from '../browser-direct.ts';
import { type ProcessRegistry } from '../proc.ts';
import { collectOwnedListeners } from './collector.ts';
import { DiscoveredDevServers } from './catalog.ts';
import { LISTENER_PROBE_MAX_OWNERS, type DevServerScope } from './types.ts';

/** Refresh for list and again before open. The model supplies only a catalog
 * ID, so the existing Browser open route never receives a model-chosen PID,
 * host, path or port from this adapter. List/open only: there is no stop
 * without a first-class launch handle (README.md, "Stop"). */
export async function useOwnedDevelopmentServers(options: {
  scope: DevServerScope & { threadId: string };
  registry: Pick<ProcessRegistry, 'browserServerProcesses'>;
  authorize: () => boolean;
  browser: BrowserControl;
  serverId?: string;
  signal?: AbortSignal;
}): Promise<BrowserResult> {
  const { scope, registry, authorize, browser, serverId, signal } = options;
  const available = () => !signal?.aborted && authorize();
  if (!available()) return notExecuted('This conversation cannot inspect development servers.');

  const candidates = await registry.browserServerProcesses(scope.threadId, LISTENER_PROBE_MAX_OWNERS).catch(() => undefined);
  if (!candidates || !available()) return notExecuted('Could not verify this conversation’s development processes.');
  const owners = candidates.map(process => ({ ...scope, process,
    owner: { kind: 'agent' as const, threadId: scope.threadId, terminalId: null },
  }));
  const collected = await collectOwnedListeners({ scope, owners }, { signal });
  if (collected.state !== 'ready' || !available()) return notExecuted('Could not verify listeners for this conversation.');
  const catalog = new DiscoveredDevServers(scope);
  catalog.observe(collected.observations);
  if (!serverId) return { status: 'done', servers: catalog.list().servers };

  const result = await catalog.open(serverId, (command, aborted) => available()
    ? browser(command, aborted)
    : Promise.resolve(notExecuted('This conversation no longer owns the Browser request.')), signal);
  return result.status === 'opened' || result.status === 'browser-refused'
    ? result.result : notExecuted(result.reason);
}

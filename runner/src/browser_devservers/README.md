# Browser dev servers: owned observations, checked open, checked stop

This folder is the bounded Runner-side logic for DEV-08. `collectOwnedListeners`
reads listeners for an exact, already-proven set of owner PIDs; the catalog
turns those observations into a short local list and rechecks the process start
identity before using the existing Browser route.

It does **not** scan for discovery. There is no process-global `lsof`,
`netstat`, `/proc/net` walk, port range, HTTP probe, tunnel, or arbitrary PID
input here. A caller that has no known owner processes has nothing to show.

## Collector: exact owned PIDs only

`collectOwnedListeners({ scope, owners }, options)` is the production-callable
observer. `owners` are `OwnedListenerProcess` records the parent has already
authorized: Runner identity, execution host, worktree, owner (`agent`,
`terminal` or `pty`) and process `pid` plus start identity. The collector
checks each one against `scope` before it runs anything.

On macOS the only real probe is:

```text
lsof -nP -a -p <exact, comma-separated pids> -iTCP -sTCP:LISTEN -F pcn
```

`-a` is essential: without it lsof ORs `-p` and `-iTCP` and would list every
TCP listener on the machine. There is no port or port-range selector. The
command/parser seam is `probe`; an injected structured result can be supplied
through `listenerRows` instead (for a CEF host probe or an isolated fixture),
so no second launcher is introduced.

The collector reads each owner's process start generation once before the probe
and once after it. A PID absent before the probe, changed before it, or reused
during it contributes no row. Foreign worktrees/hosts/threads, duplicate owner
PIDs, remote scopes, non-loopback rows, unexpected PIDs and two processes on
one port are refused with static, value-free reasons. Output, time, owner count
and listener count are bounded by `LISTENER_PROBE_*` constants; an error,
timeout, oversized output or unreadable selected field fails the whole probe
rather than returning a partial list.

`listenerProbeAbility(platform)` is precise: macOS lsof is supported; Linux,
Windows and other platforms return `supported: false` with a reason. There is
no fallback global scan.

The result's `observations` still carry scope and process identity because
`DiscoveredDevServers.observe` needs them. Those are internal inputs; the
catalog's public rows do not carry PID, start, argv, cwd, environment or
worktree path.

```ts
const collected = await collectOwnedListeners({ scope, owners }, { signal });
const listed = catalog.observe(collected.observations);
```

## What it takes

`DiscoveredDevServers` is bound at construction to one

- Runner process (`id`, `pid`, and the process start identity from `proc.ts`);
- worktree key (opaque to this module, never rendered);
- execution host (`local` only for now);
- optional thread id and observation TTL.

`observe(observations)` then accepts only already-known owners:

```ts
import { DiscoveredDevServers } from './browser_devservers/index.ts';

const servers = new DiscoveredDevServers({
  runner: { id: runnerId, pid: process.pid, process: startOf(processInfo(process.pid)!) },
  executionHost: { id: 'local', kind: 'local' },
  worktree: { key: worktreeKey },
  threadId,
});

servers.observe(knownOwners);
const listed = servers.list();
const opened = await servers.open(listed.servers[0]!.id, browser);
```

Each `OwnedDevServerObservation` carries the owner (`agent`, `terminal` or
`pty`), the process `pid` and `start`, the bound listener host/port, and the
time the evidence was read. A `terminal`/`pty` owner must include its
`terminalId`; an agent owner has `terminalId: null`. An omitted `protocol`
defaults to `http`, except on 443/8443 where it defaults to `https`; pass it
explicitly when the owner knows better. Paths, queries and fragments are never
carried into the opened URL.

The public row has no PID, no start identity and no worktree path:

```ts
type DiscoveredDevServer = {
  id: string;            // opaque, stable for this process/port
  url: string;           // loopback http(s), no path/query/userinfo
  port: number;
  protocol: 'http' | 'https';
  owner: 'agent' | 'terminal' | 'pty';
  threadId: string;
  terminalId: string | null;
  processName: string | null; // one safe word, never a command line
  observedAt: number;
  expiresAt: number;
};
```

## What it refuses

A candidate is not shown or opened when any of these differ from the bound
scope: another Runner id, another Runner process start, another execution host
(or a remote one), another worktree, another thread; or when the process id is
the Runner itself, the listener is not loopback/wildcard, the port is invalid,
the observation is older than the TTL, or the timestamp is implausibly future.
Two different processes/owners claiming one port are both refused as
`ambiguous`; duplicate reports of the same process and port collapse.

The collector's own refusals are `absent-owner`, `stale-owner`,
`ambiguous-owner`, `unexpected-owner`, `invalid-listener`,
`platform-unsupported` and `probe-{failed,timeout,output-limit,malformed}`,
plus `ambiguous` for two processes on one port and `too-many-{owners,listeners}`.
All refusal text is static. It never repeats a worktree path, execution-host
id, PID, command line or URL from a foreign observation. A remote scope returns
`state: 'remote-unsupported'`; there is no remote implementation claim until
W10's prerequisites and a real remote check exist.

## Open

`open(id, browser, signal)` runs `check(id)` (live process start identity, TTL,
same row) and then calls the same `BrowserControl` as the rest of the Runner
with `{ action: 'open', url }`. The Browser schema is imported by the test, not
duplicated. A stale/reused/gone/unknown row never reaches `browser`; a Browser
refusal is returned as `browser-refused` with the original `BrowserResult`.

## Stop

There is no generic stop tool and no exposed PID parameter. `stop(id,
launcher)` rechecks first, then hands the existing launcher one
`OwnedStopTarget`: PID, start identity, port/protocol, scope ids, and a
`verify()` function. The launcher **must** call `verify()` immediately before
it signals, so a PID reused between the catalog check and the launch is
refused. The target has no process-group id, no shell and no signal choice: the
existing launcher keeps its group-safety rules. All stop refusal text is
static and contains no PID or path.

## Sources and reusable symbols

The implementation and tests deliberately follow these primary sources rather
than inventing a listener scanner.

T3 Code, commit `46c0db9b2753a4b3501c039be16ff0bac8d86000`:

- `apps/server/src/preview/PortScanner.ts`
  - `isOwned`: terminal/agent ownership is the only reason to show a listener.
  - `parseLsofOutput` / `withAgentOwners`: owner binding and process identity,
    not the scanning commands (this module receives observations instead).
  - `stoppableProcessGroup` / `signalUntilStopped`: recheck before dispatch,
    and the reason a stop must not become a group traversal.
  - `LSOF_TIMEOUT_MS`, the 1 MiB `maxOutputBytes`, the per-listening-PID
    owner cache and `sameStart`: the collector's timeout/output bounds and
    before/after generation checks follow this ordering. Its parser and
    fixtures follow `parseLsofOutput`.
- `apps/server/src/preview/PortScanner.test.ts`
  - "discovers owned listeners without sending HTTP or TLS probes"
  - "rechecks the socket owner before stopping a Linux server without lsof"
  - "stops only a job's own process group"
  - the `PROC_NET_TCP` / lsof fixture and PID-reuse cases: the exact-row
    fixture and before/after process generation tests here are the same shape.
- `apps/web/src/components/preview/useDiscoveredLocalServers.ts` and its test:
  - loopback canonical keys, configured/external exclusions and stable port
    ordering. Reused here as the canonical loopback URL/key rule, without the
    configured-URL probing path.

Orca, commit `1d0435cbba5ac4665fe71b2db2e3486fb2920005`:

- `src/main/ports/local-workspace-port-attribution.ts`
  - owner binding by known path/process metadata, "Limit URL enrichment to
    workspace-owned ports", and avoiding treating unrelated listeners as
    workspace servers.
- `src/main/ports/local-workspace-platform-port-scanner.ts`
  - incomplete metadata is not proof a listener disappeared; this module
    refuses stale/partial observations rather than carrying a stale row.
- `src/renderer/src/components/browser-pane/new-tab/use-browser-new-tab-servers.ts`
  - `BrowserNewTabServers` `own` vs `others`, probe TTL and loopback page
    evidence. Here "others" means refused/other worktrees, not listed.
- `src/renderer/src/components/browser-pane/new-tab/browser-new-tab-server-row.tsx`
  - a row opens through the existing in-place/browser route rather than a new
    opener; this module returns the checked `BrowserControl` result.
- `src/main/browser/network/execution-routes/browser-network-execution-route.ts`
  and `ssh-browser-network-execution-route.ts`
  - execution-host/revision checks and loopback-only destination handling. The
    remote branch is intentionally not implemented here.

Both upstreams are MIT; their verbatim notices are `T3-LICENSE` and
`ORCA-LICENSE` in this folder.

## Parent integration that remains

1. **Real owner observations.** The exact existing APIs are:
   - `ProcessRegistry.pids(): number[]` — the Runner-started CLI roots.
   - `processInfo(pid)` / `startOf(info)` in `proc.ts` — the live start
     generation for one exact PID.
   - `ProcessRegistry.threadOfPid(pid, created?)` — the thread for a PID;
     it throws `StaleProcess` if the start no longer matches.
   - `ProcessRegistry.threadOfGroup(pgid)` and `threadOfJob(name)` — a lost
     child's owner by the group/job the registry recorded.
   - `psTable()` — pid/ppid/pgid rows for finding exact descendants of a
     known CLI root.
   There is no public `ProcessRegistry` method that returns every entry's
   start generation; the parent should build `OwnedListenerProcess` records
   from `pids()` + `processInfo()` (and an explicit descendant walk with
   `psTable()` if it wants worktree children). Do not read
   `children.json` from this module or treat a bare PID as identity.
2. **Terminal/pty gap.** Current public `runner/src` has no terminal/pty
   process ownership handoff. The GPUI terminal runs Alacritty ptys in
   `desktop/gpui/src/terminal.rs` and does not send their PIDs/start identity
   to the Runner. Real observation is therefore available for Runner-started
   CLIs and exact descendants, but **not** for external terminal ownership.
   The collector accepts correctly formed `terminal`/`pty` observations if the
   parent adds that handoff; it must not infer them from the Runner registry or
   from the Local CEF/browser connection.
3. **Local CEF owner transport.** `rpc.ts`'s `owner`, `ownerPids` and
   `browser-desktop-peer.ts` attest the one desktop Browser-command recipient.
   That is a Browser transport identity, not a terminal/listener owner. Use it
   to authorize the parent invocation if appropriate, never as evidence that a
   terminal owns a listener.
4. **Invocation and scope.** Build a `DevServerScope` from the current Runner
   `pid`/start, canonical worktree key, local execution host and thread. Call
   the collector only after the parent has authorized the owner lookup and
   wired the list/open task tool or RPC. Use the same `BrowserControl` already
   handed to `browser_act`/`browser_read`.
5. **Stop.** Keep `stop(id, launcher)` behind the existing launcher; the
   launcher must call `target.verify()` immediately before signaling only
   `target.pid`. Never expose `OwnedStopTarget`, PID or start fields as tool or
   RPC arguments.
6. **Remote/W10.** `executionHost.kind: 'remote'` remains
   `remote-unsupported`; no remote claim is made until W10 prerequisites and a
   real remote check land.

## Defaults and compatibility

The collector is not invoked by existing Runner code, has no config key, no
experiment flag, no persisted state and no migration. Until the parent wires
it, local operation and first-run defaults are unchanged. On a platform other
than macOS it returns `platform-unsupported` rather than falling back to a
process-global scan.

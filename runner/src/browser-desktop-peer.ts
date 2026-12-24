// Verify a Mac Browser recipient with the installed app and its OS socket.
import { execFile as exec } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { lsofPids, type PeerSocket } from './peer.ts';

const execFile = promisify(exec);
const inspectOptions = { timeout: 4000, maxBuffer: 32768, env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } };

type ProcessIdentity = { pid: number; started: string };
type CodeIdentity = { executable: string; hash: string };

const executableIn = (bundlePath: string) => path.join(bundlePath, 'Contents', 'MacOS', 'threadbear-gpui');

// The desktop app took the plain name on 11 Dec 2026; either installed bundle
// may be the one running on a Mac updated across the rename.
function installedDesktopBundles(home = homedir()): readonly string[] {
  return ['Threadbear.app', 'Threadbear GPUI.app'].map((app) => path.join(home, 'Applications', app));
}

/** An explicitly named bundle stays the only candidate; otherwise either installed name may match. */
export function desktopBundleCandidates(bundlePath: string | undefined, home = homedir()): readonly string[] {
  return bundlePath === undefined ? installedDesktopBundles(home) : [bundlePath];
}

/** The one candidate whose executable path exactly matches the running process. */
export function desktopBundleForExecutable(executable: string, bundles: readonly string[]): string | undefined {
  const matches = bundles.filter((bundlePath) => executableIn(bundlePath) === executable);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Verify the code that actually owns the socket, including its generation. */
export async function identifyDesktopPeer(deps: {
  holder: () => Promise<ProcessIdentity | undefined>;
  process: (pid: number) => Promise<CodeIdentity | undefined>;
  bundle: (running: CodeIdentity) => Promise<CodeIdentity | undefined>;
}): Promise<boolean> {
  try {
    const before = await deps.holder();
    if (!before) return false;
    const loaded = await deps.process(before.pid);
    if (!loaded) return false;
    const bundle = await deps.bundle(loaded);
    if (!bundle || loaded.executable !== bundle.executable || loaded.hash !== bundle.hash) return false;
    const after = await deps.holder();
    return after?.pid === before.pid && after.started === before.started;
  } catch {
    return false;
  }
}

function identity(details: string): CodeIdentity | undefined {
  const executable = /^Executable=(.+)$/m.exec(details)?.[1];
  const hash = /^CDHash=([a-f0-9]{40})$/im.exec(details)?.[1]?.toLowerCase();
  return executable && hash ? { executable, hash } : undefined;
}

const loopback = (addr: string) => addr === '::1' || addr === '127.0.0.1' || addr === '::ffff:127.0.0.1';

export async function attestDesktop(
  socket: PeerSocket, pid: number, bundlePath?: string,
): Promise<boolean> {
  if (process.platform !== 'darwin' || !loopback(socket.localAddress) || !loopback(socket.remoteAddress)
    || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return false;
  const bundles = desktopBundleCandidates(bundlePath);
  return identifyDesktopPeer({
    holder: async () => {
      const holders = await lsofPids(socket, 3000);
      if (holders.length !== 1 || holders[0] !== pid) return undefined;
      const started = (await execFile('/bin/ps', ['-p', String(pid), '-o', 'lstart='], inspectOptions)).stdout.trim();
      return started ? { pid, started } : undefined;
    },
    process: async () => {
      await execFile('/usr/bin/codesign', ['--verify', `+${pid}`], inspectOptions);
      const metadata = await execFile('/usr/bin/codesign', ['--display', '--verbose=4', `+${pid}`], inspectOptions);
      return identity(metadata.stderr);
    },
    bundle: async (running) => {
      const candidate = desktopBundleForExecutable(running.executable, bundles);
      if (!candidate) return undefined;
      const executable = executableIn(candidate);
      if (await realpath(executable) !== executable) return undefined;
      const before = await stat(executable, { bigint: true });
      await execFile('/usr/bin/codesign', ['--verify', '--strict', candidate], inspectOptions);
      const metadata = await execFile('/usr/bin/codesign', ['--display', '--verbose=4', candidate], inspectOptions);
      const result = identity(metadata.stderr);
      const after = await stat(executable, { bigint: true });
      if (before.ino !== after.ino || before.dev !== after.dev || before.ctimeNs !== after.ctimeNs) return undefined;
      return result?.executable === executable ? result : undefined;
    },
  });
}

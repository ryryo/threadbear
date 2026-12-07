// How CLI updates run commands and fetch versions. Injected, so tests use
// stub npm, codex and claude binaries and canned version lookups, and never
// touch the network or a real install.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { Readable } from 'node:stream';

export type ExecResult = { code: number; stdout: string; stderr: string; error?: string };
export type ExecOptions = { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; input?: readonly Uint8Array[] };
export type Exec = (command: string, args: string[], opts?: ExecOptions) => Promise<ExecResult>;
// The body of a GET, or a thrown error (timeout, status other than 200).
export type FetchText = (url: string, timeoutMs: number) => Promise<string>;

// Never throws: a missing binary, a timeout or a non-zero exit all come back
// as a result with a code other than 0.
export const defaultExec: Exec = (command, args, opts = {}) =>
  new Promise((resolve) => {
    let child: ReturnType<typeof execFile>;
    try {
      child = execFile(
        command,
        args,
        { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', killSignal: 'SIGKILL' },
        (err, stdout, stderr) => {
          if (!err) return resolve({ code: 0, stdout, stderr });
          const e = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
          const code = typeof e.code === 'number' ? e.code : -1;
          resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '', error: e.killed ? 'timed out' : e.message });
        },
      );
    } catch (err) {
      // execFile can throw synchronously (for example ENOEXEC on a broken stub).
      const error = err instanceof Error ? err.message : String(err);
      resolve({ code: -1, stdout: '', stderr: '', error });
      return;
    }
    if (opts.input && child.stdin) {
      const source = Readable.from(opts.input);
      child.stdin.on('error', () => source.destroy());
      source.on('error', () => child.stdin?.destroy());
      source.pipe(child.stdin);
    }
  });

export const defaultFetchText: FetchText = async (url, timeoutMs) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'threadbear-runner' } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return await res.text();
};

// "2.1.311", "0.165.0", "0.166.0-alpha.2". Anything else isn't a version.
export const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

export function compareVersions(a: string, b: string): number {
  const [ma, pa = ''] = a.split('-', 2);
  const [mb, pb = ''] = b.split('-', 2);
  const na = ma.split('.').map(Number);
  const nb = mb.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((na[i] ?? 0) !== (nb[i] ?? 0)) return (na[i] ?? 0) - (nb[i] ?? 0);
  if (pa === pb) return 0;
  if (!pa) return 1; // a release is newer than its pre-releases
  if (!pb) return -1;
  // Pre-release identifiers compare numerically when both are numbers.
  const xa = pa.split('.');
  const xb = pb.split('.');
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    if (xa[i] === undefined) return -1;
    if (xb[i] === undefined) return 1;
    if (xa[i] === xb[i]) continue;
    const na2 = /^\d+$/.test(xa[i]) ? Number(xa[i]) : NaN;
    const nb2 = /^\d+$/.test(xb[i]) ? Number(xb[i]) : NaN;
    if (!Number.isNaN(na2) && !Number.isNaN(nb2)) return na2 - nb2;
    return xa[i] < xb[i] ? -1 : 1;
  }
  return 0;
}

// macOS's script gives a command a terminal and takes its argument vector
// directly (no shell quoting). It is only for updaters that need one.
export function macPtyCommand(command: string, args: string[], platform: NodeJS.Platform = process.platform, exists: (file: string) => boolean = fs.existsSync): { command: string; args: string[] } | undefined {
  const script = '/usr/bin/script';
  return platform === 'darwin' && exists(script) ? { command: '/bin/sh', args: ['-c', 'exec "$@" </dev/null', 'threadbear-update', script, '-q', '/dev/null', command, ...args] } : undefined;
}

// What a terminal showed, as text: no escape sequences, and carriage returns
// and backspaces applied rather than left in the line. Used only when making
// an update failure readable.
export function plainOutput(output: string): string {
  const text = output.replace(/\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g, '');
  const lines: string[] = [];
  let cells: string[] = [];
  let pos = 0;
  const endLine = () => {
    lines.push(cells.map((c) => c ?? ' ').join('').trimEnd());
    cells = [];
    pos = 0;
  };
  for (const ch of text) {
    if (ch === '\n') {
      endLine();
    } else if (ch === '\r') {
      pos = 0;
    } else if (ch === '\b') {
      pos = Math.max(0, pos - 1);
    } else if (ch === '\t') {
      cells[pos++] = '\t';
    } else if (ch >= ' ' && ch !== '\u007f') {
      cells[pos++] = ch;
    }
  }
  endLine();
  return lines.join('\n');
}

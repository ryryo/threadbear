// How much of an OpenCode Go subscription a login has used, from OpenCode's
// own usage service. OpenCode's turns carry no reading and its ACP sessions
// offer no usage command, so the subscription is read directly. A key with no
// active Go subscription (a pay-as-you-go or free login) is answered 403 and
// simply has no reading.
//
// Threadbear never sends the key anywhere but OpenCode's usage service. The
// key is OpenCode's own `opencode-go` entry in its auth.json first (where
// `opencode auth login` writes it), then OPENCODE_GO_API_KEY in the runner's
// environment.
//
// GET /inference/go/v1/usage answers (values are examples):
//   { usage: { rolling: { status: "ok", percent: 30, resetsAt: "..." },
//              weekly:  { status: "rate-limited", percent: 100, resetsAt: "..." },
//              monthly: { status: "ok", percent: 50, resetsAt: "..." } } }
// `percent` is the share used; UsageWindow.remainingPercent is the share left.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UsageWindow, UsageWindowKind } from '../../protocol.ts';
import type { AdapterOutput } from '../types.ts';
import { isPlainObject } from './plain-object.ts';

type Limits = Extract<AdapterOutput, { kind: 'limits' }>;

export const OPENCODE_GO_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';
// The read's own limit; the whole read stays inside limit-recheck's.
export const OPENCODE_REQUEST_MS = 10_000;

// The login's key: OpenCode's own auth.json first, then the environment. A
// file that isn't there, can't be read or doesn't parse is simply no file key.
export function opencodeGoApiKey(env: NodeJS.ProcessEnv): string | undefined {
  // os.homedir only for the runner's own environment: a test's isolated env
  // without HOME must never end up reading the real user's auth.json.
  const home = env.HOME?.trim() || (env === process.env ? os.homedir() : undefined);
  const dataHome = env.XDG_DATA_HOME?.trim() || (home ? path.join(home, '.local', 'share') : undefined);
  if (dataHome) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dataHome, 'opencode', 'auth.json'), 'utf8'));
      const entry = isPlainObject(parsed) ? parsed['opencode-go'] : undefined;
      const key = isPlainObject(entry) && typeof entry.key === 'string' ? entry.key.trim() : '';
      if (key) return key;
    } catch {
      // No usable file key: try the environment.
    }
  }
  return env.OPENCODE_GO_API_KEY?.trim() || undefined;
}

const clamp = (n: number) => Math.max(0, Math.min(100, n));

const METERS: [string, UsageWindowKind, string][] = [
  ['rolling', 'five_hour', '5-hour'],
  ['weekly', 'weekly', 'Weekly'],
  ['monthly', 'monthly', 'Monthly'],
];

function meter(value: unknown, kind: UsageWindowKind, title: string): { window: UsageWindow; limited: boolean } | undefined {
  if (!isPlainObject(value)) return undefined;
  const percent = value.percent;
  if (typeof percent !== 'number' || !Number.isFinite(percent)) return undefined;
  const remainingPercent = clamp(100 - percent);
  const window: UsageWindow = { kind, title, remainingPercent };
  const resetsAt = typeof value.resetsAt === 'string' ? value.resetsAt.trim() : '';
  if (resetsAt && Number.isFinite(Date.parse(resetsAt))) window.resetsAt = resetsAt;
  return { window, limited: value.status === 'rate-limited' || remainingPercent < 1 };
}

// The reading the service's answer gives, or undefined when it names no
// meter this knows. blocked is false when every meter it did name has room,
// so a login a turn marked as out can pool again once OpenCode says so.
export function opencodeGoLimits(body: unknown): Limits | undefined {
  if (!isPlainObject(body) || !isPlainObject(body.usage)) return undefined;
  const windows: UsageWindow[] = [];
  let blocked = false;
  for (const [name, kind, title] of METERS) {
    const m = meter(body.usage[name], kind, title);
    if (!m) continue;
    windows.push(m.window);
    if (m.limited) blocked = true;
  }
  if (!windows.length) return undefined;
  return { kind: 'limits', windows, blocked, plan: 'OpenCode Go' };
}

export type OpencodeReadOptions = { dataDir?: string; env: NodeJS.ProcessEnv; fetch?: typeof fetch; timeoutMs?: number };

// The login's reading, or undefined with no key or no active Go subscription.
// Throws, with why for the log, when OpenCode can't be read.
export async function readOpencodeUsage(o: OpencodeReadOptions): Promise<Limits | undefined> {
  const key = opencodeGoApiKey(o.env);
  if (!key) return undefined;
  const f = o.fetch ?? fetch;
  const res = await f(OPENCODE_GO_USAGE_URL, {
    method: 'GET',
    headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'user-agent': 'threadbear-runner' },
    redirect: 'error',
    signal: AbortSignal.timeout(o.timeoutMs ?? OPENCODE_REQUEST_MS),
  });
  // A key OpenCode knows but Go doesn't cover is pay-as-you-go or free, not
  // an error: there is no subscription usage to show.
  if (res.status === 403) return undefined;
  if (!res.ok) throw new Error(`OpenCode Go usage answered HTTP ${res.status}`);
  const limits = opencodeGoLimits(await res.json());
  if (!limits) throw new Error("OpenCode Go's usage answer had no windows");
  return limits;
}

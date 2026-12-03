// How much of a Devin plan a login has used, from Cognition's seat
// management service as the Devin CLI reads it. Devin's turns carry no
// reading and its ACP sessions offer no usage command, so the plan is read
// directly. The CLI keeps its own login in credentials.toml; Threadbear uses
// only the windsurf_api_key there, only for this one request, and never puts
// it in a log or an error.
//
// GetUserStatus answers (values are examples; int64s can come as strings):
//   { userStatus: { email: "user@example.com", planStatus: {
//       planInfo: { planName: "Pro", isDevin: true,
//                   billingStrategy: "BILLING_STRATEGY_QUOTA",
//                   hideDailyQuota: false, hideWeeklyQuota: false },
//       dailyQuotaRemainingPercent: 100, weeklyQuotaRemainingPercent: 92,
//       dailyQuotaResetAtUnix: "1796371200", weeklyQuotaResetAtUnix: "1796544000" } } }
// The percentages are shares left already, unlike OpenCode's shares used.
// A non-quota plan (an enterprise account counting ACUs only) names no
// windows and simply has no reading.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { UsageWindow, UsageWindowKind } from '../../protocol.ts';
import type { AdapterOutput } from '../types.ts';
import { isPlainObject } from './plain-object.ts';

type Limits = Extract<AdapterOutput, { kind: 'limits' }>;

export const DEVIN_API_SERVER = 'https://server.codeium.com';
export const DEVIN_USAGE_PATH = '/exa.seat_management_pb.SeatManagementService/GetUserStatus';
// The read's own limit; the whole read stays inside limit-recheck's.
export const DEVIN_REQUEST_MS = 10_000;

// One `key = "value"` line of the flat credentials.toml. This is not a TOML
// reader: it covers the strings Devin writes (single or double quoted,
// comments and the ordinary escapes) without taking on a dependency.
function stringValue(line: string): { key: string; value: string } | undefined {
  let i = 0;
  const space = () => {
    while (line[i] === ' ' || line[i] === '\t') i += 1;
  };
  space();
  if (!line[i] || line[i] === '#' || line[i] === '[') return undefined;
  const keyStart = i;
  while (/[A-Za-z0-9_-]/.test(line[i] ?? '')) i += 1;
  const key = line.slice(keyStart, i);
  if (!key) return undefined;
  space();
  if (line[i] !== '=') return undefined;
  i += 1;
  space();
  const quote = line[i];
  if (quote !== '"' && quote !== "'") return undefined;
  i += 1;
  let value = '';
  let closed = false;
  while (i < line.length) {
    const ch = line[i];
    if (ch === quote) {
      closed = true;
      i += 1;
      break;
    }
    if (quote === '"' && ch === '\\') {
      i += 1;
      const esc = line[i];
      if (esc === undefined) break;
      if (esc === 'n') value += '\n';
      else if (esc === 't') value += '\t';
      else if (esc === 'r') value += '\r';
      else if (esc === 'b') value += '\b';
      else if (esc === 'f') value += '\f';
      else if (esc === '"' || esc === '\\' || esc === '/') value += esc;
      else if ((esc === 'u' || esc === 'U') && /^[0-9A-Fa-f]+$/.test(line.slice(i + 1, i + (esc === 'u' ? 5 : 9)))) {
        const digits = esc === 'u' ? 4 : 8;
        const code = Number.parseInt(line.slice(i + 1, i + 1 + digits), 16);
        value += String.fromCodePoint(code);
        i += digits;
      } else {
        // Not a TOML escape, but the file is only being read leniently.
        value += esc;
      }
      i += 1;
      continue;
    }
    value += ch;
    i += 1;
  }
  if (!closed) return undefined;
  const rest = line.slice(i).trim();
  if (rest && !rest.startsWith('#')) return undefined;
  return { key, value };
}

function parseCredentials(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const row = stringValue(line);
    if (row) out[row.key] = row.value;
  }
  return out;
}

// The server URL the credentials name, or Cognition's default. A custom one
// must be a plain https URL: anything else is rejected before the key is
// sent anywhere, and the error never includes the URL's userinfo.
function serverUrl(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value) return DEVIN_API_SERVER;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Devin credentials' api_server_url is not a valid URL");
  }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error("Devin credentials' api_server_url must be a credentialless https URL");
  return url.toString().replace(/\/+$/, '');
}

export type DevinCredentials = { key: string; server: string };

// The login's key and server from Devin's own credentials.toml. A file that
// isn't there, can't be read or has no windsurf_api_key is simply no login
// key; nothing in it is ever written down or sent anywhere but the usage
// service.
export function devinCredentials(env: NodeJS.ProcessEnv): DevinCredentials | undefined {
  // os.homedir only for the runner's own environment: a test's isolated env
  // without HOME must never end up reading the real user's credentials.toml.
  const home = env.HOME?.trim() || (env === process.env ? os.homedir() : undefined);
  const dataHome = env.XDG_DATA_HOME?.trim() || (home ? path.join(home, '.local', 'share') : undefined);
  if (!dataHome) return undefined;
  let text: string;
  try {
    text = fs.readFileSync(path.join(dataHome, 'devin', 'credentials.toml'), 'utf8');
  } catch {
    return undefined;
  }
  const parsed = parseCredentials(text);
  const key = parsed.windsurf_api_key?.trim();
  if (!key) return undefined;
  return { key, server: serverUrl(parsed.api_server_url) };
}

const clamp = (n: number) => Math.max(0, Math.min(100, n));

function num(v: unknown): number | undefined {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

function secondsIso(v: unknown): string | undefined {
  const n = num(v);
  return n !== undefined && n > 0 ? new Date(n * 1000).toISOString() : undefined;
}

function quotaWindow(
  planStatus: Record<string, unknown>,
  planInfo: Record<string, unknown>,
  o: { field: string; resetField: string; hideField: string; kind: UsageWindowKind; title: string; quota: boolean },
): UsageWindow | undefined {
  if (planInfo[o.hideField] === true) return undefined;
  const percent = num(planStatus[o.field] ?? planInfo[o.field]);
  const resetAtUnix = num(planStatus[o.resetField] ?? planInfo[o.resetField]);
  // Proto3 JSON leaves a zero number out. On a quota plan, a positive reset
  // for the window still says the quota exists, so its missing share left is
  // the zero proto3 didn't write. Without either, the account has no such
  // window (a non-quota enterprise plan, say).
  if (percent === undefined && !(o.quota && resetAtUnix !== undefined && resetAtUnix > 0)) return undefined;
  const window: UsageWindow = { kind: o.kind, title: o.title, remainingPercent: clamp(percent ?? 0) };
  const resetsAt = secondsIso(resetAtUnix);
  if (resetsAt) window.resetsAt = resetsAt;
  return window;
}

// The reading GetUserStatus's answer gives, or undefined when it names no
// daily or weekly quota. blocked is false when every window it did name has
// room, so a login a turn marked as out can pool again once Cognition says so.
export function devinLimits(body: unknown): Limits | undefined {
  if (!isPlainObject(body) || !isPlainObject(body.userStatus)) return undefined;
  const userStatus = body.userStatus;
  const planStatus = isPlainObject(userStatus.planStatus) ? userStatus.planStatus : {};
  const nestedPlan = isPlainObject(planStatus.planInfo) ? planStatus.planInfo : {};
  const topPlan = isPlainObject(body.planInfo) ? body.planInfo : {};
  const planInfo = { ...topPlan, ...nestedPlan };
  const quota = planInfo.billingStrategy === 'BILLING_STRATEGY_QUOTA';
  const windows: UsageWindow[] = [];
  for (const o of [
    { field: 'dailyQuotaRemainingPercent', resetField: 'dailyQuotaResetAtUnix', hideField: 'hideDailyQuota', kind: 'daily' as const, title: 'Daily' },
    { field: 'weeklyQuotaRemainingPercent', resetField: 'weeklyQuotaResetAtUnix', hideField: 'hideWeeklyQuota', kind: 'weekly' as const, title: 'Weekly' },
  ]) {
    const window = quotaWindow(planStatus, planInfo, { ...o, quota });
    if (window) windows.push(window);
  }
  if (!windows.length) return undefined;
  const planName = typeof planInfo.planName === 'string' ? planInfo.planName.trim() : '';
  const plan = planName ? (/^devin/i.test(planName) ? planName : `Devin ${planName}`) : 'Devin';
  const out: Limits = { kind: 'limits', windows, blocked: windows.some((w) => w.remainingPercent < 1), plan };
  const email = typeof userStatus.email === 'string' ? userStatus.email.trim() : '';
  if (email) out.email = email;
  return out;
}

export type DevinReadOptions = { dataDir?: string; env: NodeJS.ProcessEnv; fetch?: typeof fetch; timeoutMs?: number };

// The login's reading, or undefined with no key or no quota windows. Throws,
// with why for the log and never the key, when Cognition can't be read.
export async function readDevinUsage(o: DevinReadOptions): Promise<Limits | undefined> {
  const credentials = devinCredentials(o.env);
  if (!credentials) return undefined;
  const f = o.fetch ?? fetch;
  const res = await f(`${credentials.server}${DEVIN_USAGE_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'threadbear-runner' },
    body: JSON.stringify({
      metadata: { api_key: credentials.key, ide_name: 'devin-cli', ide_version: '1.0.0', extension_version: '1.0.0' },
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(o.timeoutMs ?? DEVIN_REQUEST_MS),
  });
  if (!res.ok) throw new Error(`Devin usage answered HTTP ${res.status}`);
  return devinLimits(await res.json());
}

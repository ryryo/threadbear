// OpenCode Go's subscription usage, read from OpenCode's usage service with
// the login's own key (src/adapters/acp/opencode-usage.ts). A pay-as-you-go or
// free key has no subscription reading: the service answers 403.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { OPENCODE_GO_USAGE_URL, opencodeGoApiKey, opencodeGoLimits, readOpencodeUsage } from '../../src/adapters/acp/opencode-usage.ts';
import { tmpDir } from '../helpers/tmp.ts';

const ROLLING_RESET = '2026-11-21T15:00:00.000Z';
const WEEKLY_RESET = '2026-11-23T00:00:00.000Z';
const MONTHLY_RESET = '2026-12-01T00:00:00.000Z';

const ANSWER = {
  usage: {
    rolling: { status: 'ok', percent: 30, resetsAt: ROLLING_RESET },
    weekly: { status: 'ok', percent: 60, resetsAt: WEEKLY_RESET },
    monthly: { status: 'ok', percent: 50, resetsAt: MONTHLY_RESET },
  },
};

function writeAuth(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

test("the key comes from OpenCode's auth.json first, in XDG_DATA_HOME or the home data folder", () => {
  const xdg = tmpDir('tb-opencode-xdg-');
  writeAuth(path.join(xdg, 'opencode', 'auth.json'), { 'opencode-go': { key: '  file-key\n' } });
  assert.equal(opencodeGoApiKey({ XDG_DATA_HOME: xdg, HOME: tmpDir(), OPENCODE_GO_API_KEY: 'env-key' }), 'file-key');

  const home = tmpDir('tb-opencode-home-');
  writeAuth(path.join(home, '.local', 'share', 'opencode', 'auth.json'), { 'opencode-go': { key: 'home-file-key' } });
  assert.equal(opencodeGoApiKey({ HOME: home }), 'home-file-key');
});

test('with no auth.json key the environment is the fallback; no key anywhere is no key', () => {
  const xdg = tmpDir('tb-opencode-key-');
  assert.equal(opencodeGoApiKey({ XDG_DATA_HOME: xdg, OPENCODE_GO_API_KEY: ' env-key ' }), 'env-key');

  writeAuth(path.join(xdg, 'opencode', 'auth.json'), { opencode: { key: 'another-provider' } });
  assert.equal(opencodeGoApiKey({ XDG_DATA_HOME: xdg, OPENCODE_GO_API_KEY: 'env-key' }), 'env-key');
  assert.equal(opencodeGoApiKey({ XDG_DATA_HOME: xdg }), undefined);

  writeAuth(path.join(xdg, 'opencode', 'auth.json'), { 'opencode-go': { key: '   ' } });
  assert.equal(opencodeGoApiKey({ XDG_DATA_HOME: xdg }), undefined);

  fs.writeFileSync(path.join(xdg, 'opencode', 'auth.json'), 'not json');
  assert.equal(opencodeGoApiKey({ XDG_DATA_HOME: xdg }), undefined);

  // An isolated env without HOME or XDG_DATA_HOME never looks in the real home.
  assert.equal(opencodeGoApiKey({}), undefined);
});

test('the rolling, weekly and monthly meters read as 5-hour, weekly and monthly windows', () => {
  assert.deepEqual(opencodeGoLimits(ANSWER), {
    kind: 'limits',
    windows: [
      { kind: 'five_hour', title: '5-hour', remainingPercent: 70, resetsAt: ROLLING_RESET },
      { kind: 'weekly', title: 'Weekly', remainingPercent: 40, resetsAt: WEEKLY_RESET },
      { kind: 'monthly', title: 'Monthly', remainingPercent: 50, resetsAt: MONTHLY_RESET },
    ],
    blocked: false,
    plan: 'OpenCode Go',
  });
});

test('shares used outside 0..100 clamp into shares left inside it, and bad reset times are left out', () => {
  const l = opencodeGoLimits({
    usage: {
      rolling: { status: 'ok', percent: -20, resetsAt: 'not a date' },
      weekly: { status: 'ok', percent: 130, resetsAt: '' },
      monthly: { status: 'ok', percent: 50, resetsAt: MONTHLY_RESET },
    },
  });
  assert.deepEqual(l?.windows, [
    { kind: 'five_hour', title: '5-hour', remainingPercent: 100 },
    { kind: 'weekly', title: 'Weekly', remainingPercent: 0 },
    { kind: 'monthly', title: 'Monthly', remainingPercent: 50, resetsAt: MONTHLY_RESET },
  ]);
  assert.equal(l?.blocked, true, 'the weekly meter at 0% left blocks');
});

test('any rate-limited meter blocks, monthly included; every meter ok with room does not', () => {
  const monthly = opencodeGoLimits({
    usage: {
      rolling: { status: 'ok', percent: 10 },
      weekly: { status: 'ok', percent: 20 },
      monthly: { status: 'rate-limited', percent: 50 },
    },
  });
  assert.equal(monthly?.blocked, true);

  const ok = opencodeGoLimits({ usage: { rolling: { status: 'ok', percent: 10 }, weekly: { status: 'ok', percent: 20 }, monthly: { status: 'ok', percent: 30 } } });
  assert.equal(ok?.blocked, false);
});

test('meters without a numeric share used are skipped; none at all is no reading', () => {
  const l = opencodeGoLimits({ usage: { rolling: { status: 'ok', percent: '30' }, weekly: { status: 'ok', percent: 20 } } });
  assert.deepEqual(l?.windows, [{ kind: 'weekly', title: 'Weekly', remainingPercent: 80 }]);
  assert.equal(opencodeGoLimits({ usage: {} }), undefined);
  assert.equal(opencodeGoLimits({}), undefined);
  assert.equal(opencodeGoLimits(null), undefined);
});

type Call = { url: string; method: string; headers: Headers };
function fakeFetch(answer: { status?: number; body?: unknown; raw?: string }, calls: Call[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', headers: new Headers(init?.headers) });
    return new Response(answer.raw ?? JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200 });
  }) as typeof fetch;
}

test('a read asks OpenCode Go with the key as a bearer token and reads the answer', async () => {
  const calls: Call[] = [];
  const l = await readOpencodeUsage({ env: { XDG_DATA_HOME: tmpDir(), OPENCODE_GO_API_KEY: 'the-key' }, fetch: fakeFetch({ body: ANSWER }, calls) });
  assert.equal(l?.plan, 'OpenCode Go');
  assert.equal(l?.windows.length, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, OPENCODE_GO_USAGE_URL);
  assert.equal(calls[0]?.method, 'GET');
  assert.equal(calls[0]?.headers.get('authorization'), 'Bearer the-key');
  assert.equal(calls[0]?.headers.get('accept'), 'application/json');
  assert.equal(calls[0]?.headers.get('user-agent'), 'threadbear-runner');
});

test('no key sends nothing and is no reading', async () => {
  const calls: Call[] = [];
  assert.equal(await readOpencodeUsage({ env: { XDG_DATA_HOME: tmpDir() }, fetch: fakeFetch({ body: ANSWER }, calls) }), undefined);
  assert.deepEqual(calls, []);
});

test('a 403 entitlement answer is quietly no subscription reading', async () => {
  const calls: Call[] = [];
  const f = fakeFetch({ status: 403, body: { error: { type: 'EntitlementError', message: 'no active subscription' } } }, calls);
  assert.equal(await readOpencodeUsage({ env: { XDG_DATA_HOME: tmpDir(), OPENCODE_GO_API_KEY: 'k' }, fetch: f }), undefined);
  assert.equal(calls.length, 1);
});

test('a refused key, a service error, malformed JSON or an answer with no windows throws', async () => {
  const env = { XDG_DATA_HOME: tmpDir(), OPENCODE_GO_API_KEY: 'k' };
  await assert.rejects(readOpencodeUsage({ env, fetch: fakeFetch({ status: 401, body: {} }, []) }), /HTTP 401/);
  await assert.rejects(readOpencodeUsage({ env, fetch: fakeFetch({ status: 500, body: {} }, []) }), /HTTP 500/);
  await assert.rejects(readOpencodeUsage({ env, fetch: fakeFetch({ raw: 'not json' }, []) }));
  await assert.rejects(readOpencodeUsage({ env, fetch: fakeFetch({ body: { usage: {} } }, []) }), /no windows/);
});

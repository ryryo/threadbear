// Devin's plan usage, read from Cognition's seat management service with the
// Devin CLI login's own windsurf_api_key (src/adapters/acp/devin-usage.ts).
// The key is only ever a means to ask GetUserStatus: tests use dummy ones,
// and errors must never carry one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DEVIN_API_SERVER, DEVIN_USAGE_PATH, devinCredentials, devinLimits, readDevinUsage } from '../../src/adapters/acp/devin-usage.ts';
import { tmpDir } from '../helpers/tmp.ts';

const DAILY_RESET = new Date(1796371200 * 1000).toISOString();
const WEEKLY_RESET = new Date(1796544000 * 1000).toISOString();

const ANSWER = {
  userStatus: {
    email: 'user@example.com',
    planStatus: {
      planInfo: {
        teamsTier: 'TEAMS_TIER_DEVIN_PRO',
        planName: 'Pro',
        isDevin: true,
        billingStrategy: 'BILLING_STRATEGY_QUOTA',
        hideDailyQuota: false,
        hideWeeklyQuota: false,
      },
      dailyQuotaRemainingPercent: 100,
      weeklyQuotaRemainingPercent: 92,
      dailyQuotaResetAtUnix: '1796371200',
      weeklyQuotaResetAtUnix: 1796544000,
    },
  },
};

function writeCredentials(dataHome: string, text: string): void {
  const file = path.join(dataHome, 'devin', 'credentials.toml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test("the key comes from Devin's credentials.toml, in XDG_DATA_HOME or the home data folder", () => {
  const xdg = tmpDir('tb-devin-xdg-');
  writeCredentials(xdg, `# Devin's own login\nwindsurf_api_key = " file-key "  # trailing comment\napi_server_url = 'https://devin.example.test/api/'\n`);
  assert.deepEqual(devinCredentials({ XDG_DATA_HOME: xdg, HOME: tmpDir() }), { key: 'file-key', server: 'https://devin.example.test/api' });

  const home = tmpDir('tb-devin-home-');
  writeCredentials(path.join(home, '.local', 'share'), 'windsurf_api_key = "home-file-key"\n');
  assert.deepEqual(devinCredentials({ HOME: home }), { key: 'home-file-key', server: DEVIN_API_SERVER });
});

test('credentials.toml strings read with comments, whitespace, quotes and basic escapes', () => {
  const xdg = tmpDir('tb-devin-toml-');
  writeCredentials(xdg, '  windsurf_api_key\t=\t"a\\"b\\\\c#d" # a comment\napi_server_url = "https://devin.example.test/#hash-in-string"\n');
  assert.equal(devinCredentials({ XDG_DATA_HOME: xdg })?.key, 'a"b\\c#d');
  assert.equal(devinCredentials({ XDG_DATA_HOME: xdg })?.server, 'https://devin.example.test/#hash-in-string');
});

test('a missing file, no windsurf key or malformed lines are no key; an isolated env never reads the real home', () => {
  const xdg = tmpDir('tb-devin-none-');
  assert.equal(devinCredentials({ XDG_DATA_HOME: xdg }), undefined);

  writeCredentials(xdg, 'other_key = "other"\nwindsurf_api_key = "   "\n');
  assert.equal(devinCredentials({ XDG_DATA_HOME: xdg }), undefined);

  writeCredentials(xdg, 'not toml at all\nwindsurf_api_key = no-quotes\n');
  assert.equal(devinCredentials({ XDG_DATA_HOME: xdg }), undefined);

  assert.equal(devinCredentials({}), undefined);
});

test('a custom server must be a credentialless https URL, rejected before anything is sent', async () => {
  for (const server of ['http://devin.example.test', 'not a url', 'https://user:pass@devin.example.test']) {
    const xdg = tmpDir('tb-devin-bad-url-');
    writeCredentials(xdg, `windsurf_api_key = "secret-key"\napi_server_url = "${server}"\n`);
    assert.throws(() => devinCredentials({ XDG_DATA_HOME: xdg }), /api_server_url/);
    const calls: Call[] = [];
    await assert.rejects(readDevinUsage({ env: { XDG_DATA_HOME: xdg }, fetch: fakeFetch({ body: ANSWER }, calls) }), /api_server_url/);
    assert.deepEqual(calls, []);
  }
});

test('daily and weekly remaining percentages read as windows, with reset times, plan and email', () => {
  assert.deepEqual(devinLimits(ANSWER), {
    kind: 'limits',
    windows: [
      { kind: 'daily', title: 'Daily', remainingPercent: 100, resetsAt: DAILY_RESET },
      { kind: 'weekly', title: 'Weekly', remainingPercent: 92, resetsAt: WEEKLY_RESET },
    ],
    blocked: false,
    plan: 'Devin Pro',
    email: 'user@example.com',
  });
});

test('top-level planInfo fills in, Devin-prefixed plans are not doubled, and empty email is left out', () => {
  const answer = {
    planInfo: { planName: 'devin Teams' },
    userStatus: {
      email: '   ',
      planStatus: { dailyQuotaRemainingPercent: 55, weeklyQuotaRemainingPercent: 45 },
    },
  };
  const l = devinLimits(answer);
  assert.equal(l?.plan, 'devin Teams');
  assert.equal(l?.email, undefined);
  assert.deepEqual(l?.windows.map((w) => [w.kind, w.remainingPercent]), [
    ['daily', 55],
    ['weekly', 45],
  ]);

  assert.equal(devinLimits({ userStatus: { planStatus: { planInfo: {}, dailyQuotaRemainingPercent: 10 } } })?.plan, 'Devin');
});

test('hidden quotas are omitted; no remaining windows is no reading rather than an error', () => {
  const hiddenDaily = devinLimits({
    userStatus: {
      planStatus: {
        planInfo: { billingStrategy: 'BILLING_STRATEGY_QUOTA', hideDailyQuota: true, hideWeeklyQuota: false },
        dailyQuotaRemainingPercent: 0,
        weeklyQuotaRemainingPercent: 80,
      },
    },
  });
  assert.deepEqual(hiddenDaily?.windows, [{ kind: 'weekly', title: 'Weekly', remainingPercent: 80 }]);

  assert.equal(
    devinLimits({
      userStatus: { planStatus: { planInfo: { billingStrategy: 'BILLING_STRATEGY_QUOTA', hideDailyQuota: true, hideWeeklyQuota: true }, dailyQuotaRemainingPercent: 10, weeklyQuotaRemainingPercent: 20 } },
    }),
    undefined,
  );
  assert.equal(devinLimits({ userStatus: { planStatus: { planInfo: { billingStrategy: 'BILLING_STRATEGY_ACU' } } } }), undefined);
  assert.equal(devinLimits({}), undefined);
  assert.equal(devinLimits(null), undefined);
});

test("proto3's omitted zero reads as 0% only when a quota plan names that window's reset", () => {
  const l = devinLimits({
    userStatus: {
      planStatus: {
        planInfo: { billingStrategy: 'BILLING_STRATEGY_QUOTA' },
        dailyQuotaResetAtUnix: '1796371200',
        weeklyQuotaRemainingPercent: 80,
      },
    },
  });
  assert.deepEqual(l?.windows, [
    { kind: 'daily', title: 'Daily', remainingPercent: 0, resetsAt: DAILY_RESET },
    { kind: 'weekly', title: 'Weekly', remainingPercent: 80 },
  ]);
  assert.equal(l?.blocked, true);

  const nonQuota = devinLimits({ userStatus: { planStatus: { planInfo: { billingStrategy: 'BILLING_STRATEGY_ACU' }, dailyQuotaResetAtUnix: '1796371200' } } });
  assert.equal(nonQuota, undefined);
});

test('shares left clamp into 0..100, and bad reset times are left out', () => {
  const l = devinLimits({
    userStatus: {
      planStatus: {
        dailyQuotaRemainingPercent: 130,
        dailyQuotaResetAtUnix: 'not a number',
        weeklyQuotaRemainingPercent: -20,
        weeklyQuotaResetAtUnix: -1,
      },
    },
  });
  assert.deepEqual(l?.windows, [
    { kind: 'daily', title: 'Daily', remainingPercent: 100 },
    { kind: 'weekly', title: 'Weekly', remainingPercent: 0 },
  ]);
  assert.equal(l?.blocked, true);
});

type Call = { url: string; method: string; headers: Headers; body: string };
function fakeFetch(answer: { status?: number; body?: unknown; raw?: string }, calls: Call[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', headers: new Headers(init?.headers), body: String(init?.body ?? '') });
    return new Response(answer.raw ?? JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200 });
  }) as typeof fetch;
}

test('a read posts the key in GetUserStatus metadata and never in a header or URL', async () => {
  const xdg = tmpDir('tb-devin-read-');
  writeCredentials(xdg, 'windsurf_api_key = "the-key"\n');
  const calls: Call[] = [];
  const l = await readDevinUsage({ env: { XDG_DATA_HOME: xdg }, fetch: fakeFetch({ body: ANSWER }, calls) });
  assert.equal(l?.plan, 'Devin Pro');
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `${DEVIN_API_SERVER}${DEVIN_USAGE_PATH}`);
  assert.equal(calls[0]?.method, 'POST');
  assert.equal(calls[0]?.headers.get('content-type'), 'application/json');
  assert.equal(calls[0]?.headers.get('accept'), 'application/json');
  assert.equal(calls[0]?.headers.get('user-agent'), 'threadbear-runner');
  assert.equal(calls[0]?.headers.get('authorization'), null);
  assert.deepEqual(JSON.parse(calls[0]!.body), {
    metadata: { api_key: 'the-key', ide_name: 'devin-cli', ide_version: '1.0.0', extension_version: '1.0.0' },
  });
});

test('no key sends nothing and is no reading', async () => {
  const calls: Call[] = [];
  assert.equal(await readDevinUsage({ env: { XDG_DATA_HOME: tmpDir() }, fetch: fakeFetch({ body: ANSWER }, calls) }), undefined);
  assert.deepEqual(calls, []);
});

test('a non-quota answer is no reading; service errors and malformed JSON throw without the key', async () => {
  const xdg = tmpDir('tb-devin-errors-');
  writeCredentials(xdg, 'windsurf_api_key = "secret-key"\n');
  const env = { XDG_DATA_HOME: xdg };
  assert.equal(await readDevinUsage({ env, fetch: fakeFetch({ body: { userStatus: { planStatus: {} } } }, []) }), undefined);

  const denied = await readDevinUsage({ env, fetch: fakeFetch({ status: 401, body: { error: 'secret-key' } }, []) }).then(
    () => undefined,
    (e) => e,
  );
  assert.match(String(denied), /Devin usage answered HTTP 401/);
  assert.doesNotMatch(String(denied), /secret-key/);
  await assert.rejects(readDevinUsage({ env, fetch: fakeFetch({ status: 500, body: {} }, []) }), /HTTP 500/);
  await assert.rejects(readDevinUsage({ env, fetch: fakeFetch({ raw: 'not json' }, []) }));
});

// Shared Convex command-lifecycle backend harness for the backend's own
// lifecycle tests and the Bot device-command tests.
import { call, load, memoryBackend, THREAD_BASICS } from './convex-memory.ts';

export const OWNER_KEY = 'owner-key';
export const MINI_KEY = 'tbr_mac-mini';
export const CLOUD_KEY = 'tbr_cloud';
export const MINI = 'cb921b2447ea';
export const CLOUD = 'befe8df8975c';
export const PHONE_TOKEN = 'phone-token';
export const COMMAND_ATTEMPT = '3b241101-e2bb-4255-8caf-4136c566a962';

export const { sha256 } = load('lib') as { sha256: (s: string) => Promise<string> };
export const sync = load('sync');
export const phone = load('phone');

export async function setupCommandBackend() {
  process.env.RUNNER_KEY = OWNER_KEY;
  delete process.env.RUNNER_KEY_NEXT;
  const b = memoryBackend();
  await b.ctx.db.insert('runnerKeys', { runnerId: MINI, keyHash: await sha256(MINI_KEY), name: 'mac-mini', createdAt: 1 });
  await b.ctx.db.insert('runnerKeys', { runnerId: CLOUD, keyHash: await sha256(CLOUD_KEY), name: 'cloud', createdAt: 1 });
  for (const runnerId of [MINI, CLOUD]) await b.ctx.db.insert('runners', { runnerId, name: runnerId, version: 'v', startedAt: 'x', draining: false, threadCount: 1, lastSeenAt: Date.now() });
  await b.ctx.db.insert('tokens', { hash: await sha256(PHONE_TOKEN), name: 'iphone', kind: 'phone', expiresAt: Date.now() + 1e9, createdAt: Date.now() });
  await call(b.ctx, sync.upsertThreads, { key: MINI_KEY, threads: [{ ...THREAD_BASICS, threadId: 'B', runnerId: MINI, title: 'T', view: 'inbox', needsYou: false }] });
  const send = async (text = 'hello') => (await call(b.ctx, phone.send, { token: PHONE_TOKEN, threadId: 'B', text })) as string;
  const row = (id: string) => b.rows('commands').find((r) => r._id === id)!;
  const seen = async (id: string) => call(b.ctx, phone.command, { token: PHONE_TOKEN, commandId: id });
  return { ...b, send, row, seen };
}

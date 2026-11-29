import type { Doc, Id } from './_generated/dataModel';
import type { MutationCtx, QueryCtx } from './_generated/server';
import { botRunner, botWorkspaceOwner } from './botWorkspaceAuthority';
import { checkPhoneToken } from './lib';
import { scrubDoc } from './redaction';
import { docBytes } from './runnerAccess';
import { historyUuid, validHistoryPage, type HistoryLocator, type HistoryPage } from './pairedGroupHistoryValues';

const READ_TTL = 15_000;
const CURSOR_TTL = 120_000;
const REVOCATION_TTL = 120_000;
const PENDING_PER_RUNNER = 16;
const TICKETS_PER_PAIRING = 48;
const unavailable = { state: 'unavailable' } as const;
type Ticket = Doc<'pairedGroupHistoryTickets'>;
type TicketId = Id<'pairedGroupHistoryTickets'>;
type ReadCtx = Pick<QueryCtx, 'db'>;
type PhoneRead = { token: string; locator: HistoryLocator };
type PhoneTicket = PhoneRead & { id: TicketId };
type OwnerProcess = { runnerId: string; startedAt: string; generation: string };
type Finish = { state: 'invalid-cursor' | 'try-again' | 'unavailable' } | { state: 'ready'; page: HistoryPage };

function sameLocator(a: HistoryLocator, b: HistoryLocator) {
  return a.runnerId === b.runnerId && a.workspaceId === b.workspaceId && a.epoch === b.epoch && a.groupId === b.groupId;
}

function sameProcess(a: OwnerProcess, b: OwnerProcess) {
  return a.runnerId === b.runnerId && a.startedAt === b.startedAt && a.generation === b.generation;
}

async function currentLease(ctx: ReadCtx, locator: HistoryLocator, now: number) {
  const { runnerId, workspaceId, epoch, groupId } = locator;
  const lease = await ctx.db.query('pairedGroupHistoryLeases').withIndex('by_workspace', q => q.eq('workspaceId', workspaceId)).unique();
  if (!lease || lease.runnerId !== runnerId || lease.epoch !== epoch || lease.expiresAt <= now) return null;
  const owner = await botWorkspaceOwner(ctx, workspaceId);
  if (!owner || owner.ownerRunnerId !== runnerId || owner.epoch !== epoch || owner.transfer?.state === 'staged') return null;
  const runner = await botRunner(ctx, runnerId);
  if (!runner || runner.draining || runner.box || runner.startedAt !== lease.startedAt) return null;
  const mirror = await ctx.db.query('botWorkspaces').withIndex('by_runnerId', q => q.eq('runnerId', runnerId)).unique();
  if (mirror?.workspace.workspaceId !== workspaceId || mirror.workspace.ownerRunnerId !== runnerId ||
      mirror.workspace.epoch !== epoch || mirror.workspace.groups.filter(group => group.id === groupId).length !== 1) return null;
  const revoked = await historyRevocation(ctx, lease, workspaceId, epoch);
  if (revoked && revoked.expiresAt > now) return null;
  return lease;
}

async function liveTicket(ctx: ReadCtx, row: Ticket, now: number) {
  if (row.expiresAt <= now) return false;
  const lease = await currentLease(ctx, row.locator, now);
  if (!lease || !sameProcess(row.process, lease)) return false;
  const pairing = await ctx.db.get('tokens', row.pairing);
  return Boolean(pairing && pairing.revokedAt === undefined && pairing.expiresAt > now);
}

async function phoneTicket(ctx: QueryCtx | MutationCtx, { token, locator, id }: PhoneTicket) {
  const { id: pairing } = await checkPhoneToken(ctx, token);
  const row = await ctx.db.get('pairedGroupHistoryTickets', id);
  return row?.pairing === pairing && sameLocator(row.locator, locator) ? row : null;
}

// This storage layer has no public endpoints or lease issuer. The owning Runner
// transport must bind every call to runner auth and revoke before narrowing access.
export async function historyReadAuthority(ctx: QueryCtx, { token, locator }: PhoneRead) {
  const pairing = await checkPhoneToken(ctx, token);
  const now = Date.now();
  if (pairing.expiresAt <= now) return unavailable;
  const lease = await currentLease(ctx, locator, now);
  return lease ? { state: 'available', generation: lease.generation, expiresAt: Math.min(lease.expiresAt, pairing.expiresAt) } as const : unavailable;
}

export async function requestHistoryPage(ctx: MutationCtx, { token, locator, generation, requestId, cursor }: PhoneRead & {
  generation: string; requestId: string; cursor?: TicketId;
}) {
  const pairing = await checkPhoneToken(ctx, token);
  const now = Date.now();
  if (pairing.expiresAt <= now || !historyUuid.test(requestId) || !historyUuid.test(locator.groupId) ||
      !Number.isSafeInteger(locator.epoch) || locator.epoch < 1) return unavailable;
  const lease = await currentLease(ctx, locator, now);
  if (!lease || lease.generation !== generation) return unavailable;
  const { runnerId, startedAt } = lease;
  const process = { runnerId, startedAt, generation };
  const prior = await ctx.db.query('pairedGroupHistoryTickets').withIndex('by_request', q => q.eq('pairing', pairing.id).eq('requestId', requestId)).unique();
  if (prior) {
    return prior.expiresAt > now && sameLocator(locator, prior.locator) && sameProcess(prior.process, process) &&
      prior.from === cursor && prior.result !== 'consumed' && prior.result !== 'cancelled'
      ? { state: 'pending' as const, id: prior._id } : unavailable;
  }
  const count = await ctx.db.query('pairedGroupHistoryTickets').withIndex('by_pairing_expiry',
    q => q.eq('pairing', pairing.id).gt('expiresAt', now)).take(TICKETS_PER_PAIRING);
  if (count.length >= TICKETS_PER_PAIRING) return { state: 'try-again' } as const;
  const pending = await ctx.db.query('pairedGroupHistoryTickets').withIndex('by_runner_active',
    q => q.eq('runnerId', runnerId).eq('active', true).gt('expiresAt', now)).take(PENDING_PER_RUNNER);
  if (pending.length >= PENDING_PER_RUNNER) return { state: 'try-again' } as const;
  const from = cursor && await ctx.db.get('pairedGroupHistoryTickets', cursor);
  if (cursor && (!from || from.pairing !== pairing.id || !sameProcess(from.process, process) ||
      !sameLocator(from.locator, locator) || from.result !== 'consumed' || from.expiresAt <= now || !from.next)) {
    return { state: 'invalid-cursor' } as const;
  }
  const id = await ctx.db.insert('pairedGroupHistoryTickets', {
    runnerId, pairing: pairing.id, requestId, locator, process, active: true,
    expiresAt: Math.min(now + READ_TTL, lease.expiresAt, pairing.expiresAt),
    ...(from ? { from: from._id, boundary: from.next } : {}),
  });
  return { state: 'pending' as const, id };
}

export async function pendingHistoryPages(ctx: QueryCtx, owner: OwnerProcess) {
  const now = Date.now();
  const rows = await ctx.db.query('pairedGroupHistoryTickets').withIndex('by_runner_active',
    q => q.eq('runnerId', owner.runnerId).eq('active', true).gt('expiresAt', now)).take(PENDING_PER_RUNNER);
  const items = await Promise.all(rows.map(async row =>
    !row.attempt && sameProcess(owner, row.process) && await liveTicket(ctx, row, now)
      ? { id: row._id, locator: row.locator, ...(row.boundary && { cursor: row.boundary }) } : null));
  return items.filter(item => item !== null);
}

export async function takeHistoryPage(ctx: MutationCtx, owner: OwnerProcess, id: TicketId, attempt: string) {
  const row = await ctx.db.get('pairedGroupHistoryTickets', id);
  if (!row?.active || row.result !== undefined || !historyUuid.test(attempt) || !sameProcess(row.process, owner) ||
      (row.attempt !== undefined && row.attempt !== attempt) || !await liveTicket(ctx, row, Date.now())) return false;
  if (!row.attempt) await ctx.db.patch('pairedGroupHistoryTickets', id, { attempt });
  return true;
}

export async function finishHistoryPage(ctx: MutationCtx, owner: OwnerProcess, id: TicketId, attempt: string, finish: Finish) {
  const row = await ctx.db.get('pairedGroupHistoryTickets', id);
  if (!row?.active || row.result !== undefined || !row.attempt || row.attempt !== attempt || !sameProcess(row.process, owner) ||
      !await liveTicket(ctx, row, Date.now())) return false;
  if (finish.state === 'ready' && !validHistoryPage(finish.page, row.locator.groupId, row.boundary)) return false;
  const page = finish.state === 'ready' ? scrubHistoryPage(finish.page) : undefined;
  if (page && (!validHistoryPage(page, row.locator.groupId, row.boundary) ||
      docBytes({ state: 'ready', page, older: row._id }) > 64 * 1024)) return false;
  await ctx.db.patch('pairedGroupHistoryTickets', id, {
    result: finish.state, active: finish.state === 'ready', ...(page && { page }),
  });
  return true;
}

function scrubHistoryPage(page: HistoryPage): HistoryPage {
  const safe = scrubDoc(page);
  // The general scrubber keeps role tags intact. A Group roster role is free text.
  const members = safe.info.members.map(member => ({ ...member, role: scrubDoc({ text: member.role }).text }));
  return { ...safe, info: { ...safe.info, members } };
}

export async function historyPageState(ctx: QueryCtx, input: PhoneTicket) {
  const row = await phoneTicket(ctx, input);
  if (!row || row.result === 'consumed' || row.result === 'cancelled' || !await liveTicket(ctx, row, Date.now())) return unavailable;
  return { state: row.result ?? 'pending' } as const;
}

export async function consumeHistoryPage(ctx: MutationCtx, input: PhoneTicket) {
  const row = await phoneTicket(ctx, input);
  if (!row) return unavailable;
  const now = Date.now();
  if (!await liveTicket(ctx, row, now)) {
    await ctx.db.delete('pairedGroupHistoryTickets', row._id);
    return unavailable;
  }
  if (row.result === 'consumed' || row.result === 'cancelled') return unavailable;
  if (row.result !== 'ready') return { state: row.result ?? 'pending' } as const;
  if (!row.page || !validHistoryPage(row.page, row.locator.groupId, row.boundary)) {
    await ctx.db.delete('pairedGroupHistoryTickets', row._id);
    return { state: 'try-again' } as const;
  }
  const { older, ...page } = row.page;
  await ctx.db.patch('pairedGroupHistoryTickets', row._id, {
    page: undefined, active: false, result: 'consumed', ...(older && { next: older, expiresAt: now + CURSOR_TTL }),
  });
  return { state: 'ready', page, ...(older && { older: row._id }) } as const;
}

export async function cancelHistoryPage(ctx: MutationCtx, input: PhoneTicket) {
  const row = await phoneTicket(ctx, input);
  if (!row || row.result === 'consumed') return false;
  if (row.result !== 'cancelled') await ctx.db.patch('pairedGroupHistoryTickets', row._id, {
    active: false, result: 'cancelled', page: undefined, expiresAt: Date.now() + CURSOR_TTL,
  });
  return true;
}

export async function retireHistoryLease(ctx: MutationCtx, workspaceId: string) {
  const lease = await ctx.db.query('pairedGroupHistoryLeases').withIndex('by_workspace', q => q.eq('workspaceId', workspaceId)).unique();
  if (lease) await retireLease(ctx, lease);
}

export async function retireRunnerHistoryLease(ctx: MutationCtx, runnerId: string) {
  const lease = await ctx.db.query('pairedGroupHistoryLeases').withIndex('by_runner', q => q.eq('runnerId', runnerId)).unique();
  if (lease) await retireLease(ctx, lease);
}

export async function revokeHistoryLease(ctx: MutationCtx, owner: OwnerProcess, workspaceId: string, epoch: number) {
  const lease = await ctx.db.query('pairedGroupHistoryLeases').withIndex('by_workspace', q => q.eq('workspaceId', workspaceId)).unique();
  if (lease?.epoch === epoch && sameProcess(lease, owner)) {
    await retireLease(ctx, lease);
    return true;
  }
  const recorded = await historyRevocation(ctx, owner, workspaceId, epoch);
  return !!recorded && recorded.expiresAt > Date.now();
}

function historyRevocation(ctx: ReadCtx, { runnerId, startedAt, generation }: OwnerProcess, workspaceId: string, epoch: number) {
  return ctx.db.query('pairedGroupHistoryRevocations').withIndex('by_grant', q => q.eq('workspaceId', workspaceId)
    .eq('epoch', epoch).eq('runnerId', runnerId).eq('startedAt', startedAt).eq('generation', generation)).unique();
}

async function retireLease(ctx: MutationCtx, lease: Doc<'pairedGroupHistoryLeases'>) {
  const now = Date.now();
  const { workspaceId, epoch, runnerId, startedAt, generation } = lease;
  const receipt = await historyRevocation(ctx, lease, workspaceId, epoch);
  const expiresAt = Math.max(now, lease.expiresAt) + REVOCATION_TTL;
  if (!receipt) {
    await ctx.db.insert('pairedGroupHistoryRevocations', { workspaceId, epoch, runnerId, startedAt, generation, expiresAt });
  } else if (receipt.expiresAt < expiresAt) {
    await ctx.db.patch('pairedGroupHistoryRevocations', receipt._id, { expiresAt });
  }
  await ctx.db.delete('pairedGroupHistoryLeases', lease._id);
  const active = await ctx.db.query('pairedGroupHistoryTickets').withIndex('by_runner_active',
    q => q.eq('runnerId', runnerId).eq('active', true).gt('expiresAt', now)).take(PENDING_PER_RUNNER);
  for (const row of active) {
    if (row.locator.workspaceId === lease.workspaceId && row.locator.epoch === lease.epoch && sameProcess(row.process, lease)) {
      await ctx.db.delete('pairedGroupHistoryTickets', row._id);
    }
  }
}

export async function expireHistoryTickets(ctx: MutationCtx) {
  const now = Date.now();
  const expired = await ctx.db.query('pairedGroupHistoryTickets').withIndex('by_expiry', q => q.lte('expiresAt', now)).take(64);
  const receipts = await ctx.db.query('pairedGroupHistoryRevocations').withIndex('by_expiry', q => q.lte('expiresAt', now)).take(64);
  for (const row of expired) await ctx.db.delete('pairedGroupHistoryTickets', row._id);
  for (const receipt of receipts) await ctx.db.delete('pairedGroupHistoryRevocations', receipt._id);
  return expired.length === 64 || receipts.length === 64;
}

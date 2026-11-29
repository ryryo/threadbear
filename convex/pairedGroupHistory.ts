import { v } from 'convex/values';
import { mutation, query, type MutationCtx, type QueryCtx } from './_generated/server';
import { requireBotRunnerProcess } from './botWorkspaceAuthority';
import { runnerAuth } from './lib';
import {
  cancelHistoryPage, consumeHistoryPage, finishHistoryPage, historyPageState, historyReadAuthority, pendingHistoryPages,
  requestHistoryPage, revokeHistoryLease, takeHistoryPage,
} from './pairedGroupHistoryStore';
import { historyCursor, historyLocator, historyPage } from './pairedGroupHistoryValues';

const ticket = v.id('pairedGroupHistoryTickets');
const phone = { token: v.string(), locator: historyLocator };
const phoneTicket = { ...phone, id: ticket };
const owner = { key: v.string(), runnerId: v.string(), startedAt: v.string(), generation: v.string() };
const attempt = { ...owner, id: ticket, attempt: v.string() };
const failure = v.union(v.literal('unavailable'), v.literal('try-again'), v.literal('invalid-cursor'));
const statusValue = v.object({ state: v.union(v.literal('pending'), v.literal('ready'), failure) });

async function authorizeRunner(ctx: QueryCtx | MutationCtx, action: string,
  { key, runnerId, startedAt }: { key: string; runnerId: string; startedAt: string },
) {
  await requireBotRunnerProcess(ctx, await runnerAuth(ctx, key, action), runnerId, startedAt);
}

// There is no lease publisher until the Runner's local visibility change paths
// revoke synchronously with the server. Old phone and Runner APIs stay separate.
export const authority = query({
  args: phone,
  returns: v.union(v.object({ state: v.literal('unavailable') }),
    v.object({ state: v.literal('available'), generation: v.string(), expiresAt: v.number() })),
  handler: historyReadAuthority,
});

export const request = mutation({
  args: { ...phone, generation: v.string(), requestId: v.string(), cursor: v.optional(ticket) },
  returns: v.union(v.object({ state: v.literal('pending'), id: ticket }), v.object({ state: failure })),
  handler: requestHistoryPage,
});

export const status = query({
  args: phoneTicket,
  returns: statusValue,
  handler: historyPageState,
});

export const consume = mutation({
  args: phoneTicket,
  returns: v.union(v.object({ state: v.union(v.literal('pending'), failure) }),
    v.object({ state: v.literal('ready'), page: historyPage.omit('older'), older: v.optional(ticket) })),
  handler: consumeHistoryPage,
});

export const cancel = mutation({
  args: phoneTicket,
  returns: v.boolean(),
  handler: cancelHistoryPage,
});

export const pending = query({
  args: owner,
  returns: v.array(v.object({ id: ticket, locator: historyLocator, cursor: v.optional(historyCursor) })),
  handler: async (ctx, args) => {
    await authorizeRunner(ctx, 'pendingPairedGroupHistory', args);
    return pendingHistoryPages(ctx, args);
  },
});

export const take = mutation({
  args: attempt,
  returns: v.boolean(),
  handler: async (ctx, args) => {
    await authorizeRunner(ctx, 'takePairedGroupHistory', args);
    return takeHistoryPage(ctx, args, args.id, args.attempt);
  },
});

export const finish = mutation({
  args: { ...attempt, result: v.union(v.object({ state: failure }), v.object({ state: v.literal('ready'), page: historyPage })) },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    await authorizeRunner(ctx, 'finishPairedGroupHistory', args);
    return finishHistoryPage(ctx, args, args.id, args.attempt, args.result);
  },
});

export const revoke = mutation({
  args: { ...owner, workspaceId: v.string(), epoch: v.number() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    await authorizeRunner(ctx, 'revokePairedGroupHistory', args);
    return revokeHistoryLease(ctx, args, args.workspaceId, args.epoch);
  },
});

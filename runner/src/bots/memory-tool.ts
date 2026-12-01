import { z } from 'zod';
import { MEMORY_LIMITS } from './ported/memory-entries.js';
import { botOperationId } from './repository.ts';

// bot_remember's own/Group add and expiry fields come from DS-Bot
// d104d9ca18d69a35460f14e15dff4d553181433a, src/host/memory.js.
// Apache-2.0, Fei2411 and contributors. Scope is authenticated by Threadbear.
const scope = z.string().trim().min(1).max(128).optional().describe('Own, current Group, Team, or an accessible Bot name');
const topic = z.string().trim().min(1).max(128).optional().describe('Topic name');

export const rememberInput = z.object({
  scope, topic,
  replace: z.string().trim().min(1).max(MEMORY_LIMITS.entry).optional().describe('ID or unique text of the saved note to correct'),
  always: z.boolean().optional().describe('In Team memory, keep this note resident for every conversation only when the owner asks'),
  text: z.string().trim().min(1).max(MEMORY_LIMITS.entry).describe('One short, lasting fact in the user’s language'),
  until: z.iso.date().optional().describe('Expiry in YYYY-MM-DD'),
  pin: z.boolean().default(false).describe('True only when the user says to always keep this'),
  operationId: botOperationId.describe('Reuse this ID if you retry the same save'),
});
export const keptRemember = z.object({ threadId: z.uuid(), turnId: z.string().min(1).max(128), input: rememberInput });
export type RememberInput = z.output<typeof rememberInput>;

export const recallInput = z.object({
  query: z.string().trim().max(120).optional().describe('Words to look for'),
  topic,
  scope,
});
export const forgetInput = z.object({
  entry: z.string().trim().min(1).max(MEMORY_LIMITS.entry).describe('The saved entry’s ID, text, or a unique part of its text'),
  topic,
  scope,
  operationId: botOperationId,
});
export type RecallInput = z.output<typeof recallInput>;
export type ForgetInput = z.output<typeof forgetInput>;

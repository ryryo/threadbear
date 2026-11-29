import { z } from 'zod';
import { MEMORY_LIMITS } from './ported/memory-entries.js';
import { botOperationId } from './repository.ts';

// bot_remember's own/Group add and expiry fields come from DS-Bot
// d104d9ca18d69a35460f14e15dff4d553181433a, src/host/memory.js.
// Apache-2.0, Fei2411 and contributors. Scope is authenticated by Threadbear.
export const rememberInput = z.strictObject({
  text: z.string().trim().min(1).max(MEMORY_LIMITS.entry).describe('One short, lasting fact in the user’s language'),
  until: z.iso.date().optional().describe('Expiry in YYYY-MM-DD'),
  pin: z.boolean().default(false).describe('True only when the user says to always keep this'),
  operationId: botOperationId.describe('Reuse this ID if you retry the same save'),
});
export const keptRemember = z.object({ threadId: z.uuid(), turnId: z.string().min(1).max(128), input: rememberInput });
export type RememberInput = z.output<typeof rememberInput>;

const scope = z.string().trim().min(1).max(128).optional().describe('Own, current Group, Team, Project, or a Bot name with write access');
const topic = z.string().trim().min(1).max(128).optional().describe('Topic name');
export const rememberWriteInput = rememberInput.extend({
  replace: z.string().trim().min(1).max(MEMORY_LIMITS.entry).optional().describe('The saved entry to replace'),
  topic, scope, always: z.boolean().optional().describe('Make this a resident Team note'),
});
export const forgetInput = z.strictObject({
  entry: z.string().trim().min(1).max(MEMORY_LIMITS.entry).describe('The saved entry to remove'),
  topic, scope, operationId: botOperationId.describe('Reuse this ID when retrying the same removal'),
});
const memoryWriteInput = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('remember'), input: rememberWriteInput }),
  z.strictObject({ kind: z.literal('forget'), input: forgetInput }),
]);
export type MemoryWriteInput = z.output<typeof memoryWriteInput>;
export const keptMemoryWrite = keptRemember.extend({ input: memoryWriteInput });

export const recallInput = z.object({
  query: z.string().optional().describe('Words to look for'),
  topic: z.string().optional().describe('Read a whole topic'),
  scope: z.string().optional().describe('Own, current group, team, or a visible Bot’s name'),
});
export const keptRecall = keptRemember.extend({ input: recallInput });
export type RecallInput = z.output<typeof recallInput>;

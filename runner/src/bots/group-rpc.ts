import { z } from 'zod';
import { ErrorCode, RpcError } from '../protocol.ts';
import { groupDraft } from './group-store.ts';
import type { BotGroups } from './groups.ts';
import { botOperationId } from './repository.ts';
import { method } from './rpc.ts';
import { MEMORY_LIMITS } from './ported/memory-entries.js';

const id = z.object({ groupId: z.uuid() });
const write = id.extend({ expectedRevision: z.int().positive() });
const optionalAdmin = { optionalAdmin: z.literal(true).optional() };
const groupChanges = groupDraft.pick({ title: true, memberIds: true }).extend({
  adminId: groupDraft.shape.adminId.nullable(),
  mode: groupDraft.shape.mode.removeDefault(),
  ceiling: groupDraft.shape.ceiling.removeDefault(),
}).partial();
const groupUpdateRequired = () => new RpcError(ErrorCode.notAllowed, 'Open this Group with an updated local desktop to edit or view its optional admin.');
const seq = z.int().positive();
export const keptGroupCall = z.object({
  threadId: z.uuid(), turnId: z.string().min(1).max(128), operationId: botOperationId,
  members: z.array(z.uuid()).min(1).max(12), note: z.string().trim().min(1).max(30_000),
});

export function groupMethods(groups: () => BotGroups,
  review: (groupId: string, seq: number, operationId: string, text: string) => unknown,
  canClearAdmin = () => false): Record<string, (input: Record<string, unknown>) => unknown> {
  return {
    'bots.groups.list': method(z.object({ ...optionalAdmin, activity: z.literal(true).optional() }), ({ optionalAdmin, activity }) => {
      const { store } = groups();
      const all = store.list(activity);
      const visible = optionalAdmin ? all : all.filter(group => group.adminId !== null);
      return { groups: visible, teams: store.teams(), ...(optionalAdmin && { canClearAdmin: canClearAdmin() }),
        ...(all.length !== visible.length && { requiresUpdate: true }) };
    }),
    'bots.groups.create': method(groupDraft.extend({ operationId: botOperationId.optional() }), ({ operationId, ...draft }) => ({ group: groups().create(draft, operationId) })),
    'bots.groups.update': method(write.extend({ ...optionalAdmin, changes: groupChanges }),
      ({ groupId, expectedRevision, changes, optionalAdmin }) => {
        const service = groups();
        if (!optionalAdmin) {
          const { adminId } = service.store.get(groupId).group;
          if (adminId === null || changes.adminId === null ||
              (changes.adminId === undefined && changes.memberIds && !changes.memberIds.includes(adminId))) throw groupUpdateRequired();
        }
        return service.update(groupId, expectedRevision, changes);
      }),
    'bots.groups.archive': method(write.extend(optionalAdmin), ({ groupId, expectedRevision, optionalAdmin }) => {
      const service = groups();
      if (!optionalAdmin && service.store.get(groupId).group.adminId === null) throw groupUpdateRequired();
      return service.archive(groupId, expectedRevision);
    }),
    'bots.groups.read': method(id.extend({ ...optionalAdmin, from: seq.optional(), to: seq.optional(), localTaskDetails: z.boolean().optional() }),
      ({ groupId, from, to, optionalAdmin, localTaskDetails }) => {
        const service = groups();
        if (!optionalAdmin && service.store.get(groupId).group.adminId === null) throw groupUpdateRequired();
        return service.read(groupId, from, to, localTaskDetails);
      }),
    'bots.groups.find': method(id.extend({ query: z.string().trim().min(1).max(500), before: seq.optional() }),
      ({ groupId, query, before }) => groups().find(groupId, query, before)),
    'bots.groups.result': method(id.extend({ seq }), ({ groupId, seq }) => groups().result(groupId, seq)),
    'bots.groups.memory.approve': method(id.extend({ seq, operationId: botOperationId, text: z.string().trim().min(1).max(MEMORY_LIMITS.entry) }),
      ({ groupId, seq, operationId, text }) => review(groupId, seq, operationId, text)),
    'bots.groups.post': method(id.extend({ text: z.string().trim().min(1).max(30_000), operationId: botOperationId,
      reviewLanguage: z.enum(['en', 'ja']).optional() }),
      ({ groupId, operationId, text, reviewLanguage }) => ({ post: groups().post(groupId, operationId, text, undefined, reviewLanguage) })),
    'bots.groups.stop': method(id, ({ groupId }) => groups().stop(groupId)),
    'bots.groups.resume': method(id.extend({ localTaskDetails: z.boolean().optional() }),
      ({ groupId, localTaskDetails }) => groups().resume(groupId, localTaskDetails)),
  };
}

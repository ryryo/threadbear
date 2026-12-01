import { z } from 'zod';
import { ErrorCode, RpcError } from '../protocol.ts';
import { groupDraft, groupFolder } from './group-store.ts';
import type { BotGroups } from './groups.ts';
import { botOperationId } from './repository.ts';
import { method } from './rpc.ts';
import { MEMORY_LIMITS } from './ported/memory-entries.js';

const id = z.object({ groupId: z.uuid() });
const write = id.extend({ expectedRevision: z.int().positive() });
const seq = z.int().positive();
const ownerDraft = groupDraft.extend({ workFolder: groupFolder.nullable().optional() });
const optionalAdmin = { optionalAdmin: z.literal(true).optional() };
const ownerChanges = ownerDraft.omit({ teamId: true }).extend({
  adminId: groupDraft.shape.adminId.nullable(),
  mode: groupDraft.shape.mode.removeDefault(),
  ceiling: groupDraft.shape.ceiling.removeDefault(),
}).partial();
const updateDesktop = () => new RpcError(ErrorCode.notAllowed, 'Open this Group with a desktop that supports an optional admin.');
export const keptGroupCall = z.object({
  threadId: z.uuid(), turnId: z.string().min(1).max(128), operationId: botOperationId,
  members: z.array(z.uuid()).min(1).max(12), note: z.string().trim().min(1).max(30_000),
});

export function groupMethods(groups: () => BotGroups,
  review: (groupId: string, seq: number, operationId: string, text: string) => unknown,
  canClearAdmin = () => false): Record<string, (input: Record<string, unknown>) => unknown> {
  const forDesktop = (groupId: string, supportsOptionalAdmin: true | undefined) => {
    const service = groups();
    if (!supportsOptionalAdmin && service.store.get(groupId).group.adminId === null) throw updateDesktop();
    return service;
  };
  return {
    'bots.groups.list': method(z.object(optionalAdmin), ({ optionalAdmin }) => {
      const { store } = groups();
      const all = store.list();
      return { groups: optionalAdmin ? all : all.filter(group => group.adminId !== null), teams: store.teams(),
        ...(optionalAdmin && { canClearAdmin: canClearAdmin() }) };
    }),
    'bots.groups.create': method(ownerDraft.extend({ operationId: botOperationId.optional() }), ({ operationId, ...draft }) => ({ group: groups().create(draft, operationId) })),
    'bots.groups.update': method(write.extend({ ...optionalAdmin, changes: ownerChanges }), ({ groupId, expectedRevision, changes, optionalAdmin }) => {
      const service = forDesktop(groupId, optionalAdmin);
      const previous = service.store.get(groupId).group.adminId;
      const clearsAdmin = changes.adminId === null ||
        (changes.adminId === undefined && previous !== null && changes.memberIds && !changes.memberIds.includes(previous));
      if (clearsAdmin && !optionalAdmin) throw updateDesktop();
      if (clearsAdmin && !canClearAdmin()) throw new RpcError(ErrorCode.notAllowed, 'Clearing a Group admin needs an updated Runner supervisor.');
      return service.update(groupId, expectedRevision, changes);
    }),
    'bots.groups.archive': method(write.extend(optionalAdmin), ({ groupId, expectedRevision, optionalAdmin }) =>
      forDesktop(groupId, optionalAdmin).archive(groupId, expectedRevision)),
    'bots.groups.read': method(id.extend({ ...optionalAdmin, from: seq.optional(), to: seq.optional() }),
      ({ groupId, from, to, optionalAdmin }) => forDesktop(groupId, optionalAdmin).read(groupId, from, to)),
    'bots.groups.find': method(id.extend({ query: z.string().trim().min(1).max(500), before: seq.optional() }),
      ({ groupId, query, before }) => groups().find(groupId, query, before)),
    'bots.groups.result': method(id.extend({ seq }), ({ groupId, seq }) => groups().result(groupId, seq)),
    'bots.groups.memory.approve': method(id.extend({ seq, operationId: botOperationId, text: z.string().trim().min(1).max(MEMORY_LIMITS.entry) }),
      ({ groupId, seq, operationId, text }) => review(groupId, seq, operationId, text)),
    'bots.groups.post': method(id.extend({ text: z.string().trim().min(1).max(30_000), operationId: botOperationId }),
      ({ groupId, operationId, text }) => ({ post: groups().post(groupId, operationId, text) })),
    'bots.groups.stop': method(id.extend(optionalAdmin), ({ groupId, optionalAdmin }) => forDesktop(groupId, optionalAdmin).stop(groupId)),
    'bots.groups.resume': method(id.extend(optionalAdmin), ({ groupId, optionalAdmin }) => forDesktop(groupId, optionalAdmin).resume(groupId)),
  };
}

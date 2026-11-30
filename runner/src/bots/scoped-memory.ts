import { join } from 'node:path';
import type { Projects } from '../projects.ts';
import { ErrorCode, RpcError } from '../protocol.ts';
import { assertMemoryErasureIsIndependent, BotMemoryMoves, type MemoryMoveRef } from './memory-moves.ts';
import { canUseMemory, type MemoryActor, type MemoryScope } from './memory-policy.ts';
import { PersonalMemory } from './ported/personal-memory.js';
import type { BotRepository } from './repository.ts';

export type ScopeRef = { kind: MemoryScope['kind']; id: string };
type Group = { name: string; memberIds: readonly string[]; archived?: boolean };

export class ScopedMemory {
  private readonly options: {
    root: string; repo: BotRepository; projects?: Projects;
    group?: (id: string) => Group | undefined;
    groups?: () => readonly (Group & { id: string })[];
    redact?: (text: string) => string;
    protectErasure?: () => void;
    protectMove?: () => void;
  };
  private readonly moves?: BotMemoryMoves;

  constructor(options: ScopedMemory['options']) {
    this.options = options;
    const { root, repo, protectMove } = options;
    if (protectMove) this.moves = new BotMemoryMoves(root, () => repo.workspaceIdentity(), ref => ({
      scope: ref.kind === 'bot' ? { ...ref, kind: 'bot', private: Boolean(repo.get(ref.id).privacy) } : { kind: ref.kind, id: ref.id },
      memory: this.openScope(ref, { kind: 'owner' }, 'write'),
    }), protectMove);
  }

  move(input: { from: MemoryMoveRef; to: MemoryMoveRef; entryId: string; operationId: string;
    sourceRevision: string; destinationRevision: string }, time: string) {
    if (!this.moves) throw new RpcError(ErrorCode.notAllowed, 'Moving memory notes is unavailable.');
    const { entryId, ...request } = input;
    return this.moves.move({ ...request, target: this.moves.target(request.operationId, request.from, entryId) }, time);
  }

  recoverMoves(onError: (error: unknown) => void): void { this.moves?.recover(onError); }

  catalog() {
    const { repo, projects, groups } = this.options;
    return [
      ...repo.list().map(bot => ({ kind: 'bot' as const, id: bot.id, title: bot.name, archived: Boolean(bot.archivedAt) })),
      { kind: 'team' as const, id: repo.workspaceId(), title: 'Workspace team', archived: false },
      ...repo.teams().map(team => ({ kind: 'team' as const, id: team.id, title: team.title, archived: false })),
      ...(groups?.() ?? []).map(group => ({ kind: 'group' as const, id: group.id, title: group.name, archived: Boolean(group.archived) })),
      ...(projects?.list({ archived: true }) ?? []).map(project => ({ kind: 'project' as const, id: project.id, title: project.title, archived: Boolean(project.archived) })),
    ];
  }

  open(ref: ScopeRef, actor: MemoryActor, access: 'read' | 'write', explicit = false): PersonalMemory {
    if (access === 'write' && ref.kind !== 'project') this.moves?.assertSettled({ kind: ref.kind, id: ref.id });
    return this.openScope(ref, actor, access, explicit);
  }

  erase(ref: ScopeRef, actor: MemoryActor, { entryId, operationId, expectedRevision, time }: {
    entryId: string; operationId: string; expectedRevision: string; time: string;
  }, beforeWrite?: () => void) {
    if (actor.kind !== 'owner') throw new RpcError(ErrorCode.notAllowed, 'Only the owner can erase a memory note.');
    const protect = this.options.protectErasure;
    if (!protect) throw new RpcError(ErrorCode.notAllowed, 'Permanent memory erasure is unavailable.');
    if (ref.kind !== 'project') assertMemoryErasureIsIndependent(this.options.root, this.options.repo.workspaceIdentity(),
      { scope: { kind: ref.kind, id: ref.id }, entryId });
    return this.openScope(ref, actor, 'erase').erase(entryId, operationId, expectedRevision, time, () => {
      protect();
      beforeWrite?.();
    });
  }

  private openScope(ref: ScopeRef, actor: MemoryActor, access: 'read' | 'write' | 'erase', explicit = false): PersonalMemory {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(ref.id)) throw new RpcError(ErrorCode.badParams, 'Invalid memory scope');
    const { root, repo, projects, group, redact } = this.options;
    const { kind, id } = ref;
    let scope: MemoryScope;
    let archived = false;
    switch (kind) {
      case 'bot': {
        const bot = repo.get(id);
        scope = { kind, id, private: Boolean(bot.privacy), teamId: repo.teamIdForBot(bot.id) };
        archived = Boolean(bot.archivedAt);
        break;
      }
      case 'team':
        if (repo.workspaceId() !== id) repo.team(id);
        scope = { kind, id };
        break;
      case 'project': {
        const project = projects?.record(id);
        if (!project) throw new Error('Unknown project');
        scope = { kind, id };
        archived = Boolean(project.archived);
        break;
      }
      case 'group': {
        const room = group?.(id);
        if (!room) throw new Error('Unknown Bot group');
        scope = { kind, id, memberIds: room.memberIds };
        archived = room.archived === true;
        break;
      }
    }
    if ((archived && access === 'write') || !canUseMemory(actor, scope, access === 'erase' ? 'write' : access, explicit)) {
      throw new RpcError(ErrorCode.notAllowed, 'This actor cannot use that memory scope.');
    }
    // The original Bot folder stays exactly where P1 wrote it. All other
    // scopes are separate, with the same atomic journal and recovery rules.
    const folder = kind === 'bot' ? id : `${kind}-${id}`;
    return new PersonalMemory(join(root, 'memory', folder), { scope: kind === 'bot' ? 'own' : kind, base: root, redact });
  }
}

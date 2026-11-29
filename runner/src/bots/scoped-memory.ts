import { join } from 'node:path';
import { memoryScopeFolder } from './memory-erasure.js';
import type { Projects } from '../projects.ts';
import { ErrorCode, RpcError } from '../protocol.ts';
import { canUseMemory, type MemoryActor, type MemoryScope } from './memory-policy.ts';
import type { MemoryHistoryScope } from './memory-move-history.ts';
import { PersonalMemory, type MemoryRecallCache } from './ported/personal-memory.js';
import { memoryRecallSource } from './ported/memory-recall.js';
import type { BotRepository } from './repository.ts';

export type ScopeRef = { kind: MemoryScope['kind']; id: string };
type Group = { name: string; memberIds: readonly string[]; archived?: boolean };
type BotActor = Extract<MemoryActor, { kind: 'bot' }>;
type RecallScope = { scope: ScopeRef; tag: string; label: string };

// DS-Bot d104d9ca, src/host/text.js::unquote and memory.js::namedScope.
// The selected scope still goes through Threadbear's current membership rules.
const unquote = (text?: string) => String(text ?? '').trim().replace(/^["'“”「『《]+|["'“”」』》]+$/g, '').trim();
const scopeDenied = () => new RpcError(ErrorCode.notAllowed, 'This actor cannot use that memory scope.');

export class ScopedMemory {
  private readonly recallCache = new Map<string, MemoryRecallCache>();
  private readonly options: {
    root: string; repo: BotRepository; projects?: Projects;
    group?: (id: string) => Group | undefined;
    groups?: () => readonly (Group & { id: string })[];
    redact?: (text: string) => string;
    protectErasure?: () => void;
    assertMoveSettled?: (ref: MemoryHistoryScope) => void;
  };

  constructor(options: ScopedMemory['options']) { this.options = options; }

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
    return this.openScope(ref, actor, access, explicit);
  }

  recallSources(actor: BotActor, name?: string) {
    return this.sources(actor, name, 'read');
  }

  writeSource(actor: BotActor, name?: string) {
    return this.sources(actor, name, 'write')[0];
  }

  private sources(actor: BotActor, name: string | undefined, access: 'read' | 'write') {
    const { repo, group } = this.options;
    const self = repo.get(actor.id);
    const teamId = repo.teamIdForBot(self.id);
    if (self.archivedAt || self.privacy?.moving || Boolean(self.privacy) !== actor.private || teamId !== actor.teamId) throw scopeDenied();
    const own: RecallScope = { scope: { kind: 'bot', id: self.id }, ...memoryRecallSource('own') };
    const team: RecallScope = { scope: { kind: 'team', id: teamId }, ...memoryRecallSource('team') };
    const room = actor.groupId && group?.(actor.groupId);
    const currentGroup: RecallScope | undefined = actor.groupId && room && !room.archived && room.memberIds.includes(self.id) && !actor.private
      ? { scope: { kind: 'group', id: actor.groupId }, ...memoryRecallSource('group') } : undefined;
    const value = unquote(name);
    const explicit = value !== '';
    let selected: RecallScope[];
    if (!explicit && access === 'write') {
      if (actor.groupId && !currentGroup) throw scopeDenied();
      selected = [currentGroup ?? own];
    }
    else if (!explicit) selected = currentGroup ? [own, currentGroup, team] : [own, team];
    else if (/^(own|me|mine|self|yours?|自己|我)$/i.test(value)) selected = [own];
    else if (/^(group|this group|群|本群|群聊)$/i.test(value)) {
      if (!currentGroup) throw scopeDenied();
      selected = [currentGroup];
    } else if (/^(team|团队|共享)$/i.test(value)) selected = [team];
    else if (value.toLowerCase() === 'project') {
      const id = actor.projectId;
      if (!id || !actor.grants.some(grant => grant.kind === 'project' && grant.id === id)) throw scopeDenied();
      selected = [{ scope: { kind: 'project', id }, tag: 'project', label: 'the project memory' }];
    } else {
      const bot = repo.list().find(candidate => !candidate.archivedAt && candidate.name.trim().toLowerCase() === value.toLowerCase());
      if (!bot || (bot.id !== self.id && (bot.privacy || repo.teamIdForBot(bot.id) !== teamId))) throw scopeDenied();
      selected = [bot.id === self.id ? own : { scope: { kind: 'bot', id: bot.id }, ...memoryRecallSource('bot', bot.name) }];
    }
    return selected.map(source => ({ ...source, memory: this.open(source.scope, actor, access, explicit) }));
  }

  recallSnapshot(actor: BotActor, name?: string) {
    return this.recallSources(actor, name).map(({ memory, ...source }) => {
      const key = `${source.scope.kind}:${source.scope.id}`;
      const cache = this.recallCache.get(key) ?? new Map();
      const files = memory.recallFiles(cache);
      this.recallCache.delete(key);
      this.recallCache.set(key, cache);
      if (this.recallCache.size > 32) this.recallCache.delete(this.recallCache.keys().next().value!);
      return { ...source, files };
    });
  }

  /** Only the owner-checked memory move journal may open its pending sides. */
  openForMove(ref: MemoryHistoryScope) {
    const { repo } = this.options;
    const bot = ref.kind === 'bot' ? repo.get(ref.id) : undefined;
    if (bot?.privacy?.moving) throw new RpcError(ErrorCode.busy, 'The Bot is changing its privacy.');
    const scope = ref.kind === 'bot' ? { kind: 'bot' as const, id: ref.id, private: Boolean(bot?.privacy) }
      : { kind: ref.kind, id: ref.id };
    return { scope, memory: this.openScope(ref, { kind: 'owner' }, 'write', false, true) };
  }

  erase(ref: ScopeRef, actor: MemoryActor, { entryId, operationId, expectedRevision, time }: {
    entryId: string; operationId: string; expectedRevision: string; time: string;
  }, beforeWrite?: () => void) {
    if (actor.kind !== 'owner') throw new RpcError(ErrorCode.notAllowed, 'Only the owner can erase a memory note.');
    const protect = this.options.protectErasure;
    if (!protect) throw new RpcError(ErrorCode.notAllowed, 'Permanent memory erasure is unavailable.');
    return this.openScope(ref, actor, 'erase').erase(entryId, operationId, expectedRevision, time, () => {
      protect();
      beforeWrite?.();
    });
  }

  private openScope(ref: ScopeRef, actor: MemoryActor, access: 'read' | 'write' | 'erase', explicit = false, allowPending = false): PersonalMemory {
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
    if ((archived && (access === 'write' || actor.kind === 'bot')) ||
        !canUseMemory(actor, scope, access === 'erase' ? 'write' : access, explicit)) throw scopeDenied();
    if (!allowPending && ref.kind !== 'project') this.options.assertMoveSettled?.({ kind: ref.kind, id: ref.id });
    // The original Bot folder stays exactly where P1 wrote it. All other
    // scopes are separate, with the same atomic journal and recovery rules.
    const folder = memoryScopeFolder(ref);
    return new PersonalMemory(join(root, 'memory', folder), { scope: kind === 'bot' ? 'own' : kind, base: root, redact });
  }
}

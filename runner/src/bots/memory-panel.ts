import { createHash } from 'node:crypto';
import { z } from 'zod';
import { askRequest, askSystem, groupSummaryRequest, summaryRequest, SUMMARY_SYSTEM, writtenIn } from './ported/memory-copy.js';
import { cleanEntry, entryId, looksSecret, MAIN, MEMORY_LIMITS, parseAsk, parseMemory } from './ported/memory-entries.js';
import type { MemoryNote, PersonalMemory, ScopeChange } from './ported/personal-memory.js';

import type { BotWorkspaceIdentity } from './repository.ts';
import type { MemoryMoveRef } from './memory-moves.ts';
import type { ScopedMemory } from './scoped-memory.ts';

const summaryTextMax = 8_000;
const askChangesMax = 20;
export const memoryQuestionMax = 2_000;
export type MemoryPanelLanguage = 'en' | 'ja';
type Scope = 'own' | 'team' | 'group';
type OpenScopes = Partial<Record<Scope, PersonalMemory>>;
export type MemoryMovePlace = { ref: MemoryMoveRef; name: string; revision: string };
// These are the identities of the stores the owner is authorized to read, not
// a list of stores chosen by the page.
type SummaryAuthority = {
  workspace: BotWorkspaceIdentity;
  scopeIds: Partial<Record<Scope, string>>;
  membershipGeneration?: number;
  keeperIdentity: string;
};
export type MemorySummaryVisibility = {
  boundary: string;
  sources: readonly string[];
  allowsText: (text: string) => boolean;
};
type PanelOptions = {
  summaryAuthority?: SummaryAuthority;
  canSummarize?: boolean;
  name: string;
  language: MemoryPanelLanguage;
  group?: boolean;
  open: (access: 'read' | 'write') => OpenScopes;
  moves?: { places: () => readonly MemoryMovePlace[]; apply: ScopedMemory['move'] };
  now: () => string;
  redact: (text: string) => string;
  ask: (system: string, prompt: string, authorize: () => void) => Promise<string>;
};
type Entry = MemoryNote & { scope: Scope };
type ChangeResult = { op: 'add' | 'edit' | 'remove'; scope: Scope; text: string; before?: string; ok: boolean; error?: string };
type PanelChange = {
  pageContext: string;
  scope: Scope;
  operationId: string;
  expectedRevision: string;
  mutation: Extract<ScopeChange, { op: 'pin' | 'layer' | 'remove' | 'restore' }> |
    { op: 'move'; entryId: string; destination: string; destinationRevision: string };
};
type Snapshot = { entries: Entry[]; revisions: Partial<Record<Scope, string>>; fingerprint: string; summaryVisibility?: MemorySummaryVisibility };
const scopes = ['own', 'team', 'group'] as const;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const promptLine = (entry: Entry, redact: PanelOptions['redact']) =>
  redact(`${entry.topic ? `[[${entry.topic}]] ` : ''}${entry.text}`);
const modelChange = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), text: z.string(), team: z.boolean().optional() }),
  z.object({ op: z.literal('edit'), entry: z.int().positive(), text: z.string() }),
  z.object({ op: z.literal('remove'), entry: z.int().positive() }),
]);

export class MemoryPanel {
  private readonly options: PanelOptions;

  constructor(options: PanelOptions) { this.options = options; }

  get canSummarize(): boolean { return this.options.canSummarize !== false; }

  snapshot(): Snapshot {
    const stores = this.options.open('read');
    const today = this.options.now().slice(0, 10);
    const entries: Entry[] = [];
    const revisions: Snapshot['revisions'] = {};
    for (const scope of scopes) {
      const store = stores[scope];
      if (!store) continue;
      revisions[scope] = store.revision();
      entries.push(...store.list(today).map(note => ({ ...note, scope })));
    }
    const { name, language, group, redact, summaryAuthority } = this.options;
    const fingerprint = digest([name, language, summaryAuthority?.keeperIdentity, revisions, entries]);
    if (!summaryAuthority || !this.canSummarize) return { entries, revisions, fingerprint };

    const { workspace, scopeIds, keeperIdentity, membershipGeneration } = summaryAuthority;
    if (group ? !scopeIds.group || scopeIds.own || scopeIds.team : !scopeIds.own || scopeIds.group) {
      throw new Error('The summary scope changed.');
    }
    const identities = [];
    for (const scope of scopes) {
      const store = stores[scope];
      const id = scopeIds[scope];
      if (Boolean(store) !== Boolean(id)) throw new Error('The summary scope changed.');
      if (store) identities.push([scope, id, store.lastErasure()]);
    }
    const boundary = digest([workspace.workspaceId, workspace.ownerRunnerId, workspace.epoch, identities,
      keeperIdentity, membershipGeneration, redact(name), language]);
    const sources = entries.map(entry => digest([entry.scope, scopeIds[entry.scope], entry.id,
      entry.topic ? `${entry.topic}.md` : MAIN, entry.text, entry.until, promptLine(entry, redact)]));
    return { entries, revisions, fingerprint, summaryVisibility: { boundary, sources,
      allowsText: text => !looksSecret(text) && redact(text) === text } };
  }

  private displayText(text: string): string {
    return looksSecret(text) ? '' : this.options.redact(text);
  }

  pageContext(panelId: string): string {
    const { workspace, scopeIds, membershipGeneration, keeperIdentity } = this.options.summaryAuthority ?? {};
    return digest([panelId, workspace, scopeIds, membershipGeneration, keeperIdentity, this.options.language]);
  }

  private movePlaces(pageContext: string) {
    return (this.options.moves?.places() ?? []).map(place => ({ ...place, key: digest([pageContext, place.ref]) }));
  }

  moveTargets(panelId: string) {
    const ids = this.options.summaryAuthority?.scopeIds;
    return this.movePlaces(this.pageContext(panelId)).map(({ key, name, ref, revision }) => {
      const scope = ref.kind === 'bot' ? 'own' : ref.kind;
      return { key, name, kind: ref.kind, revision, ...(ids?.[scope] === ref.id && { currentScope: scope }) };
    });
  }

  entrySections() {
    const stores = this.options.open('read');
    const today = this.options.now().slice(0, 10);
    return scopes.flatMap(scope => {
      const store = stores[scope];
      if (!store) return [];
      const { size, entries } = store.panelEntries(today);
      const notes = entries.flatMap(note => {
        const text = this.displayText(note.text);
        if (!text) return [];
        const { id, added, by, expired, pinned, topic, until, source } = note;
        return [{ id, text, added, by: by && this.displayText(by), expired, pinned, topic, until, source: source === 'memory panel' ? source : undefined }];
      });
      return [{ scope, revision: store.revision(), size, limit: MEMORY_LIMITS[scope === 'own' ? 'bot' : scope], notes }];
    });
  }

  latestTidy() {
    const stores = this.options.open('read');
    const visible = scopes.flatMap(scope => {
      const history = stores[scope]?.history() ?? [];
      const row = history.find(change => change.tidy !== undefined);
      if (!row?.tidy || history.some(change => change.restored === row.id)) return [];
      return [{ scope, revision: history[0]?.id ?? 'empty', changeId: row.id, time: row.time, tidy: row.tidy }];
    }).sort((a, b) => b.time.localeCompare(a.time));
    const latest = visible[0];
    if (!latest) return null;
    const { scope, revision, changeId, tidy } = latest;
    const changed = tidy.files.flatMap(file => {
      const before = new Map(parseMemory(file.before).entries.map(entry => [entryId(entry), entry.text]));
      return parseMemory(file.after).entries.filter(entry => before.get(entryId(entry)) !== entry.text);
    });
    const retired = tidy.retired.filter(entry => entry.into === undefined).flatMap(entry => parseMemory(entry.line).entries);
    const items = [...changed, ...retired].map(entry => this.displayText(entry.text)).filter(Boolean).slice(0, 20)
      .map(text => ({ text }));
    return { scope, revision, changeId, ...tidy.counts, items };
  }

  history(input: { before?: string; revision?: string; pageContext: string }, panelId: string) {
    const pageContext = this.pageContext(panelId);
    if (input.pageContext !== pageContext) throw new Error('Memory history changed. Reload the latest history.');
    const stores = this.options.open('read');
    const histories = scopes.flatMap(scope => {
      const store = stores[scope];
      return store ? [{ scope, history: store.history() }] : [];
    });
    const rows = histories.flatMap(({ scope, history }) => {
      const restored = new Set(history.map(row => row.restored));
      return history.flatMap(row => {
        if (row.erasedEntryId || (row.op !== 'add' && row.op !== 'replace' && row.op !== 'remove')) return [];
        const content = row.op === 'remove' ? row.before : row.after;
        const text = this.displayText(parseMemory(content).entries[0]?.text ?? '');
        if (!text) return [];
        return [{ id: `${scope}:${row.id}`, changeId: row.id, revision: history[0]?.id ?? 'empty', scope, time: row.time, op: row.restored ? 'restore' as const : row.op, text,
          by: this.displayText(row.actor ?? 'user'), restored: restored.has(row.id),
          ...(row.transaction?.operationId.startsWith('memory-move:') && { moved: true }) }];
      });
    }).sort((a, b) => b.time.localeCompare(a.time));
    const heads = histories.map(({ scope, history }) => [scope, history[0]?.id, history.find(row => row.op === 'erase')?.id]);
    const revision = digest([pageContext, heads, rows]);
    let start = 0;
    if (input.before !== undefined) {
      const index = rows.findIndex(row => row.id === input.before);
      if (input.revision !== revision || index === -1) throw new Error('Memory history changed. Reload the latest history.');
      start = index + 1;
    }
    const page = rows.slice(start, start + 50);
    return { rows: page, more: start + page.length < rows.length ? page.at(-1)?.id ?? null : null, revision };
  }

  change(input: PanelChange, panelId: string) {
    if (input.pageContext !== this.pageContext(panelId)) throw new Error('The memory scope changed. Reload the selected Bot’s memory.');
    const stores = this.options.open('write');
    const selected = stores[input.scope];
    if (!selected) throw new Error('This panel cannot change that memory scope.');
    const operation = `memory-panel-entry:${input.operationId}`;
    if (scopes.some(scope => scope !== input.scope && stores[scope]?.history().some(row => row.transaction?.operationId === operation))) {
      throw new Error('The operation ID already belongs to a different memory change.');
    }
    const { mutation } = input;
    if (mutation.op === 'move') {
      const source = this.options.summaryAuthority?.scopeIds[input.scope];
      const kind = input.scope === 'own' ? 'bot' : input.scope;
      const ref = this.movePlaces(input.pageContext).find(place => place.key === mutation.destination)?.ref;
      if (!source || !ref || !this.options.moves || (ref.kind === kind && ref.id === source)) {
        throw new Error('Choose another available memory.');
      }
      const result = this.options.moves.apply({ from: { kind, id: source }, to: ref, entryId: mutation.entryId,
        operationId: input.operationId, sourceRevision: input.expectedRevision, destinationRevision: mutation.destinationRevision }, this.options.now());
      return { revision: result.sourceRevision };
    }
    if (mutation.op === 'restore' && selected.history().some(row => row.id === mutation.changeId && row.restored)) {
      throw new Error('This undo record cannot be undone.');
    }
    const { revision } = selected.change(mutation, operation, input.expectedRevision, this.options.now());
    return { revision };
  }

  private current(before: Snapshot, authorize: () => void): void {
    authorize();
    if (this.snapshot().fingerprint !== before.fingerprint) throw new Error('These notes changed while the model read them. Try again with the current notes.');
  }

  async summary(authorize: () => void) {
    authorize();
    const { name, group, language, ask, redact, now } = this.options;
    const before = this.snapshot();
    if (!before.entries.length) return { text: '', at: Date.parse(now()), fingerprint: before.fingerprint };
    const lines = (scope: Scope) => before.entries.filter(entry => entry.scope === scope)
      .map(entry => promptLine(entry, redact));
    const selectedLanguage = language === 'ja' ? 'Japanese (日本語)' : 'English';
    const prompt = group
      ? groupSummaryRequest({ name: redact(name), lines: lines('group'), language: selectedLanguage })
      : summaryRequest({ name: redact(name), own: lines('own'), team: lines('team'), language: selectedLanguage });
    const text = redact((await ask(SUMMARY_SYSTEM, prompt, () => this.current(before, authorize))).slice(0, summaryTextMax));
    this.current(before, authorize);
    if (!text.trim() || looksSecret(text)) throw new Error('The model did not return a usable memory summary.');
    return { text, at: Date.parse(now()), fingerprint: before.fingerprint };
  }

  async ask(raw: string, operationId: string, authorize: () => void) {
    authorize();
    const { name, group = false, language, ask, redact, now } = this.options;
    const text = raw.trim().slice(0, memoryQuestionMax);
    if (!text) throw new Error('Type a question or a change first.');
    if (looksSecret(text)) throw new Error('Remove the secret before asking about memory.');
    const before = this.snapshot();
    const numbered = before.entries.map(entry => ({ scope: entry.scope, file: { topic: entry.topic }, text: redact(entry.text) }));
    const answerLanguage = writtenIn([text], language === 'ja' ? 'Japanese (日本語)' : 'English');
    const prompt = askRequest({ name: redact(name), group, numbered, language: answerLanguage, text: redact(text) });
    const answer = parseAsk(await ask(askSystem(group), prompt, () => this.current(before, authorize)));
    this.current(before, authorize);
    const revisions = { ...before.revisions };
    const changes: ChangeResult[] = [];
    const home = group ? 'group' : 'own';
    const stores = answer.changes.length ? this.options.open('write') : {};
    for (const [index, value] of answer.changes.slice(0, askChangesMax).entries()) {
      const change = modelChange.safeParse(value).data;
      if (!change) continue;
      const target = change.op === 'add' ? undefined : before.entries[change.entry - 1];
      const scope = target?.scope ?? (change.op === 'add' && change.team && !group ? 'team' : home);
      const next = change.op === 'remove' ? target?.text ?? '' : cleanEntry(change.text);
      const result = { op: change.op, scope, text: looksSecret(next) ? '[redacted]' : redact(next),
        ...(change.op === 'edit' && target ? { before: redact(target.text) } : {}) };
      try {
        const store = stores[scope];
        const revision = revisions[scope];
        if (!store || revision === undefined) throw new Error('This panel cannot change that memory scope.');
        if (change.op !== 'remove' && (!next || next.length > MEMORY_LIMITS.entry)) throw new Error('Choose a valid memory entry.');
        let mutation: ScopeChange;
        if (change.op === 'add') mutation = { op: 'add', text: next };
        else {
          if (!target) throw new Error('That memory entry is unavailable.');
          mutation = change.op === 'edit' ? { op: 'edit', entryId: target.id, text: next } : { op: 'remove', entryId: target.id };
        }
        revisions[scope] = store.change(mutation, `memory-panel:${operationId}:${index}`, revision, now()).revision;
        changes.push({ ...result, ok: true });
      } catch (error) {
        changes.push({ ...result, ok: false, error: error instanceof Error ? redact(error.message) : 'Could not change this note.' });
      }
    }
    const reply = redact(answer.reply.slice(0, summaryTextMax));
    return { reply: looksSecret(reply) ? '' : reply, changes };
  }
}

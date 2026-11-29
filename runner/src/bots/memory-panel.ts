import { createHash } from 'node:crypto';
import { z } from 'zod';
import { askRequest, askSystem, groupSummaryRequest, summaryRequest, SUMMARY_SYSTEM } from './ported/memory-copy.js';
import { cleanEntry, looksSecret, MEMORY_LIMITS, parseAsk, parseMemory } from './ported/memory-entries.js';
import type { MemoryLayerTarget } from './ported/memory-layer.js';
import type { MemoryNote, PersonalMemory, ScopeChange, TeamLayerChange } from './ported/personal-memory.js';

const summaryTextMax = 8_000;
const askChangesMax = 20;
export const memoryQuestionMax = 2_000;
export type MemoryPanelLanguage = 'en' | 'ja';
type Scope = 'own' | 'team' | 'group';
type OpenScopes = Partial<Record<Scope, PersonalMemory>>;
export type MemoryPanelMoves = {
  places: (scope: Scope) => readonly { key: string; kind: 'bot' | 'team' | 'group'; name: string }[];
  execute: (input: MemoryPanelMove) => { sourceRevision: string; destinationRevision: string };
};
type PanelOptions = {
  name: string;
  language: MemoryPanelLanguage;
  group?: boolean;
  keeperIdentity?: string;
  open: (access: 'read' | 'write') => OpenScopes;
  now: () => string;
  redact: (text: string) => string;
  protectLayer?: () => void;
  move?: MemoryPanelMoves;
  ask?: (system: string, prompt: string, authorize: () => void) => Promise<string>;
};
type Entry = MemoryNote & { scope: Scope; target?: MemoryLayerTarget };
type ChangeResult = { op: 'add' | 'edit' | 'remove'; scope: Scope; text: string; before?: string; ok: boolean; error?: string };
type Snapshot = { entries: Entry[]; revisions: Partial<Record<Scope, string>>; fingerprint: string };
const scopes = ['own', 'team', 'group'] as const;
const modelChange = z.discriminatedUnion('op', [
  z.object({ op: z.literal('add'), text: z.string(), team: z.boolean().optional() }),
  z.object({ op: z.literal('edit'), entry: z.int().positive(), text: z.string() }),
  z.object({ op: z.literal('remove'), entry: z.int().positive() }),
]);

type StoredPanelEntry = ReturnType<PersonalMemory['panelEntries']>['entries'][number];
type PanelMutation = Extract<ScopeChange, { op: 'pin' | 'remove' | 'restore' }> | TeamLayerChange;
export type MemoryPanelChange = { scope: Scope; operationId: string; expectedRevision: string; mutation: PanelMutation };
type MemoryPanelMove = { scope: Scope; operationId: string; expectedRevision: string; target: MemoryLayerTarget; destinationKey: string };

export class MemoryPanel {
  private readonly options: PanelOptions;

  constructor(options: PanelOptions) { this.options = options; }

  get canAsk(): boolean { return this.options.ask !== undefined; }

  entries() {
    const stores = this.options.open('read');
    const today = this.options.now().slice(0, 10);
    const sizes = { own: 0, team: 0, group: 0 };
    const limits = { own: MEMORY_LIMITS.bot, team: MEMORY_LIMITS.team, group: MEMORY_LIMITS.group };
    const entries: (StoredPanelEntry & { scope: Scope; revision: string })[] = [];
    const movePlaces: Partial<Record<Scope, ReturnType<NonNullable<PanelOptions['move']>['places']>>> = {};
    for (const scope of scopes) {
      const store = stores[scope];
      if (!store) continue;
      const places = this.options.move?.places(scope);
      if (places?.length) movePlaces[scope] = places;
      const data = store.panelEntries(today, Boolean(places?.length));
      const revision = store.revision();
      sizes[scope] = data.size;
      for (const entry of data.entries) {
        const display = this.displayText(entry.text);
        if (display) entries.push({ ...entry, text: display, scope, revision });
      }
    }
    const tidy = scopes.flatMap(scope => {
      const summary = stores[scope]?.tidyView();
      if (!summary) return [];
      const items = summary.items.flatMap(item => {
        const text = this.displayText(item.text);
        return text ? [{ ...item, text }] : [];
      });
      return [{ ...summary, scope, items }];
    }).sort((a, b) => b.at.localeCompare(a.at))[0] ?? null;
    return { entries, sizes, limits, tidy, teamLayer: Boolean(stores.team && this.options.protectLayer),
      ...(this.options.move && { movePlaces }) };
  }

  history(before?: string) {
    const stores = this.options.open('read');
    const rows = scopes.flatMap(scope => {
      const store = stores[scope];
      if (!store) return [];
      const history = store.history();
      const restored = new Set(history.map(row => row.restored));
      const revision = history[0]?.id ?? 'empty';
      return history.flatMap(row => {
        if (row.erasedEntryId || row.op === 'erase' || row.op === 'tidy' || row.op === 'move') return [];
        const old = this.displayText(parseMemory(row.before).entries[0]?.text ?? '');
        const text = row.op === 'remove' ? old : this.displayText(parseMemory(row.after).entries[0]?.text ?? '');
        if (!text) return [];
        return [{ id: `${scope}:${row.id}`, changeId: row.id, time: row.time, op: row.op, text,
          ...(row.op === 'replace' && { before: old }), scope, revision, by: row.actor ?? 'user', restored: restored.has(row.id) }];
      });
    }).sort((a, b) => b.time.localeCompare(a.time));
    const at = before === undefined ? 0 : rows.findIndex(row => row.id === before) + 1;
    if (before !== undefined && at === 0) return { rows: [], more: null };
    const page = rows.slice(at, at + 50);
    return { rows: page, more: at + page.length < rows.length ? page.at(-1)?.id ?? null : null };
  }

  change({ scope, operationId, expectedRevision, mutation }: MemoryPanelChange) {
    const store = this.options.open('write')[scope];
    if (!store) throw new Error('This panel cannot change that memory scope.');
    if (mutation.op === 'layer') {
      if (scope !== 'team' || !this.options.protectLayer) throw new Error('The Team memory layer cannot be changed here.');
      return store.changeLayer(mutation, `memory-panel:${operationId}`, expectedRevision, this.options.now(), this.options.protectLayer);
    }
    return store.change(mutation, `memory-panel:${operationId}`, expectedRevision, this.options.now());
  }

  move(input: MemoryPanelMove) {
    const routes = this.options.move;
    if (!routes || !this.options.open('write')[input.scope]) {
      throw new Error('This panel cannot move the note to that memory.');
    }
    return routes.execute(input);
  }

  private displayText(text: string): string {
    return looksSecret(text) ? '' : this.options.redact(text);
  }

  snapshot(): Snapshot {
    const stores = this.options.open('read');
    const today = this.options.now().slice(0, 10);
    const entries: Entry[] = [];
    const revisions: Snapshot['revisions'] = {};
    for (const scope of scopes) {
      const store = stores[scope];
      if (!store) continue;
      revisions[scope] = store.revision();
      const notes = scope === 'team'
        ? store.panelEntries(today).entries.filter(note => !note.expired)
        : store.list(today);
      for (const note of notes) {
        // Use the same visible set for the prompt and for numbered edits.
        if (this.displayText(note.text)) entries.push({ ...note, scope });
      }
    }
    const { name, language, keeperIdentity } = this.options;
    return { entries, revisions, fingerprint: createHash('sha256').update(JSON.stringify([name, language, keeperIdentity, revisions, entries])).digest('hex') };
  }

  private current(before: Snapshot, authorize: () => void): void {
    authorize();
    if (this.snapshot().fingerprint !== before.fingerprint) throw new Error('These notes changed while the model read them. Try again with the current notes.');
  }

  async summary(authorize: () => void) {
    authorize();
    const { name, group, language, ask, redact, now } = this.options;
    if (!ask) throw new Error('No Bot is left in this group chat.');
    const before = this.snapshot();
    if (!before.entries.length) return { text: '', at: Date.parse(now()), fingerprint: before.fingerprint };
    const lines = (scope: Scope) => before.entries.filter(entry => entry.scope === scope)
      .map(entry => redact(`${entry.topic ? `[[${entry.topic}]] ` : ''}${entry.text}`));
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
    if (!ask) throw new Error('No Bot is left in this group chat.');
    const text = raw.trim().slice(0, memoryQuestionMax);
    if (!text) throw new Error('Type a question or a change first.');
    if (looksSecret(text)) throw new Error('Remove the secret before asking about memory.');
    const before = this.snapshot();
    const numbered = before.entries.map(entry => ({ scope: entry.scope, file: { topic: entry.topic }, text: redact(entry.text) }));
    const answerLanguage = language === 'ja' ? 'Japanese (日本語)' : 'English';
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
          mutation = change.op === 'edit'
            ? { op: 'edit', entryId: target.id, target: target.target, text: next }
            : { op: 'remove', entryId: target.id, target: target.target };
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

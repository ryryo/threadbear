import { createHmac, randomBytes } from 'node:crypto';
import type { Account, EffortLevel, ModelChoice, Provider } from '../protocol.ts';
import { providerName } from '../providers.ts';
import type { Runner } from '../runner.ts';
import { effortTitle } from '../runner/models.ts';
import type { Bot, BotExecutionSettingsRequest, BotRepository, ExecutionBindingEdit } from './repository.ts';

/** The caller observed this binding during an actual execution, not from Bot settings. */
export type BotExecutionObservation = Pick<NonNullable<Bot['modelBinding']>, 'accountId' | 'provider' | 'model' | 'local' | 'effort'>;

const originalCliBrand: Record<Provider, string> = {
  claude: 'claude-code', codex: 'codex-cli', cursor: 'cursor-cli', opencode: 'opencode', grok: 'grok-cli', antigravity: 'antigravity',
};

const localRoute = (provider: Provider, login: string) => `local-acp-${originalCliBrand[provider]}-${login}`;

/** One catalog per local create view. The client never supplies an account ID. */
export class BotCreationCatalog {
  private readonly key = randomBytes(32);
  private readonly runner: Runner;
  private readonly requireListed: boolean;
  private readonly settingsLogins = new Map<Provider, Map<string, number>>();

  constructor(runner: Runner, requireListed = false) {
    this.runner = runner;
    this.requireListed = requireListed;
  }

  private tag(value: unknown): string {
    return createHmac('sha256', this.key).update(JSON.stringify(value)).digest('hex');
  }

  private choices() {
    return this.runner.usableAccounts().flatMap(account => {
      if (account.signedOut || account.planEnded) return [];
      const listed = account.models ?? (!this.requireListed && account.defaultModel &&
        [{ id: account.defaultModel, model: account.defaultModel, title: account.defaultModel } satisfies ModelChoice]);
      return (listed || []).filter(model => this.runner.modelFits(account, model.id)).map(model => this.choice(account, model));
    });
  }

  private loginRef(provider: Provider, id: string): string { return this.tag([provider, id]).slice(0, 24); }

  private modelRef(model: string): string { return this.tag(model).slice(0, 24); }

  private choice(account: Account, model: ModelChoice) {
    const provider = this.loginRef(account.provider, account.id);
    const row = {
      ref: provider + '/' + this.modelRef(model.id),
      provider, id: model.id, name: model.title,
      providerName: account.title || providerName(account.provider),
      ...(model.effortLevels?.length && {
        reasoning: {
          efforts: model.effortLevels.map(id => ({ id, name: effortTitle(id) })),
          defaultEffort: model.defaultEffort,
        },
      }),
    };
    return { row, account, model };
  }

  private snapshot() {
    const choices = this.choices();
    const defaultId = this.runner.defaultAccountId();
    const defaults = new Map<string, (typeof choices)[number]>();
    for (const choice of choices) {
      const { account, model } = choice;
      if (!defaults.has(account.id) || model.id === (this.runner.defaultModelFor(account.provider) ?? account.defaultModel)) {
        defaults.set(account.id, choice);
      }
    }
    const route = (choice: (typeof choices)[number]) => localRoute(choice.account.provider, choice.row.provider);
    const agents = [...defaults.values()].map(choice => ({
      route: route(choice), name: choice.row.providerName, signedIn: choice.account.signedOut === false ? true : null,
    }));
    const local = choices.flatMap(choice => {
      const { row } = choice;
      const provider = route(choice);
      const explicit = { ...row, provider, ref: provider + '/' + row.ref.split('/')[1] };
      const normal = { ...row, provider, id: 'default', ref: provider + '/default' };
      return defaults.get(choice.account.id) === choice ? [{ ...choice, row: normal }, { ...choice, row: explicit }] : [{ ...choice, row: explicit }];
    });
    const offered = [...choices, ...local];
    const models = offered.map(choice => choice.row);
    const defaultModel = defaults.get(defaultId)?.row.ref;
    return {
      choices: offered, models, agents, defaultModel,
      generation: this.tag([models, agents, defaultModel, offered.map(choice => choice.model.model)]),
    };
  }

  view() {
    const { models, agents, defaultModel, generation } = this.snapshot();
    return { generation, models, agents, defaultModel };
  }

  settingsView(saved: Bot['modelBinding'], applied?: BotExecutionObservation) {
    const { choices, agents, defaultModel, generation } = this.snapshot();
    // Login titles can be actual account IDs or emails. Keep the opaque grouping
    // keys and give multiple logins of the same provider distinct labels.
    for (const { account } of choices) {
      const order = this.settingsLogins.get(account.provider) ?? new Map<string, number>();
      if (!order.has(account.id)) order.set(account.id, order.size + 1);
      this.settingsLogins.set(account.provider, order);
    }
    const label = (account: Account) => {
      const order = this.settingsLogins.get(account.provider);
      const name = providerName(account.provider);
      return order && order.size > 1 ? `${name} · ${order.get(account.id)}` : name;
    };
    const models = choices.map(({ row, account }) => ({ ...row, providerName: label(account) }));
    const routes = new Map(choices.map(({ row, account }) => [row.provider, label(account)]));
    const catalog = { models, agents: agents.map(({ route, signedIn }) => ({ route, signedIn, name: routes.get(route) ?? 'CLI' })), defaultModel, generation };
    const ref = (binding: BotExecutionObservation, preferred?: string) => {
      const login = this.loginRef(binding.provider, binding.accountId);
      const engine = binding.local ? localRoute(binding.provider, login) : undefined;
      const group = engine ?? login;
      // The stored binding pins the selected model even if the pick came from
      // the CLI-default row. A CLI can report the full model ID, not the picker ID.
      const matching = choices.filter(({ row, model }) => row.provider === group && row.ref !== `${group}/default` &&
        (model.id === binding.model || model.model === binding.model));
      const selected = matching.find(({ row }) => row.ref === preferred) ??
        matching.find(({ model }) => model.id === binding.model) ?? matching[0];
      return { model: selected?.row.ref ?? `${group}/${this.modelRef(binding.model)}`, engine, available: selected !== undefined };
    };
    const desired = saved && ref(saved);
    return { ...catalog, selection: {
      model: desired?.model,
      engine: desired?.engine,
      effort: saved?.useModelDefaultEffort ? null : saved?.effort,
      modelAvailable: desired?.available ?? false,
      appliedModel: applied && ref(applied, desired?.model).model,
      ...(applied?.effort !== undefined && { appliedEffort: applied.effort }),
    } };
  }

  /** Use only with the active, already authenticated lease for the selected Bot. */
  acceptExecutionSettings(repo: BotRepository, input: BotExecutionSettingsRequest, protect: () => void, edit?: ExecutionBindingEdit) {
    const { modelRef, generation, effort } = input;
    const receipt = repo.setModelBindingWithReceipt(input, () => this.resolveBinding(generation, modelRef, effort, true),
      protect, edit, this.tag('executionSettingsReceipt'));
    return { ...receipt, modelRef, effort };
  }

  binding(generation: string, ref: string | undefined, effort: EffortLevel | null | undefined): Bot['modelBinding'] {
    return this.resolveBinding(generation, ref, effort, false);
  }

  private resolveBinding(
    generation: string, ref: string | undefined, effort: EffortLevel | null | undefined, settings: boolean,
  ): Bot['modelBinding'] {
    const current = this.snapshot();
    if (generation !== current.generation) throw new Error('Refresh the available Bot models before choosing one.');
    if (ref === undefined) {
      if (settings ? effort !== undefined : effort != null) throw new Error('Pick a model before choosing a thinking level.');
      return undefined;
    }
    const selected = current.choices.find(choice => choice.row.ref === ref);
    if (!selected) throw new Error('Refresh the available Bot models before choosing one.');
    const { account, model } = selected;
    const chosenEffort = effort ?? undefined;
    const checked = this.runner.checkSettings(account, model.id, chosenEffort);
    if (checked.model !== model.id || checked.effort !== chosenEffort ||
        (settings && chosenEffort !== undefined && !model.effortLevels?.includes(chosenEffort))) {
      throw new Error('That Bot model or thinking level is no longer available.');
    }
    return {
      accountId: account.id, provider: account.provider, model: model.id,
      ...(ref.startsWith('local-acp-') && { local: true as const }),
      ...(effort === null ? { useModelDefaultEffort: true } : chosenEffort !== undefined ? { effort: chosenEffort } : {}),
    };
  }
}

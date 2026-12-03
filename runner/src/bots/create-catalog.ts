import { createHmac, randomBytes } from 'node:crypto';
import type { Account, EffortLevel, ModelChoice, Provider } from '../protocol.ts';
import { providerName } from '../providers.ts';
import type { Runner } from '../runner.ts';
import { effortTitle } from '../runner/models.ts';
import type { Bot } from './repository.ts';

const originalCliBrand: Record<Provider, string> = {
  claude: 'claude-code', codex: 'codex-cli', cursor: 'cursor-cli', opencode: 'opencode', grok: 'grok-cli', antigravity: 'antigravity', devin: 'devin-cli',
};

/** One catalog per local create view. The client never supplies an account ID. */
export class BotCreationCatalog {
  private readonly key = randomBytes(32);
  private readonly runner: Runner;
  private readonly requireListed: boolean;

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

  private choice(account: Account, model: ModelChoice) {
    const provider = this.tag([account.provider, account.id]).slice(0, 24);
    const row = {
      ref: provider + '/' + this.tag(model.id).slice(0, 24),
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
    const route = (choice: (typeof choices)[number]) => `local-acp-${originalCliBrand[choice.account.provider]}-${choice.row.provider}`;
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
      generation: this.tag([models, agents, defaultModel]),
    };
  }

  view() {
    const { models, agents, defaultModel, generation } = this.snapshot();
    return { generation, models, agents, defaultModel };
  }

  executionView(binding: Bot['modelBinding']) {
    const { choices, models, generation } = this.snapshot();
    const selected = binding && choices.find(({ row, account, model }) => account.id === binding.accountId &&
      account.provider === binding.provider && model.id === binding.model &&
      Boolean(binding.local) === row.ref.startsWith('local-acp-') && row.id !== 'default');
    return { generation, models, model: selected?.row.ref ?? null, effort: binding?.effort ?? null,
      unavailable: Boolean(binding && !selected) };
  }

  binding(generation: string, ref: string | undefined, effort: EffortLevel | null | undefined): Bot['modelBinding'] {
    const current = this.snapshot();
    if (generation !== current.generation) throw new Error('Refresh the available Bot models before choosing one.');
    if (ref === undefined) {
      if (effort != null) throw new Error('Pick a model before choosing a thinking level.');
      return undefined;
    }
    const selected = current.choices.find(choice => choice.row.ref === ref);
    if (!selected) throw new Error('Refresh the available Bot models before choosing one.');
    const { account, model } = selected;
    const chosenEffort = effort ?? undefined;
    const checked = this.runner.checkSettings(account, model.id, chosenEffort);
    if (checked.model !== model.id || checked.effort !== chosenEffort) {
      throw new Error('That Bot model or thinking level is no longer available.');
    }
    return {
      accountId: account.id, provider: account.provider, model: model.id,
      ...(ref.startsWith('local-acp-') && { local: true as const }),
      ...(effort === null ? { useModelDefaultEffort: true } : chosenEffort !== undefined ? { effort: chosenEffort } : {}),
    };
  }
}

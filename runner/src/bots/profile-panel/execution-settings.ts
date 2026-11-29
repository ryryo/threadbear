import type { BotCreationCatalog, BotExecutionObservation } from '../create-catalog.ts';
import { ProfileExecutionUnconfirmed, type ProfileExecutionSettings } from '../profile-panel.ts';
import type { Bot, BotRepository, BotWorkspaceIdentity } from '../repository.ts';

export function bindProfileExecutionSettings(options: {
  botId: string; owner: BotWorkspaceIdentity; repo: BotRepository; catalog: BotCreationCatalog;
  available(): boolean;
  protect(): void;
  canChooseFirstModel?(): boolean;
  observed?(): BotExecutionObservation | undefined;
}): ProfileExecutionSettings {
  const { botId, owner, repo, catalog, available, protect } = options;
  const open = () => {
    if (!available()) throw new Error('Reopen this Bot profile in Threadbear.');
    const current = repo.workspaceIdentity();
    if (current.workspaceId !== owner.workspaceId || current.ownerRunnerId !== owner.ownerRunnerId || current.epoch !== owner.epoch) {
      throw new Error('The Bot workspace ownership changed.');
    }
    const bot = repo.get(botId);
    if (bot.archivedAt || bot.privacy?.moving) throw new Error('This Bot is unavailable.');
    return bot;
  };
  const project = ({ id, name, revision, modelBinding, privacy }: Bot) => {
    const { selection, ...roster } = catalog.settingsView(modelBinding, options.observed?.());
    return { bot: { id, name, revision, private: Boolean(privacy), ...selection,
      ...(!modelBinding && options.canChooseFirstModel?.() && { canChooseFirstModel: true }) }, roster };
  };
  return {
    view: () => available() ? project(open()) : undefined,
    save(command) {
      open();
      const { expectedRevision, operationId, generation } = command;
      const isEffort = 'expectedModel' in command;
      const modelRef = isEffort ? command.expectedModel : command.model;
      const fields = isEffort ? { expectedModel: command.expectedModel, effort: command.effort }
        : { changeEngine: command.changeEngine };
      const receipt = catalog.acceptExecutionSettings(repo, {
        owner, botId, expectedRevision, operationId, generation, modelRef, ...fields,
      }, () => { open(); protect(); }, (bot, binding) => {
        if (!binding) throw new Error('Choose a model for this Bot.');
        const previous = bot.modelBinding;
        if (isEffort) {
          if (catalog.settingsView(previous).selection.model !== command.expectedModel) {
            throw new Error('The Bot model changed. Reload the settings.');
          }
          return binding;
        }
        if (!previous) {
          if (options.canChooseFirstModel?.() && !binding.local && !command.changeEngine) return binding;
          throw new Error('Choose a model in a Bot conversation first.');
        }
        const routeChanged = Boolean(previous.local) !== Boolean(binding.local) || previous.accountId !== binding.accountId || previous.provider !== binding.provider;
        if (routeChanged || command.changeEngine) {
          throw new Error('This Bot cannot change its execution route here.');
        }
        // A model-only choice leaves the thinking level alone when it is
        // still available for the selected model.
        if (previous?.useModelDefaultEffort) return { ...binding, useModelDefaultEffort: true };
        const model = catalog.settingsView(previous).models.find(candidate => candidate.ref === modelRef);
        return previous?.effort && model?.reasoning?.efforts.some(level => level.id === previous.effort)
          ? { ...binding, effort: previous.effort } : binding;
      });
      try {
        return { ...project(open()), operationId: receipt.operationId };
      } catch (error) {
        throw new ProfileExecutionUnconfirmed('Retry to confirm the saved Bot settings.', { cause: error });
      }
    },
  };
}

import type { ExecutionBot, ExecutionCommand, ExecutionRoster } from './settings-port.mjs';

export interface ExecutionView { bot: ExecutionBot; roster: ExecutionRoster }
export function canPickExecutionModel(bot: ExecutionBot, roster: ExecutionRoster, model: string): boolean;
export interface ExecutionState {
  phase: 'loading' | 'unsupported' | 'read-error' | 'ready' | 'saving' | 'uncertain' | 'conflict' | 'refused';
  view?: ExecutionView;
  draft?: ExecutionCommand;
  draftRoster?: ExecutionRoster;
  currentUnavailable?: boolean;
  canSaveDraft?: boolean;
}
export function profileExecution(options: {
  botId: string;
  request(path: '/api/execution-settings', method: 'GET' | 'PATCH', payload?: ExecutionCommand & { operationId: string }): Promise<unknown>;
  reloadProfile(revision: number): Promise<void>;
  publish(state: ExecutionState): void;
  operationId?(): string;
}): {
  read(): Promise<void>;
  current(): ExecutionView | undefined;
  profileChanged(profile: Pick<ExecutionBot, 'revision' | 'name'>): void;
  beforeProfileWrite(): Promise<void>;
  save(command: ExecutionCommand): Promise<boolean>;
  retry(): Promise<boolean>;
  discard(): void;
};

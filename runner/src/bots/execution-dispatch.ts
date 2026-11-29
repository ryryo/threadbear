import type { EffortLevel, Provider } from '../protocol.ts';

export type BotExecutionSelection = {
  botId: string;
  conversationId: string;
  operationId: string;
  accountId: string;
  provider: Provider;
  model: string;
  // Omitted inherits the Runner default; null expressly clears the override.
  effort?: EffortLevel | null;
};

export function sameBotExecution(a: BotExecutionSelection, b: BotExecutionSelection): boolean {
  return a.botId === b.botId && a.conversationId === b.conversationId && a.operationId === b.operationId &&
    a.accountId === b.accountId && a.provider === b.provider && a.model === b.model && a.effort === b.effort;
}

// Not a projection of the requested model/effort. Both values must come from
// this input's execution on the same native session, or stay absent.
export type BotExecutionObservation = Omit<BotExecutionSelection, 'model' | 'effort'> & {
  inputId: string;
  generation: number;
  nativeSessionId: string;
  model?: string;
  effort?: EffortLevel;
};

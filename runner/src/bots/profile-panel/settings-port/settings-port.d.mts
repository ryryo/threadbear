import type { EffortLevel } from '../../../protocol.ts';
import type { ExecutionState, ExecutionView } from './profile-execution.mjs';

export interface ExecutionBot {
  id: string;
  name: string;
  revision: number;
  model?: string;
  canChooseFirstModel?: boolean;
  appliedModel?: string;
  appliedEffort?: EffortLevel;
  engine?: string;
  effort?: EffortLevel | null;
  private?: boolean;
  capabilities?: readonly string[];
}

export interface ExecutionModel {
  ref: string;
  id?: string;
  name: string;
  provider?: string;
  providerName?: string;
  needsKey?: boolean;
  reasoning?: {
    efforts: readonly { id: EffortLevel; name: string }[];
    defaultEffort?: EffortLevel;
  };
}

export interface ExecutionAgent {
  route: string;
  name: string;
  signedIn?: boolean | null;
}

export interface ExecutionRoster {
  generation: string;
  models: readonly ExecutionModel[];
  agents?: readonly ExecutionAgent[];
  defaultModel?: string;
  prefs?: { defaultBotModel?: string };
  rooms?: readonly { members?: readonly string[] }[];
}

/** Calls are bound to the open profile lease, not to a client-supplied Bot or account ID. */
export type ExecutionCommand = { expectedRevision: number; generation: string } & (
  | { model: string; changeEngine?: never; effort?: never; expectedModel?: never }
  | { model: string; changeEngine: true; effort?: never; expectedModel?: never }
  | { effort: EffortLevel | null; expectedModel: string; model?: never; changeEngine?: never }
);

type Refresh = () => void | Promise<void>;
interface ExecutionActions {
  save: (command: ExecutionCommand) => boolean | Promise<boolean>;
  current?: () => ExecutionView | undefined;
  retry?: () => Promise<boolean>;
  discard?: () => void;
  refreshModels?: Refresh;
  refreshAgents?: Refresh;
  agentModels?: (route: string) => void | Promise<void>;
  openModels?: Refresh;
  openLocalAgents?: Refresh;
  openAgentSignIn?: (route: string) => void | Promise<void>;
}

// The browser supplies React. The Runner type check has no React type dependency.
interface SettingsElement {
  readonly type: unknown;
  readonly props: unknown;
}

export interface BotExecutionCardsProps {
  bot: ExecutionBot;
  roster: ExecutionRoster;
  actions: ExecutionActions;
  status?: ExecutionState;
  Card: (props: { title: string; children?: unknown }) => SettingsElement | null;
}

export function BotExecutionCards(props: BotExecutionCardsProps): SettingsElement;
export function ExecutionStatus(props: { status: ExecutionState; actions: Pick<ExecutionActions, 'retry' | 'discard'> }): SettingsElement | null;

// Backend feature detection shared by the runner, the website, the phones
// (in their own languages) and the Convex backend. Upstream owns API_VERSION's
// numbering; this fork's abilities are additive capability names. A numeric
// answer is an upstream API number only; it never implies a fork capability.
export const FORK_CAPABILITIES = [
  'phone.registerDevice.locale',
  'bot.scheduleTargets',
  'bot.workspaceProjection',
  'bot.workspaceOwnership',
  'bot.noteErasure',
  'bot.retiredNoteErasure',
  'bot.noteDraftErasure',
  'messages.pageComments',
  'bot.scheduleIntervals',
  'bot.conversationLinks',
  'bot.webConversationStart',
] as const;

export type ForkCapability = (typeof FORK_CAPABILITIES)[number];
export const ForkCapability = {
  notificationLocale: 'phone.registerDevice.locale',
  botScheduleTargets: 'bot.scheduleTargets',
  botWorkspaceProjection: 'bot.workspaceProjection',
  botWorkspaceOwnership: 'bot.workspaceOwnership',
  botNoteErasure: 'bot.noteErasure',
  botRetiredNoteErasure: 'bot.retiredNoteErasure',
  botNoteDraftErasure: 'bot.noteDraftErasure',
  pageComments: 'messages.pageComments',
  botScheduleIntervals: 'bot.scheduleIntervals',
  botConversationLinks: 'bot.conversationLinks',
  botWebConversationStart: 'bot.webConversationStart',
} as const satisfies Record<string, ForkCapability>;

export const UPSTREAM_API_VERSION = 134;

export type BackendAdvertisement = {
  apiVersion?: unknown;
  upstreamApiVersion?: unknown;
  forkCapabilities?: unknown;
};

export type BackendCapabilities = {
  /** The API scalar exactly as the backend sent it, or 0 when absent. */
  apiVersion: number;
  /** The exact advertised upstream version, or apiVersion when unspecified. */
  upstreamApiVersion: number;
  /** The exact advertised capabilities, empty when the backend did not advertise them. */
  forkCapabilities: ReadonlySet<ForkCapability>;
};

const numberField = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined);

export function backendCapabilitiesOf(raw: BackendAdvertisement | undefined): BackendCapabilities {
  const apiVersion = numberField(raw?.apiVersion) ?? 0;
  const explicitUpstream = numberField(raw?.upstreamApiVersion);
  const explicitCapabilities = Array.isArray(raw?.forkCapabilities)
    ? new Set(raw.forkCapabilities.filter((x): x is ForkCapability => typeof x === 'string' && (FORK_CAPABILITIES as readonly string[]).includes(x)))
    : new Set<ForkCapability>();
  return {
    apiVersion,
    upstreamApiVersion: explicitUpstream ?? apiVersion,
    forkCapabilities: explicitCapabilities,
  };
}

export const CURRENT_BACKEND_CAPABILITIES: BackendCapabilities = backendCapabilitiesOf({
  apiVersion: UPSTREAM_API_VERSION,
  upstreamApiVersion: UPSTREAM_API_VERSION,
  forkCapabilities: [...FORK_CAPABILITIES],
});

export const backendCapabilitiesFor = (backend: BackendCapabilities | BackendAdvertisement | number): BackendCapabilities => {
  if (typeof backend === 'number') return backendCapabilitiesOf({ apiVersion: backend });
  const maybe = backend as Partial<BackendCapabilities>;
  if (typeof maybe.apiVersion === 'number' && backend?.forkCapabilities instanceof Set) return backend as BackendCapabilities;
  return backendCapabilitiesOf(backend);
};

export const backendHasUpstreamApi = (backend: BackendCapabilities | BackendAdvertisement | number, api: number) => backendCapabilitiesFor(backend).upstreamApiVersion >= api;
export const backendHasForkCapability = (backend: BackendCapabilities | BackendAdvertisement | number, capability: ForkCapability) => backendCapabilitiesFor(backend).forkCapabilities.has(capability);

export type BackendVersionStatus = {
  apiVersion: number;
  expected: number;
  upstreamApiVersion?: unknown;
  expectedUpstream?: unknown;
  forkCapabilities?: unknown;
};

// One compatibility judgement for runner status and the canary. Without an
// explicit upstreamApiVersion the scalar is itself the upstream version;
// without explicit forkCapabilities the backend has none of this fork's.
export function backendStatusReport(backend: BackendVersionStatus): { ok: boolean; line: string } {
  const upstreamApiVersion = numberField(backend.upstreamApiVersion) ?? numberField(backend.apiVersion) ?? 0;
  const expectedUpstream = numberField(backend.expectedUpstream) ?? numberField(backend.expected) ?? 0;
  const capabilities = Array.isArray(backend.forkCapabilities) ? backend.forkCapabilities.filter((x): x is string => typeof x === 'string') : [];
  const missing = FORK_CAPABILITIES.filter((capability) => !capabilities.includes(capability));
  const version = `the backend is on upstream API ${upstreamApiVersion}, this runner expects ${expectedUpstream}`;
  if (upstreamApiVersion >= expectedUpstream && !missing.length) return { ok: true, line: `${version} and has every fork capability` };
  const absent = missing.length ? `, but it is missing fork capabilities: ${missing.join(', ')}` : '';
  return { ok: false, line: `${version}${absent}` };
}

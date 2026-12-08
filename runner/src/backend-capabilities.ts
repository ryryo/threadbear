// Backend feature detection shared by the runner, the website, the phones
// (in their own languages) and the Convex backend. Upstream owns API_VERSION's
// numbering; this fork's abilities are additive capability names. A legacy
// number is read only as evidence about what it can prove, never as a fork
// version on its own.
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

// Clients built before capabilities still read only `apiVersion`. Keep
// answering 140, the last numeric release of this fork, so those clients keep
// the features they already know during a rolling upgrade. This is not the
// upstream API version and must never be incremented again.
export const LEGACY_API_VERSION = 140;
export const UPSTREAM_API_VERSION = 129;

export type BackendAdvertisement = {
  apiVersion?: unknown;
  upstreamApiVersion?: unknown;
  forkCapabilities?: unknown;
};

export type BackendCapabilities = {
  /** The legacy scalar exactly as the backend sent it, or 0 when absent. */
  legacyApiVersion: number;
  /** The exact advertised upstream version, or a conservative legacy lower bound. */
  upstreamApiVersion: number;
  /** The exact advertised capabilities, or conservative legacy ones. */
  forkCapabilities: ReadonlySet<ForkCapability>;
  /** Whether upstreamApiVersion came from the backend rather than inference. */
  upstreamAdvertised: boolean;
  /** Whether forkCapabilities came from the backend rather than inference. */
  capabilitiesAdvertised: boolean;
};

const numberField = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : undefined);

// The fork's numeric-only generations, from its first-parent version history.
// Each generation was cumulative and started one after the upstream version it
// then contained: 104 after 103, 106 after 105, 114 after 113, 124 after 123,
// 127 after 126, 129 after 128 and 130 after 129. Overlaps mean the floor is
// sometimes lower than one generation's own arithmetic would suggest.
export function legacyUpstreamFloor(version: number): number {
  if (version <= 103) return version;
  if (version <= 107) return 103;
  if (version <= 113) return 105;
  if (version <= 121) return 113;
  if (version <= 123) return version;
  if (version <= 134) return 123;
  if (version <= 137) return 126;
  if (version <= 139) return 128;
  // The historic pair is fixed: a scalar 140 minted before the capability
  // contract meant upstream 129. Future upstream releases must not inherit it.
  if (version === LEGACY_API_VERSION) return 129;
  return version;
}

// How many of the ordered fork capabilities every possible recent fork
// generation at this scalar would have. Zero unless the caller separately has
// positive evidence that the backend is this fork: pure upstream uses the same
// numbers. The guaranteed numeric-only fork range is 124-140, the range the
// pre-capability clients and helpers actually used. Older fork numbers
// (104-121) belong to earlier, different numbering and overlap upstream too;
// they prove none of the modern capabilities below.
export function legacyForkFloor(version: number): number {
  if (version <= 123) return 0;
  if (version <= 126) return version - 123;
  if (version <= 128) return version - 126;
  if (version === 129) return 1;
  if (version <= LEGACY_API_VERSION) return version - 129;
  return 0;
}

const FORK_GENERATIONS = [
  { start: 124, end: 134 },
  { start: 127, end: 137 },
  { start: 129, end: 139 },
  { start: 130, end: 140 },
] as const;

/** Numeric fork capability counts still possible at a scalar. */
function legacyForkCounts(version: number): number[] {
  return FORK_GENERATIONS.filter(({ start, end }) => version >= start && version <= end).map(({ start }) => version - start + 1);
}

/**
 * The minimum capability count after positive evidence of a capability at
 * `evidenceCount` (1-based in FORK_CAPABILITIES order). Besides proving that
 * this is a fork, a higher endpoint rules out overlapping generations whose
 * numeric release stopped before it. For example scalar 131 is normally only
 * floor 2, but a generation with capability 4 is either G1's 8 or G2's 5, so
 * capabilities 1-5 are then conservative.
 */
export function legacyForkFloorWithEvidence(version: number, evidenceCount = 0): number {
  const possible = legacyForkCounts(version).filter((count) => count >= evidenceCount);
  if (!possible.length) return legacyForkFloor(version);
  return Math.min(...possible);
}

export function backendCapabilitiesOf(
  raw: BackendAdvertisement | undefined,
  opts: { legacyForkProven?: boolean; provenCapabilities?: readonly ForkCapability[] } = {},
): BackendCapabilities {
  const legacyApiVersion = numberField(raw?.apiVersion) ?? 0;
  const explicitUpstream = numberField(raw?.upstreamApiVersion);
  const explicitCapabilities = Array.isArray(raw?.forkCapabilities) ? new Set(raw.forkCapabilities.filter((x): x is ForkCapability => typeof x === 'string' && (FORK_CAPABILITIES as readonly string[]).includes(x))) : undefined;
  const evidenceCount = Math.max(0, ...(opts.provenCapabilities ?? []).map((capability) => FORK_CAPABILITIES.indexOf(capability) + 1));
  const floor = legacyForkFloorWithEvidence(legacyApiVersion, evidenceCount);
  const legacy = new Set<ForkCapability>(opts.legacyForkProven ? FORK_CAPABILITIES.slice(0, floor) : []);
  // A read-only endpoint that answered normally is direct evidence of its own
  // capability, independently of the numeric floor. It never widens authority:
  // the backend still checks every token, runner key, workspace and epoch.
  for (const capability of opts.provenCapabilities ?? []) legacy.add(capability);
  return {
    legacyApiVersion,
    upstreamApiVersion: explicitUpstream ?? legacyUpstreamFloor(legacyApiVersion),
    forkCapabilities: explicitCapabilities ?? legacy,
    upstreamAdvertised: explicitUpstream !== undefined,
    capabilitiesAdvertised: explicitCapabilities !== undefined,
  };
}

export const CURRENT_BACKEND_CAPABILITIES: BackendCapabilities = backendCapabilitiesOf({
  apiVersion: LEGACY_API_VERSION,
  upstreamApiVersion: UPSTREAM_API_VERSION,
  forkCapabilities: [...FORK_CAPABILITIES],
});

export const backendCapabilitiesFor = (backend: BackendCapabilities | BackendAdvertisement | number): BackendCapabilities => {
  if (typeof backend === 'number') return backendCapabilitiesOf({ apiVersion: backend });
  const maybe = backend as Partial<BackendCapabilities>;
  if (typeof maybe.legacyApiVersion === 'number' && backend?.forkCapabilities instanceof Set) return backend as BackendCapabilities;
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

// One compatibility judgement for runner status and the canary. New runners
// report the exact upstream version and additive capabilities; a runner from
// before those fields still gets the old legacy-scalar comparison.
export function backendStatusReport(backend: BackendVersionStatus): { ok: boolean; line: string } {
  const upstreamApiVersion = numberField(backend.upstreamApiVersion);
  const expectedUpstream = numberField(backend.expectedUpstream);
  const capabilities = Array.isArray(backend.forkCapabilities) ? backend.forkCapabilities.filter((x): x is string => typeof x === 'string') : undefined;
  if (upstreamApiVersion !== undefined && expectedUpstream !== undefined && capabilities) {
    const missing = FORK_CAPABILITIES.filter((capability) => !capabilities.includes(capability));
    const version = `the backend is on upstream API ${upstreamApiVersion}, this runner expects ${expectedUpstream}`;
    if (upstreamApiVersion >= expectedUpstream && !missing.length) return { ok: true, line: `${version} and has every fork capability` };
    const absent = missing.length ? `, but it is missing fork capabilities: ${missing.join(', ')}` : '';
    return { ok: false, line: `${version}${absent}` };
  }
  const line = `the backend is on API ${backend.apiVersion}, this runner expects ${backend.expected}`;
  return { ok: backend.apiVersion >= backend.expected, line };
}

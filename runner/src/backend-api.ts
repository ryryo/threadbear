// Backend versions 124 through 134 are this fork's pre-renumbering API range:
// each fork feature there is the same one three numbers later now. Treat that
// range as legacy only for fork features. Numbers in it cannot be told from
// upstream's new 124-126 by version alone; because those legacy fork backends
// are the ones mixed rollout can meet, the range means legacy here.
export const PRE_RENUMBER_FORK_API_MIN = 124;
export const PRE_RENUMBER_FORK_API_MAX = 134;
export const isPreRenumberForkBackend = (version: number) => version >= PRE_RENUMBER_FORK_API_MIN && version <= PRE_RENUMBER_FORK_API_MAX;
export const backendHasForkApi = (version: number, api: number) => version >= api || (isPreRenumberForkBackend(version) && version + 3 >= api);
export const backendHasUpstreamApi = (version: number, api: number) => version >= api && !isPreRenumberForkBackend(version);

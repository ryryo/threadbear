// Backend versions 124 through 134 are this fork's pre-renumbering API range:
// each fork feature there is the same one three numbers later now. Treat that
// range as legacy only for fork features. Numbers in it cannot be told from
// upstream's new 124-126 by version alone; because those legacy fork backends
// are the ones mixed rollout can meet, the range means legacy here.
export const isPreRenumberForkBackend = (version: number) => version >= 124 && version <= 134;
export const hasForkApi = (version: number, api: number) => version >= api || (isPreRenumberForkBackend(version) && version + 3 >= api);
export const hasUpstreamApi = (version: number, api: number) => version >= api && !isPreRenumberForkBackend(version);

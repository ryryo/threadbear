// Backend versions 124 through 137 are this fork's pre-renumbering API ranges:
// 124-134 were its first range (each fork feature five numbers earlier than
// now), and 127-137 its second (two numbers earlier). Numbers in those ranges
// cannot always be told from upstream's by version alone, so the overlapping
// ones use the lower reading: safe, though it can hide a feature from an old
// fork backend until the backend passes this numbering.
export const PRE_RENUMBER_FORK_API_MIN = 124;
export const PRE_RENUMBER_FORK_API_MAX = 137;
export const isPreRenumberForkBackend = (version: number) => version >= PRE_RENUMBER_FORK_API_MIN && version <= PRE_RENUMBER_FORK_API_MAX;
export const backendHasForkApi = (version: number, api: number) =>
  version >= api ||
  (version >= 124 && version <= 126 && version + 5 >= api) ||
  (version >= 127 && version <= 137 && version + 2 >= api);
export const backendHasUpstreamApi = (version: number, api: number) => {
  if (version < api) return false;
  // First-generation fork backends predated upstream 124-126, and versions
  // through 134 cannot be told from them. The second fork numbering started
  // above those upstream features, so 135-137 really have them.
  if (api <= 126) return version >= 135 || !isPreRenumberForkBackend(version);
  // Upstream's 127-128 cannot be told from this fork's second numbering.
  if (api <= 128) return !isPreRenumberForkBackend(version);
  return true;
};

// Backend versions 124 through 139 are this fork's pre-renumbering API ranges:
// first-generation 124-126 read six numbers earlier than now, second-generation
// 127-137 three earlier, and the range 129-139 one earlier. Overlapping
// versions use the lower reading: safe, though it can hide a feature from an
// old fork backend until the backend passes this numbering.
export const PRE_RENUMBER_FORK_API_MIN = 124;
export const PRE_RENUMBER_FORK_API_MAX = 139;
export const isPreRenumberForkBackend = (version: number) => version >= PRE_RENUMBER_FORK_API_MIN && version <= PRE_RENUMBER_FORK_API_MAX;
export const backendHasForkApi = (version: number, api: number) =>
  version >= api ||
  (version >= 124 && version <= 126 && version + 6 >= api) ||
  (version >= 127 && version <= 137 && version + 3 >= api) ||
  (version >= 138 && version <= 139 && version + 1 >= api);
export const backendHasUpstreamApi = (version: number, api: number) => {
  if (version < api) return false;
  // First-generation fork backends predated upstream 124-126, and versions
  // through 134 cannot be told from them. Later fork numbering started above
  // those upstream features, so 135-139 really have them.
  if (api <= 126) return version >= 135 || !isPreRenumberForkBackend(version);
  // API 138-139 is unmistakably the fork numbering that followed upstream's
  // 127-128. Nothing before 140 is evidence of upstream's 129.
  if (api <= 128) return version >= 138 || !isPreRenumberForkBackend(version);
  if (api <= 129) return !isPreRenumberForkBackend(version);
  return true;
};

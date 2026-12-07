// Backend versions 124 through 139 are this fork's pre-renumbering API ranges:
// first-generation 124-126 read six numbers earlier than now, second-generation
// 127-137 three earlier, and the range 129-139 one earlier. Overlapping
// versions use the lower reading: safe, though it can hide a feature from an
// old fork backend until the backend passes this numbering.
export const isPreRenumberForkBackend = (version: number) => version >= 124 && version <= 139;
export const hasForkApi = (version: number, api: number) =>
  version >= api ||
  (version >= 124 && version <= 126 && version + 6 >= api) ||
  (version >= 127 && version <= 137 && version + 3 >= api) ||
  (version >= 138 && version <= 139 && version + 1 >= api);
export const hasUpstreamApi = (version: number, api: number) => {
  if (version < api) return false;
  if (api <= 126) return version >= 135 || !isPreRenumberForkBackend(version);
  if (api <= 129) return !isPreRenumberForkBackend(version);
  return true;
};

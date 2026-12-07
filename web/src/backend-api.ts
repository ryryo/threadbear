// Backend versions 124 through 137 are this fork's pre-renumbering API ranges:
// 124-134 were its first range (each fork feature five numbers earlier than
// now), and 127-137 its second (two numbers earlier). Numbers in those ranges
// cannot always be told from upstream's by version alone, so the overlapping
// ones use the lower reading: safe, though it can hide a feature from an old
// fork backend until the backend passes this numbering.
export const isPreRenumberForkBackend = (version: number) => version >= 124 && version <= 137;
export const hasForkApi = (version: number, api: number) =>
  version >= api ||
  (version >= 124 && version <= 126 && version + 5 >= api) ||
  (version >= 127 && version <= 137 && version + 2 >= api);
export const hasUpstreamApi = (version: number, api: number) => {
  if (version < api) return false;
  if (api <= 126) return version >= 135 || !isPreRenumberForkBackend(version);
  if (api <= 128) return !isPreRenumberForkBackend(version);
  return true;
};

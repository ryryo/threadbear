import { agentAvatar as originalAvatar, badgeOf as originalBadge, logoOf as originalLogo } from '../../../../third_party/dsbot/baseline/ds-bot/src/client/agent-routes.js';
export * from '../../../../third_party/dsbot/baseline/ds-bot/src/client/agent-routes.js';

// The original chooser uses one route per CLI. Threadbear can have more
// than one login on each CLI. Keep their route IDs distinct while asking
// the original code for that CLI's artwork.
function originalRoute(route) {
  const brand = typeof route === 'string' && /^local-acp-([a-z-]+)-[0-9a-f]{24}$/.exec(route)?.[1];
  const original = brand && `local-${brand}`;
  return original && originalBadge(original) ? original : route;
}

export const agentAvatar = route => originalAvatar(originalRoute(route));
export const badgeOf = route => originalBadge(originalRoute(route));
export const logoOf = route => originalLogo(originalRoute(route));

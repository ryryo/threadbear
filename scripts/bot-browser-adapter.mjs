import { fileURLToPath } from 'node:url';

const original = new URL('../third_party/dsbot/baseline/', import.meta.url);
export const botClientSource = new URL('ds-bot/src/client/', original);
const assets = new URL('../runner/src/bots/profile-panel/', import.meta.url);

export const botBrowserAdapter = {
  name: 'threadbear-bot-browser',
  setup(build) {
    const replacements = {
      './dsh-primitives.js': new URL('app/ui/src/primitives.js', original),
      './api.js': new URL('create-panel-api.mjs', assets),
      './agent-routes.js': new URL('create-agent-routes.mjs', assets),
    };
    build.onResolve({ filter: /^\.\/(?:dsh-primitives|api|agent-routes)\.js$/ }, args => {
      if (args.importer.startsWith(fileURLToPath(botClientSource))) {
        return { path: fileURLToPath(replacements[args.path]) };
      }
    });
  },
};

import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import { botBrowserAdapter, botClientSource } from './bot-browser-adapter.mjs';

const assets = new URL('../runner/src/bots/profile-panel/', import.meta.url);
const settings = {
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
  bundle: true, write: false, plugins: [botBrowserAdapter],
  define: { 'process.env.NODE_ENV': '"production"' },
};
const page = await build({
  ...settings, entryPoints: [fileURLToPath(new URL('create-panel.browser.mjs', assets))],
  minify: true, format: 'esm', platform: 'browser', target: 'chrome120',
});
const style = await build({
  ...settings, stdin: {
    contents: `
      import { botOwnCss, SHELL_CSS } from './styles.js'
      import { BOT_SETTINGS_CSS } from './bot-settings.js'
      import { MODEL_CSS } from './model-menu.js'
      import { AGENT_CARDS_CSS } from './agent-cards.js'
      import { AVATAR_LIBRARY_CSS } from './avatar-library.js'
      import { themeCss, allThemes } from './themes.js'
      process.stdout.write(botOwnCss(SHELL_CSS + MODEL_CSS + BOT_SETTINGS_CSS + AGENT_CARDS_CSS + AVATAR_LIBRARY_CSS + themeCss(allThemes().deepseek)))
    `,
    resolveDir: fileURLToPath(botClientSource),
  },
  platform: 'node', format: 'cjs', target: 'node24',
});
const styles = execFileSync(process.execPath, ['--input-type=commonjs', '-'], { input: style.outputFiles[0].contents });
const scriptFile = new URL('create.js.gz', assets);
const stylesFile = new URL('create.css', assets);
const browser = Buffer.from(page.outputFiles[0].contents);
if (process.argv.includes('--check')) {
  if (!gunzipSync(readFileSync(scriptFile)).equals(browser) || !readFileSync(stylesFile).equals(styles)) {
    throw new Error('Run node scripts/build-bot-create-panel.mjs to rebuild the original Bot creation form.');
  }
} else {
  writeFileSync(scriptFile, gzipSync(browser, { level: 9 }));
  writeFileSync(stylesFile, styles);
}

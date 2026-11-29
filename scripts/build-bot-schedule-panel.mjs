import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { SHELL_CSS } from '../third_party/dsbot/baseline/ds-bot/src/client/styles.js';
import { SCHEDULE_CSS } from '../runner/src/bots/profile-panel/schedule-port/styles.mjs';

const assets = new URL('../runner/src/bots/profile-panel/schedule-port/', import.meta.url);
const js = new URL('panel.js.gz', assets);
const css = new URL('panel.css', assets);
const bundled = await build({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
  entryPoints: [fileURLToPath(new URL('panel.browser.mjs', assets))],
  bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'chrome120', write: false,
  define: { 'process.env.NODE_ENV': '"production"' },
});
// The shared card, typography and theme are already loaded from profile.css.
// Keep the source selectors used by the original schedules card and form.
const shared = SHELL_CSS.split('\n').filter(line => /^(?:@keyframes bt-(?:q-in|veil-in)\{|\.bt-(?:actions|danger|gs-add|input|la-sec-head|mini|seg|select|send|soft|thumb|veil)(?=[. {>:\[]|-sm\{))/.test(line)).join('\n');
const styles = `/* Generated from pinned DS-Bot shell + schedule styles. See third_party/dsbot/LICENSE and NOTICE. */\n${shared}\n${SCHEDULE_CSS}${readFileSync(new URL('panel-layout.css', assets), 'utf8')}`;
const bytes = Buffer.from(bundled.outputFiles[0].contents);
if (process.argv.includes('--check')) {
  if (!gunzipSync(readFileSync(js)).equals(bytes) || readFileSync(css, 'utf8') !== styles) {
    throw new Error('Run node scripts/build-bot-schedule-panel.mjs to rebuild the schedule panel assets.');
  }
} else {
  writeFileSync(js, gzipSync(bytes, { level: 9 }));
  writeFileSync(css, styles);
}

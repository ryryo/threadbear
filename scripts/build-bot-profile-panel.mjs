import { build } from 'esbuild';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';
import { avatarStyle } from '../runner/src/bots/profile-panel/avatar-style.mjs';
import { AVATAR_LIBRARY_CSS } from '../runner/src/bots/profile-panel/avatar-library.mjs';
import { GROUP_SETTINGS_CSS } from '../runner/src/bots/profile-panel/group-settings-port/styles.mjs';
import { TASKS_CSS } from '../runner/src/bots/profile-panel/task-island-port/task-styles.mjs';
import { SCHEDULE_CSS } from '../runner/src/bots/profile-panel/schedule-port/styles.mjs';
import { botBrowserAdapter } from './bot-browser-adapter.mjs';

const assets = new URL('../runner/src/bots/profile-panel/', import.meta.url);
const bundled = await build({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
  entryPoints: [fileURLToPath(new URL('profile-panel.browser.mjs', assets))],
  bundle: true, minify: true, format: 'esm', platform: 'browser', target: 'chrome120', write: false,
  plugins: [botBrowserAdapter],
  define: { 'process.env.NODE_ENV': '"production"' },
});
const file = new URL('profile.js.gz', assets);
const css = new URL('avatar.css', assets);
const groupCss = new URL('group-settings-port/group-settings.css', assets);
const taskCss = new URL('task-island-port/task-island.css', assets);
const scheduleCss = new URL('schedule-port/schedule.css', assets);
const scheduleStyles = SCHEDULE_CSS + `
.tb-conversation-schedules .bt-task{flex-wrap:wrap}
.tb-conversation-schedules .bt-task-days{flex-wrap:wrap}
.tb-conversation-schedules .bt-task-when .bt-input{max-width:100%}
`;
const taskStyles = TASKS_CSS + `
body:has(.tb-conversation-tasks){padding:0}
.tb-conversation-tasks{height:100dvh;box-sizing:border-box;display:flex;flex-direction:column;min-width:0}
.tb-conversation-tasks .bt-tread{flex:1;min-height:0}
.tb-task-deck{overflow:auto}
.tb-conversation-tasks .bt-drawer-tasks{padding:12px 16px 16px}
.tb-conversation-tasks .bt-section-title{font-size:12px;font-weight:500;color:var(--bt-ink-2)}
.tb-conversation-tasks .tb-task-list-open{flex:1;min-width:0;display:flex;align-items:center;gap:10px;border:0;padding:0;background:none;color:inherit;text-align:left;cursor:pointer}
.tb-conversation-tasks .bt-tlist-row:focus-within{outline:2px solid var(--bt-accent);outline-offset:-2px}
`;
const styles = avatarStyle + AVATAR_LIBRARY_CSS;
const bytes = Buffer.from(bundled.outputFiles[0].contents);
if (process.argv.includes('--check')) {
  if (!gunzipSync(readFileSync(file)).equals(bytes) || readFileSync(css, 'utf8') !== styles ||
      readFileSync(groupCss, 'utf8') !== GROUP_SETTINGS_CSS || readFileSync(taskCss, 'utf8') !== taskStyles ||
      readFileSync(scheduleCss, 'utf8') !== scheduleStyles) {
    throw new Error('Run node scripts/build-bot-profile-panel.mjs to rebuild the Bot profile assets.');
  }
} else {
  writeFileSync(file, gzipSync(bytes, { level: 9 }));
  writeFileSync(css, styles);
  writeFileSync(groupCss, GROUP_SETTINGS_CSS);
  writeFileSync(taskCss, taskStyles);
  writeFileSync(scheduleCss, scheduleStyles);
}

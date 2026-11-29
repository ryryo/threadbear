// Adapted from DS-Bot d104d9ca client/styles.js, bot-settings.js and agent-cards.js.
// Copyright 2026 Fei2411 and the DS Bot contributors. Apache-2.0; see
// third_party/dsbot/LICENSE and NOTICE. Uses the profile panel's existing theme and Card rules.
import { AGENT_CARDS_CSS } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/agent-cards.js';
import { MODEL_CSS } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/model-menu.js';
import { SPRING_POP, spring } from '../../../../../third_party/dsbot/baseline/ds-bot/src/client/motion.js';

export const SETTINGS_PORT_CSS = `
${AGENT_CARDS_CSS}
.bt-execution-picker{flex:none;min-width:0;max-width:58%}
.bt-execution-picker .bt-model-trigger{max-width:100%}
.bt-execution-status{display:grid;gap:6px;padding:8px 16px;font-size:12px;color:var(--bt-ink-2);overflow-wrap:anywhere}
.bt-execution-status[role=alert],.bt-execution-status>[role=alert]{color:var(--bt-danger)}
.bt-execution-actions{display:flex;gap:8px;flex-wrap:wrap}
.bt-execution-actions:empty{display:none}
.bt-runmode .bt-send{height:auto;min-height:40px;max-width:100%;border-radius:999px;border:0;background:var(--bt-accent);color:var(--bt-accent-ink,#fff);font:inherit;font-size:14px;padding:6px 14px;cursor:pointer;flex:none;white-space:normal}
.bt-runmode .bt-send:disabled,.bt-bs-row .bt-soft:disabled,.bt-runmode .bt-soft:disabled{opacity:.4;cursor:default}
.bt-runmode :is(.bt-send,.bt-soft,.bt-seg button):focus-visible{outline:2px solid var(--bt-accent);outline-offset:2px}
.bt-runmode .bt-seg{position:relative;display:flex;gap:2px;padding:2px;border-radius:10px;background:var(--bt-hover)}
.bt-runmode .bt-seg button{position:relative;z-index:1;flex:1;min-height:30px;border:0;border-radius:8px;background:none;font:inherit;font-size:13px;color:var(--bt-ink-2);cursor:pointer;transition:background-color .15s ease,color .15s ease,box-shadow .15s ease,${spring(SPRING_POP, 'scale')}}
.bt-runmode .bt-seg button[aria-pressed=true]{background:var(--bt-card);color:var(--bt-ink);box-shadow:0 1px 3px rgba(0,0,0,.08)}
.bt-runmode .bt-seg button:disabled{opacity:.4;cursor:default}
.bt-runmode .bt-seg button:active:not(:disabled){scale:.96}
.bt-runmode .bt-seg>.bt-thumb{position:absolute;left:0;top:2px;bottom:2px;z-index:0;pointer-events:none;border-radius:8px;background:var(--bt-card);box-shadow:0 1px 3px rgba(0,0,0,.08);transition:opacity .14s ease}
.bt-runmode .bt-thumb[data-hidden]{opacity:0}
.bt-runmode .bt-seg[data-glide] button[aria-pressed=true]{background:transparent;box-shadow:none}
.bt-cli-pick:disabled{cursor:default}
.bt-cli-none .bt-empty{color:var(--bt-ink-2);font-size:13px}
/* The original menu lives in a body portal, outside the settings cards. */
.bt-menu:where(.bt-model-menu){position:fixed;pointer-events:auto;z-index:60;min-width:0;max-height:calc(100dvh - 24px);overflow-y:auto;overscroll-behavior:contain;padding:6px;border-radius:12px;background:var(--bt-glass-bg);-webkit-backdrop-filter:blur(24px) saturate(180%);backdrop-filter:blur(24px) saturate(180%);border:.5px solid var(--bt-glass-rim);box-shadow:var(--bt-glass-shadow),0 0 0 1px rgba(228,228,228,.04);display:flex;flex-direction:column;gap:2px;transform-origin:var(--bt-origin,top left);animation:bt-pop-drop ${SPRING_POP.duration}ms ${SPRING_POP.easing},bt-veil-in .14s ease-out;font-family:var(--bt-font);box-sizing:border-box}
.bt-menu:where(.bt-model-menu) button{display:flex;align-items:center;gap:4px;width:100%;min-height:30px;text-align:left;border:0;background:none;border-radius:6px;padding:6px 8px;font:inherit;font-size:13px;line-height:18px;color:var(--bt-ink);cursor:pointer;box-sizing:border-box}
.bt-menu:where(.bt-model-menu) button:hover{background:var(--bt-hover)}
.bt-menu:where(.bt-model-menu) button:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-menu:where(.bt-model-menu) button svg{flex:none;width:16px;height:16px;margin:0 1px}
.bt-model-menu .bt-menu-sep{height:.5px;flex:none;background:var(--bt-line-2);margin:4px 8px}
.bt-menu:where(.bt-model-menu).bt-menu-up{--bt-origin:bottom left;animation-name:bt-pop-lift,bt-veil-in}
.bt-menu:where(.bt-model-menu)[data-leaving]{pointer-events:none;animation:bt-pop-out .12s cubic-bezier(.4,0,1,1) forwards}
.bt-model-menu .bt-menu-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-model-menu .bt-menu-hint{flex:none;color:var(--bt-ink-3);font-size:12px;font-variant-numeric:tabular-nums}
@keyframes bt-pop-drop{from{translate:0 -4px;scale:.96}}
@keyframes bt-pop-lift{from{translate:0 4px;scale:.96}}
@keyframes bt-pop-out{to{opacity:0;scale:.97;filter:var(--bt-fx-blur-2,blur(2px))}}
@keyframes bt-veil-in{from{opacity:0;filter:var(--bt-fx-blur-6,blur(6px))}}
@keyframes bt-check-pop{from{opacity:0;scale:.4}}
${MODEL_CSS}
/* Match the original stylesheet order despite scoping the base menu to the portal. */
.bt-menu:where(.bt-model-menu):not(.bt-folder-menu){padding:0;overflow:hidden;gap:0}
.bt-menu:where(.bt-model-menu) button.bt-model-group-toggle{min-height:0;font-size:11px;line-height:14px;font-weight:500;color:var(--bt-ink-3);gap:6px}
.bt-menu:where(.bt-model-menu) button.bt-model-group-toggle:hover{color:var(--bt-ink-2)}
.bt-menu:where(.bt-model-menu) button.bt-model-group-toggle svg{width:12px;height:12px;margin:0}
.bt-menu:where(.bt-model-menu) .bt-effort-bar button.bt-effort-reset{width:28px;min-height:0;padding:0;border-radius:50%}
.bt-menu:where(.bt-model-menu) .bt-effort-bar button.bt-effort-reset svg{width:11px;height:11px;margin:0}
@media (prefers-reduced-motion:reduce){.bt-menu:where(.bt-model-menu),.bt-menu:where(.bt-model-menu)[data-leaving]{animation:none}}
`;

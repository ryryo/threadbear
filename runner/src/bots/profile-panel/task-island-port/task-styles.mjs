// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Fei2411 and the DS Bot contributors.
// Extracted/adapted from ds-bot/src/client/{bot-tasks,goal,styles}.js at d104d9ca18d69a35460f14e15dff4d553181433a.
// See third_party/dsbot/LICENSE and third_party/dsbot/NOTICE.

import { SPRING_SHAPE, SPRING_TAP, spring } from './motion.mjs'
import { INKS } from './task-primitives.mjs'

const inks = index => Object.entries(INKS).map(([name, pair]) => `--bt-ink-${name}:${pair[index]}`).join(';')

export const TASKS_CSS = `
:where(.bt-task-island-surface) .bt-goal-chev{flex:none;display:inline-flex;color:var(--bt-ink-3)}
:where(.bt-task-island-surface) .bt-goal-chev svg{width:14px;height:14px;transition:${spring(SPRING_SHAPE, 'transform')}}
:where(.bt-task-island-surface) .bt-goal-body{flex:1 1 auto;min-height:0;overflow-y:auto;overflow-x:hidden}
:where(.bt-task-island-surface) .bt-goal-foot{display:flex;align-items:center;flex-wrap:wrap;gap:6px 8px;min-height:40px;flex:none;padding:6px 8px 6px 14px;box-sizing:border-box;border-top:.5px solid var(--bt-line)}
:where(.bt-task-island-surface) .bt-goal-checks{display:inline-flex;align-items:center;gap:4px;border:0;background:none;padding:4px 6px;margin-left:-6px;border-radius:6px;font:inherit;font-size:12px;line-height:16px;color:var(--bt-ink-2);cursor:pointer}
:where(.bt-task-island-surface) .bt-goal-checks:hover{background:var(--bt-hover)}
:where(.bt-task-island-surface) .bt-goal-facts{display:flex;align-items:center;flex-wrap:wrap;gap:6px;flex:0 1 auto;margin-left:auto}
:where(.bt-task-island-surface) .bt-icon-btn{width:28px;height:28px;border-radius:50%;border:0;background:none;color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center;cursor:pointer;padding:0}
:where(.bt-task-island-surface) .bt-icon-btn:hover{background:var(--bt-hover);color:var(--bt-ink)}
@keyframes bt-veil-in{from{opacity:0;filter:var(--bt-fx-blur-6,blur(6px))}}
:where(.bt-task-island-surface) [data-morph]{overflow:hidden!important}
.bt-task-island-surface{${inks(0)}}
body[data-ds-dark-theme] .bt-task-island-surface{${inks(1)}}
.bt-task-island-surface{--bt-ink:#141414;--bt-danger:#e02135;--bt-warn:#8a5a00;--bt-ink-2:rgba(20,20,20,.6);--bt-ink-3:rgba(20,20,20,.36);--bt-line:rgba(20,20,20,.08);--bt-line-2:rgba(20,20,20,.15);--bt-hover:rgba(119,119,119,.09);--bt-active:rgba(119,119,119,.17);--bt-accent:#4d6bfe;--bt-green:#00c972;--bt-star:#ff9800;--bt-user:#070707;--bt-user-ink:#fcfcfc;--bt-island-well:rgba(20,20,20,.045);--bt-island-well-focus:rgba(255,255,255,.92);--bt-island-btn:rgba(255,255,255,.75);--bt-island-btn-hover:rgba(20,20,20,.07);--bt-island-btn-shadow:0 2px 8px -2px rgba(0,0,0,.22);--bt-danger-soft:color-mix(in srgb,var(--bt-danger) 14%,transparent);--bt-mono:var(--dsh-font-mono,ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,monospace)}
body[data-ds-dark-theme] .bt-task-island-surface{--bt-ink:#f2f2f2;--bt-ink-2:rgba(242,242,242,.6);--bt-ink-3:rgba(242,242,242,.36);--bt-line:rgba(255,255,255,.08);--bt-line-2:rgba(255,255,255,.15);--bt-hover:rgba(160,160,160,.12);--bt-active:rgba(160,160,160,.2);--bt-user:#f2f2f2;--bt-user-ink:#141414;--bt-island-well:rgba(0,0,0,.28);--bt-island-well-focus:rgba(0,0,0,.36);--bt-island-btn:rgba(255,255,255,.07);--bt-island-btn-hover:rgba(255,255,255,.14);--bt-island-btn-shadow:0 2px 10px -2px rgba(0,0,0,.45);--bt-danger-soft:color-mix(in srgb,var(--bt-danger) 18%,transparent);--bt-warn:#f0b84a}
/* Shared luminous status dot */
.bt-task-dot{flex:none;width:7px;height:7px;border-radius:50%;background:var(--bt-ink-3)}
.bt-task-dot[data-status=running]{background:var(--bt-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--bt-accent) 18%,transparent)}
.bt-task-dot[data-status=waiting_work]{background:var(--bt-green)}
.bt-task-dot[data-status=waiting_approval]{background:var(--bt-star);box-shadow:0 0 0 3px color-mix(in srgb,var(--bt-star) 22%,transparent)}
.bt-task-dot[data-status=completed]{background:var(--bt-green)}
.bt-task-dot[data-status=failed]{background:var(--bt-danger)}
.bt-task-dot[data-status=interrupted],.bt-task-dot[data-status=stopped]{background:var(--bt-ink-3)}

/* Header Dynamic Island task bar (pure clear Liquid Glass, zero muddy tint) */
.bt-task-bar{display:flex;align-items:center;gap:8px;height:32px;padding:0 14px;border:0;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12px;line-height:16px;cursor:pointer;text-align:left;transition:background-color .14s ease,color .14s ease;animation:bt-veil-in .18s ease-out backwards}
.bt-task-bar:hover{background:color-mix(in srgb,var(--bt-ink) 4%,transparent);color:var(--bt-ink)}
.bt-task-bar:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-task-bar[data-approval]{color:var(--bt-ink);font-weight:500}
.bt-task-bar-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-task-bar-time{flex:none;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-task-bar-count{flex:none;min-width:18px;height:18px;padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--bt-accent) 12%,transparent);color:var(--bt-accent);font-size:11px;line-height:18px;font-weight:600;text-align:center;font-variant-numeric:tabular-nums}
.bt-task-bar[data-approval] .bt-task-bar-count{background:color-mix(in srgb,var(--bt-star) 16%,transparent);color:var(--bt-warn)}
.bt-task-bar[aria-expanded=true] .bt-task-bar-count,.bt-task-bar[aria-expanded=true] .bt-task-bar-time{display:none}
.bt-task-bar[aria-expanded=true] .bt-goal-chev{margin-left:auto}
.bt-task-bar[aria-expanded=true] .bt-goal-chev svg{transform:rotate(180deg)}

/* Expanded Dynamic Island task panel (clean single-surface Liquid Glass interior) */
.bt-task-panel{display:flex;flex-direction:column;max-height:min(62vh,520px);overflow:hidden;border-radius:0 0 22px 22px;animation:bt-veil-in .2s ease-out backwards}
.bt-btask-card{display:flex;flex-direction:column;gap:9px;padding:12px 16px 14px;font-size:13px;line-height:18px}
.bt-btask-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px}
.bt-btask-meta{display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-btask-dot{width:6px;height:6px;box-shadow:none!important}
.bt-btask-who{font-weight:600}
.bt-btask-status{font-weight:500}
.bt-btask-status[data-status=running]{color:var(--bt-accent)}
.bt-btask-status[data-status=waiting_approval]{color:var(--bt-warn)}
.bt-btask-status[data-status=completed]{color:var(--bt-green)}
.bt-btask-status[data-status=failed]{color:var(--bt-danger)}
.bt-btask-sep{color:var(--bt-ink-3);opacity:.65}
.bt-btask-time{color:var(--bt-ink-3);font-variant-numeric:tabular-nums}

/* Unified Left/Right glass stepper pill */
.bt-task-stepper{flex:none;display:inline-flex;align-items:center;gap:1px;height:24px;padding:1px;border-radius:999px;border:.5px solid var(--bt-line-2);background:var(--bt-island-well)}
.bt-task-pcount{padding:0 5px;font-size:11px;line-height:20px;font-weight:500;color:var(--bt-ink-2);font-variant-numeric:tabular-nums;user-select:none}
.bt-task-arrow{width:20px;height:20px;display:inline-flex;align-items:center;justify-content:center;border:0;border-radius:999px;background:transparent;color:var(--bt-ink-2);cursor:pointer;transition:background-color .12s ease,color .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-task-arrow:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-task-arrow:active{scale:.9}
.bt-task-arrow svg{width:12px;height:12px}

.bt-btask-title{font-size:15px;line-height:21px;font-weight:600;letter-spacing:-.012em;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-btask-reason{font-size:12.5px;line-height:18px;color:var(--bt-ink-2);overflow-wrap:anywhere}

/* Clean inset monospace command strip (zero card-in-card clutter) */
.bt-btask-cmd{display:flex;align-items:baseline;gap:8px;padding:8px 11px;border-radius:10px;background:var(--bt-island-well);border:.5px solid var(--bt-line);overflow-x:auto}
.bt-btask-cmd-tool{flex:none;font-size:10.5px;line-height:16px;font-weight:600;letter-spacing:.02em;color:var(--bt-ink-3);font-family:var(--bt-mono);user-select:none}
.bt-btask-cmd-code{flex:1 1 auto;min-width:0;font-size:12px;line-height:17px;color:var(--bt-ink);font-family:var(--bt-mono);white-space:pre-wrap;overflow-wrap:anywhere}

.bt-btask-desc{font-size:13px;line-height:19px;color:var(--bt-ink-2);white-space:pre-wrap;overflow-wrap:anywhere}
.bt-btask-err{font-size:12px;line-height:17px;color:var(--bt-danger);padding:7px 10px;border-radius:10px;background:var(--bt-danger-soft)}
.bt-btask-ok{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--bt-green)}
.bt-btask-ok svg{width:14px;height:14px}

/* Recessed liquid glass follow-up capsule */
.bt-btask-reply{display:flex;align-items:flex-end;gap:8px;margin-top:2px;padding:6px 6px 6px 13px;border:.5px solid var(--bt-line-2);border-radius:16px;background:var(--bt-island-well);transition:border-color .14s ease,background-color .14s ease}
.bt-btask-reply:focus-within{border-color:color-mix(in srgb,var(--bt-accent) 60%,transparent);background:var(--bt-island-well-focus)}
.bt-btask-input{flex:1 1 auto;min-width:0;max-height:76px;border:0;outline:0;background:none;color:var(--bt-ink);font:inherit;font-size:13px;line-height:18px;resize:none;padding:3px 0}
.bt-btask-input::placeholder{color:var(--bt-ink-3)}
.bt-btask-send{flex:none;width:26px;height:26px;border:0;border-radius:999px;display:inline-flex;align-items:center;justify-content:center;background:var(--bt-user);color:var(--bt-user-ink);cursor:pointer;transition:opacity .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-btask-send:hover:not(:disabled){opacity:.85}
.bt-btask-send:disabled{opacity:.28;cursor:default}
.bt-btask-send:active:not(:disabled){scale:.92}
.bt-btask-send svg{width:14px;height:14px}

/* Refined glass footer & airtight action buttons */
.bt-btask-foot{height:44px;padding:0 12px 0 16px;border-top:.5px solid var(--bt-line)}
.bt-btask-btn{height:28px;padding:0 13px;border-radius:999px;border:.5px solid var(--bt-line-2);background:var(--bt-island-btn);color:var(--bt-ink);font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color .14s ease,border-color .14s ease,opacity .12s ease,${spring(SPRING_TAP, 'scale')}}
.bt-btask-btn:not(.is-primary):not(.is-danger):hover:not(:disabled){background:var(--bt-island-btn-hover);border-color:var(--bt-line-2)}
.bt-btask-btn:active:not(:disabled){scale:.95}
.bt-btask-btn:disabled{opacity:.45;cursor:default}
.bt-btask-btn.is-primary{border-color:transparent;background:var(--bt-user);color:var(--bt-user-ink);box-shadow:var(--bt-island-btn-shadow)}
.bt-btask-btn.is-primary:hover:not(:disabled){background:var(--bt-user);color:var(--bt-user-ink);opacity:.84}
.bt-btask-btn.is-danger{color:var(--bt-danger);background:color-mix(in srgb,var(--bt-danger) 8%,transparent);border-color:color-mix(in srgb,var(--bt-danger) 24%,transparent)}
.bt-btask-btn.is-danger:hover:not(:disabled){background:color-mix(in srgb,var(--bt-danger) 14%,transparent);border-color:color-mix(in srgb,var(--bt-danger) 32%,transparent)}
body[data-ds-dark-theme] .bt-btask-btn.is-danger{color:var(--bt-danger);background:color-mix(in srgb,var(--bt-danger) 12%,transparent);border-color:color-mix(in srgb,var(--bt-danger) 28%,transparent)}
body[data-ds-dark-theme] .bt-btask-btn.is-danger:hover:not(:disabled){background:color-mix(in srgb,var(--bt-danger) 20%,transparent)}
.bt-task-foot-go{display:inline-flex;width:13px;height:13px;color:var(--bt-ink-3)}
.bt-task-foot-go svg{width:13px;height:13px}

/* Right-panel Read-only Task Reader (focused task-only activity log) */
.bt-tread{display:flex;flex-direction:column;height:100%;min-height:0}
.bt-tread-head{flex:none;padding:10px 14px 10px 10px;border-bottom:.5px solid var(--bt-line);display:flex;flex-direction:column;gap:6px}
.bt-tread-top{display:flex;align-items:center;gap:6px;min-width:0}
.bt-tread-back{flex:none;width:26px;height:26px}
.bt-tread-title{flex:1 1 auto;min-width:0;font-size:13.5px;line-height:18px;font-weight:600;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-tread-bar{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-left:6px;min-width:0}
.bt-tread-sub{display:flex;align-items:center;gap:5px;min-width:0;font-size:11px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-tread-sep{opacity:.55}
.bt-tread-controls{display:flex;align-items:center;gap:4px;flex:none}
.bt-tread-pill{flex:none;height:24px;padding:0 9px;border-radius:999px;border:.5px solid var(--bt-line);background:transparent;color:var(--bt-ink-2);font:inherit;font-size:11px;font-weight:500;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease}
.bt-tread-pill:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-tread-pill.is-on{background:var(--bt-active);color:var(--bt-ink);border-color:var(--bt-line-2)}
.bt-tread-pill.is-danger{color:var(--bt-danger);border-color:color-mix(in srgb,var(--bt-danger) 24%,transparent)}
.bt-tread-pill.is-danger:hover:not(:disabled){background:var(--bt-danger-soft)}
.bt-tread-pill:disabled{opacity:.45;cursor:default}
.bt-tread-err{margin:8px 14px 0;padding:8px 10px;border-radius:8px;background:var(--bt-danger-soft);color:var(--bt-danger);font-size:12px}
.bt-tread-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;padding:16px 16px 24px;display:flex;flex-direction:column;gap:12px}
.bt-tread-more{align-self:center;border:.5px solid var(--bt-line-2);border-radius:999px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:12px;padding:4px 12px;cursor:pointer}
.bt-tread-more:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-tread-empty{text-align:center;color:var(--bt-ink-3);font-size:13px;padding:36px 12px}
.bt-tread-brief{padding:10px 12px;border-radius:12px;background:color-mix(in srgb,var(--bt-ink) 4%,transparent);border:.5px solid var(--bt-line);display:flex;flex-direction:column;gap:4px}
.bt-tread-brief-from{font-size:11px;line-height:15px;font-weight:600;color:var(--bt-ink-2)}
.bt-tread-brief-text{font-size:12.5px;line-height:18px;color:var(--bt-ink);white-space:pre-wrap;overflow-wrap:anywhere}
.bt-tread-row{display:flex;flex-direction:column;gap:4px}
.bt-tread-row.is-user{align-items:stretch}
.bt-tread-user{padding:9px 12px;border-radius:12px;background:color-mix(in srgb,var(--bt-ink) 5%,transparent);border:.5px solid var(--bt-line);color:var(--bt-ink);font-size:13px;line-height:19px;white-space:pre-wrap;overflow-wrap:anywhere}
.bt-tread-bot{color:var(--bt-ink);font-size:13px;line-height:20px;overflow-wrap:anywhere}
.bt-tread-steps{display:flex;flex-direction:column;gap:4px;padding:6px 0}
.bt-tread-step{display:flex;align-items:center;gap:7px;padding:4px 9px;border-radius:8px;background:var(--bt-hover);font-size:11.5px;line-height:16px;color:var(--bt-ink-2)}
.bt-tread-step-dot{flex:none;width:5px;height:5px;border-radius:50%;background:var(--bt-green)}
.bt-tread-step[data-ok=false] .bt-tread-step-dot{background:var(--bt-danger)}
.bt-tread-step-name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;color:var(--bt-ink-2)}
.bt-tread-event{align-self:center;font-size:11px;color:var(--bt-ink-3);padding:2px 8px}
.bt-tread-live{display:inline-flex;align-items:center;gap:8px;align-self:flex-start;padding:6px 10px;border-radius:999px;background:var(--bt-hover);font-size:12px;line-height:16px;color:var(--bt-ink-2)}

/* Dedicated Tasks tab inside DetailsDrawer (clean borderless-hover rows) */
.bt-drawer-tasks{display:flex;flex-direction:column;gap:18px}
.bt-tlist-group{display:flex;flex-direction:column;gap:4px}
.bt-tlist-head{display:flex;align-items:center;justify-content:space-between;padding:0 2px 2px}
.bt-tlist-head .bt-section-title{margin:0}
.bt-tlist-count{font-size:11px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums}
.bt-tlist{display:flex;flex-direction:column;gap:2px;margin:0 -8px}
.bt-tlist-row{box-sizing:border-box;width:100%;display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:12px;cursor:pointer;transition:background-color .12s ease}
.bt-tlist-row:hover{background:var(--bt-hover)}
.bt-tlist-row:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-tlist-dot{margin-top:1px}
.bt-tlist-main{flex:1 1 auto;min-width:0;display:flex;flex-direction:column;gap:2px}
.bt-tlist-title-row{display:flex;align-items:center;gap:6px;min-width:0}
.bt-tlist-title{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-tlist-sub{display:flex;align-items:center;gap:5px;font-size:11px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap;overflow:hidden}
.bt-task-row-time{font-variant-numeric:tabular-nums}
.bt-task-row-stop{flex:none;height:24px;padding:0 10px;border:.5px solid var(--bt-line-2);border-radius:999px;background:transparent;color:var(--bt-ink-2);font:inherit;font-size:11px;font-weight:500;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease}
.bt-task-row-stop:hover:not(:disabled){background:var(--bt-danger-soft);color:var(--bt-danger);border-color:color-mix(in srgb,var(--bt-danger) 28%,transparent)}
.bt-task-row-stop:disabled{opacity:.45;cursor:default}
.bt-tlist-go{flex:none;display:inline-flex;color:var(--bt-ink-3);opacity:.6;transition:opacity .12s ease,transform .12s ease}
.bt-tlist-row:hover .bt-tlist-go{opacity:1;transform:translateX(1px)}

/* Keep the original action labels in place while Threadbear acknowledges a write. */
:where(.bt-task-island-surface) button[aria-busy=true]{position:relative}
:where(.bt-task-island-surface) button[aria-busy=true]::after{content:"";position:absolute;top:-3px;right:-3px;width:8px;height:8px;border:1px solid var(--bt-line-2);border-top-color:var(--bt-accent);border-radius:50%;animation:bt-task-pending .75s linear infinite}
@keyframes bt-task-pending{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.bt-task-bar,.bt-task-panel{animation:none!important}:where(.bt-task-island-surface) button[aria-busy=true]::after{animation:none}}

@media (prefers-reduced-motion:reduce){.bt-task-bar .bt-goal-chev svg{transition:none!important}}
`

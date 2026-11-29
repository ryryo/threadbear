# Picture in picture: sampled stills for the selected Browser page

This is the focused port of T3 Code's **screenshot** picture-in-picture, not
its live mini-player. It is a new module beside `browser_direct`'s screenshot
and full-page capture paths; nothing here is a second capture engine.

The person opens it from the Browser tab bar's compact picture-in-picture
button for the page on show. There is no Runner-facing `browserDirect`
operation and no agent command for it. The automation-only app seam is the
existing `webPanel` automation, and it samples the selected exact page without
opening a window or taking the keyboard.

## Reference behavior

The ported behavior is MIT-licensed T3 Code:
`docs/third-party/t3-code-MIT.txt`, with the notice repeated at the top of each
Rust file. T3 Code `c2fcbd79523e0731a6d0ed354c3ec1e36713bb88`,
`apps/desktop/src/preview/Manager.ts`:

- `PICTURE_IN_PICTURE_FRAME_INTERVAL_MS` is `ceil(1000 / 12)` (84 ms).
- JPEG quality 80.
- `capturePreviewFrame` rechecks the tab/webContents and document, fingerprints
  the raw bitmap before JPEG/base64/IPC, and skips an unchanged frame.
- `openPictureInPicture` creates a separate image-only window, always on top
  and floating, shows it with `showInactive`, and closes it with the session or
  the tab.
- `fitPictureInPictureContentSize` keeps the window area, fits the still's
  aspect, and keeps a minimum content size.

The live `ThreadPreviewMiniPlayer` in T3 `46c0db9b` is a different feature: it
moves/renders a live `BrowserSurfaceSlot` and needs native view reparenting
plus exclusive input/focus ownership. That is **not** this feature and is not
implemented.

## What this controller owns

`mod.rs` is pure policy with no CEF, GPUI or task, and carries the pure tests.
The CEF, session and window adapters are macOS-only, matching the existing
direct screenshot path.

- One exact `thread/tab`, load generation, address, control generation and
  input stamp.
- 4 fps default at quality 70, backing off to 1 fps after an unchanged still,
  clamped to T3's 12 fps ceiling; 2 MiB, 8192-edge and 16 MP caps; one q40
  retry for an oversize still.
- FNV dedupe of encoded JPEG bytes before decode, image upload and redraw.
- Stop on window close, tab close, conversation removal, navigation, loading,
  protection (human control, annotation, inspector, an unconfirmed earlier
  action, or native keyboard focus) or a changed input count.
- T3's `fitPictureInPictureContentSize`, with a bounded maximum edge, applied
  to the picture window only.
- One window id for the session; cleanup returns/closes exactly that window.

`cef.rs` is the real CEF adapter. It reads the same `PanelPage` / `TabControl`
fields as the existing screenshot path, runs the same strict `known_document`
walk before and after every still, holds the existing `CaptureLease` and the
per-tab command slot, and calls the existing
`devtools` / `Page.captureScreenshot` bridge. It never calls `set_hidden`,
`focus`, `select`, `set_parent`, `set_muted`, `begin_direct_action`, a native
input method or a scroll method. The person's window and the automation
sample use the same `capture_once`; there is no second capture stack.

`window.rs` is the image-only GPUI adapter. It uses the verified
`gpui_kit::open_window` / `Context` deref-to-`App` APIs, `WindowKind::Floating`
and `focus: false`; the image goes through `fit_picture::bytes_source`, the
existing picture budget. It is hidden when the app is in
`THREADBEAR_KEEP_BEHIND` unseen mode. It resizes with
`Window::viewport_size` and `Window::resize` only when the still aspect
changes, and skips captures while the window is minimized or hidden after the
first frame.

`session.rs` is the main-thread registry: one `Running` per exact
`thread/tab`, one window, one controller. Closing the window stops capture;
closing the session or its tab/conversation removes the entry and closes the
window after the current app update (`App::defer`). A finished loop removes its
running entry and leaves a bounded ended status (at most eight) that `status`
reports once with `open: false`.

## Lifetimes and protection

- **Window:** the PiP window's close ends the loop and removes the session.
- **Tab:** `browser_close` calls `picture_in_picture::close` before the tab is
  removed.
- **Conversation:** `browser_forget_thread` closes each tab, so its PiP closes
  with it.
- **Navigation/loading:** the controller compares the exact load generation,
  address, control generation and inputs; a change stops the loop before a
  frame is shown, and `known_document` must still hold after capture.
- **Protection:** human control, page comments, the inspector, an unconfirmed
  earlier mutation and native keyboard focus are refused at the menu and stop
  an open session.
- **Preserved:** the source tab stays selected, placed, foreground and hidden
  as it was; the AppKit keyboard and the chat draft are untouched. No live
  view is moved or reparented.

## Integration

The GPUI Browser tab bar in `agent_browser.rs` has a compact picture button
next to Inspect. At the click it captures the exact selected page's load and
address witness, defers the window open, and rechecks the selection, page and
document before opening. The `web_panels.rs` helpers are the exact-page state,
open and close seam; `browser_direct.rs` only declares the module. No
Runner-facing command or raw CDP route is added.

The automation-only `webPanel` seam is:

```json
{"cmd":"webPanel","do":"picture-in-picture","operation":"route|sample|close|status","key":"browser:<thread>:<tab>"}
```

`route` answers `{available, reason}`. `sample` returns the actual bounded
still `{format:"jpeg", width, height, bytes, quality}`. `close` and `status`
are the session controls. There is deliberately no automation `open`.

## Signed fixture and `THREADBEAR_KEEP_BEHIND`

`features/browser-tab-controls.feature` has the scenario, held with
`@gpui-pending` for the signed actual run rather than the background suite.
It selects the existing local two-tab fixture and uses `route` and `sample`, so
the app stays kept behind and the installed app, keyboard and unrelated
windows are untouched. The sample is the real CEF JPEG through the same
controller.

The native floating window is a **separate** check on a visible isolated Mac:
open it from the Browser tab bar for the selected local fixture, confirm the
image and sizing, then close it and confirm capture stops. The kept-behind
fixture never opens that window, because a floating panel could cover
unrelated work in the isolated Mac mode.

## Deliberately absent

- Live in-chat floating / the T3 mini-player, which needs native view
  reparenting and exclusive input/focus ownership.
- Recording, PDF, full-page, file/storage or any new persistence.
- Any change to the page's URL, selection, focus, hidden/mute state, zoom,
  environment, cookies or profile.

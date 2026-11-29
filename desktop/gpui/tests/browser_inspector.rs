// W04's routing fixture for the human-only Browser inspector.
//
// It includes the routing module directly, as `browser_file_host.rs` includes
// its module, so it builds the pure decision without the app or a live CEF
// page. The fake page records show/close calls instead of opening a window:
// no real DevTools window is created and no screen or keyboard focus moves.
//
// What this cannot prove is the pinned CEF window itself. A Mac with the web
// runtime still needs one manual check: open an ordinary Browser page, choose
// Inspect, confirm the DevTools window belongs only to that page, switch tabs
// and check it closes, then close its tab and check it disappears. That check
// is kept out of this fixture because it must not take a real screen.
//
//   cd desktop && cargo test --test browser_inspector

#![cfg(target_os = "macos")]

#[path = "../src/web_panels/browser_inspector.rs"]
mod browser_inspector;

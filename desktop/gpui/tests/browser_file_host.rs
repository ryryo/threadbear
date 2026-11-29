// The focused tests for W06's GPUI file host. They live in the module itself
// so the parent can wire `web_panels.rs` once; this target compiles the same
// file without touching that parent-owned declaration.
//
//   cd desktop && cargo test --test browser_file_host
#![cfg(target_os = "macos")]

#[path = "../src/web_panels/browser_file_host.rs"]
mod browser_file_host;

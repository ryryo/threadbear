// The private browser-owned identity of one file input, resolved immediately
// before the native click.
//
// `Page.fileChooserOpened` is a passive DevTools event, not an interception:
// it names the frame and the browser-owned backend node that asked for the
// chooser. The app still sends the same native click and still needs CEF's
// `on_file_dialog`; this module only supplies the exact identity the page's
// own callback cannot.
#![cfg(target_os = "macos")]

use super::devtools_timeout;
use gpui_kit::AsyncApp;
use serde_json::json;
use std::time::{Duration, Instant};
use threadbear_web::PanelPage;

/// The exact main frame and backend node at the target point.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Target {
    pub(crate) frame: String,
    pub(crate) backend: i64,
}

/// Resolves the main-frame id and the browser-owned node at `(x, y)`, then
/// enables the passive event. All three calls share one bounded deadline;
/// every failure refuses before the click rather than opening a broader path.
pub(super) async fn prepare(
    page: &PanelPage,
    x: f64,
    y: f64,
    remaining: u64,
    cx: &AsyncApp,
) -> Result<Target, String> {
    if remaining == 0 {
        return Err("The file offer expired before its witness could be armed.".to_owned());
    }
    let budget = Duration::from_millis(remaining.min(4_000));
    let deadline = Instant::now()
        .checked_add(budget)
        .unwrap_or_else(Instant::now);
    if devtools_until(
        page,
        "Page.enable",
        json!({"enableFileChooserOpenedEvent": true}),
        deadline,
        cx,
    )
    .await
    .is_none()
    {
        return Err("The page's file-chooser observer could not be enabled.".to_owned());
    }
    // Enable first, then make two browser round trips before arming. An event
    // from a chooser already in flight is delivered while no probe exists and
    // is ignored, rather than being mistaken for this click.
    let tree = devtools_until(page, "Page.getFrameTree", json!({}), deadline, cx)
        .await
        .ok_or_else(|| "The page's frame identity could not be read.".to_owned())?;
    let frame = tree["frameTree"]["frame"]["id"]
        .as_str()
        .filter(|frame| !frame.is_empty())
        .ok_or_else(|| "The page has no exact main-frame identity.".to_owned())?
        .to_owned();
    if !x.is_finite() || !y.is_finite() || x < 0.0 || y < 0.0 {
        return Err("The file input has no finite viewport point.".to_owned());
    }
    let node = devtools_until(
        page,
        "DOM.getNodeForLocation",
        json!({"x": x.round() as i64, "y": y.round() as i64, "includeUserAgentShadowDOM": false}),
        deadline,
        cx,
    )
    .await
    .ok_or_else(|| "The file input's browser node could not be verified.".to_owned())?;
    let node_frame = node["frameId"]
        .as_str()
        .filter(|frame| !frame.is_empty())
        .ok_or_else(|| "The file input has no exact frame identity.".to_owned())?;
    if node_frame != frame.as_str() {
        return Err("The file input is not in the page's main frame.".to_owned());
    }
    let backend = node["backendNodeId"]
        .as_i64()
        .filter(|backend| *backend > 0)
        .ok_or_else(|| "The file input has no exact browser node identity.".to_owned())?;
    Ok(Target { frame, backend })
}

async fn devtools_until(
    page: &PanelPage,
    method: &str,
    params: serde_json::Value,
    deadline: Instant,
    cx: &AsyncApp,
) -> Option<serde_json::Value> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return None;
    }
    devtools_timeout(page, method, params, cx, remaining).await
}

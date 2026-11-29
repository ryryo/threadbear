// The CEF/GPUI adapter for the picture-in-picture controller.
//
// It reads the existing Page/TabControl ownership fields and asks the same
// `Page.captureScreenshot` DevTools route the Browser screenshot already uses.
// It does not select, focus, hide, show, mute, scroll, resize or send input to
// the page. The controller decides whether a frame may be delivered; this file
// only turns a DevTools reply into a validated `Captured` still; the session
// attaches the post-capture observation.
//
// Adapted from T3 Code's `capturePreviewFrame` at
// c2fcbd79523e0731a6d0ed354c3ec1e36713bb88
// (`apps/desktop/src/preview/Manager.ts`): bounded interval, JPEG quality,
// tab/document recheck and skipping unchanged frames.
// Copyright (c) 2026 T3 Tools Inc. (MIT; docs/third-party/t3-code-MIT.txt).

use super::{Observation, Owner, Policy};
use gpui_kit::AsyncApp;
use serde_json::{json, Value};
use threadbear_core::folders::{base64_decode, picture_size};
use threadbear_web::PanelPage;

/// A validated JPEG still before its post-capture observation is attached.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Captured {
    pub(super) jpeg: Vec<u8>,
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) quality: u8,
}

/// The exact state the existing direct commands check. `protected` is
/// `browser_direct::blocked` (human control, annotation, the inspector and
/// native keyboard focus in the page) plus an unconfirmed earlier action.
/// `busy` is the existing per-tab command slot.
pub(super) fn observe(
    owner: &Owner,
    page: &PanelPage,
    control: &super::super::TabControl,
) -> Observation {
    let address = page.address();
    let web_page = super::super::web_url(&address);
    Observation {
        owner: owner.clone(),
        document: u64::from(page.loads()),
        url: address,
        generation: control.generation.get(),
        inputs: page.input_count(),
        closed: control.closed.get(),
        protected: control.human.get()
            || control.annotating.get()
            || control.inspected.get()
            || control.uncertain.get().is_some()
            || page.has_keyboard(),
        loading: page.loading(),
        busy: control.active() || control.mutating(),
        web_page,
    }
}

/// The same strict document walk the existing screenshot path runs: a page
/// with a closed component or a document that cannot be safely inspected is
/// not captured. Called before and after each still.
pub(super) async fn screenshot_gate(
    page: &PanelPage,
    control: &super::super::TabControl,
    cx: &AsyncApp,
) -> Option<Value> {
    use super::super::{create_world, eval, known_document, SCREENSHOT_GATE, SCRIPT};

    let loads = page.loads();
    if !known_document(page, cx).await {
        return None;
    }
    let world = match control
        .world
        .get()
        .filter(|(generation, _)| *generation == loads)
    {
        Some((_, world)) => world,
        None => {
            let world = create_world(page, cx).await?;
            eval(page, world, SCRIPT, cx).await?;
            if page.loads() != loads {
                return None;
            }
            control.world.set(Some((loads, world)));
            world
        }
    };
    let result = eval(page, world, SCREENSHOT_GATE, cx).await?;
    (page.loads() == loads && result["status"] == "done").then_some(result)
}

/// One still through the existing DevTools bridge. The controller's `Policy`
/// supplies the JPEG quality and byte cap; the bridge's own 3 MiB reply cap
/// and four-second timeout still apply.
pub(super) async fn capture_jpeg(
    page: &PanelPage,
    policy: &Policy,
    cx: &AsyncApp,
) -> Option<Captured> {
    // A large or high-DPI page can exceed the byte cap at quality 70. Try
    // once more at 40 before giving up; a malformed reply is not retried.
    let mut quality = policy.jpeg_quality();
    loop {
        let params = json!({
            "format": "jpeg",
            "quality": quality,
            "captureBeyondViewport": false,
        });
        let value = super::super::devtools(page, "Page.captureScreenshot", params, cx).await?;
        let data = value.get("data")?.as_str()?;
        // Refuse a base64 reply that cannot fit the frame cap before decoding.
        let encoded_limit = policy.max_frame_bytes().saturating_mul(4) / 3 + 8;
        if data.len() <= encoded_limit {
            let jpeg = base64_decode(data)?;
            if jpeg.len() <= policy.max_frame_bytes() {
                let (width, height) = picture_size(&jpeg)?;
                return Some(Captured {
                    jpeg,
                    width,
                    height,
                    quality,
                });
            }
        }
        if quality <= 40 {
            return None;
        }
        quality = 40;
    }
}

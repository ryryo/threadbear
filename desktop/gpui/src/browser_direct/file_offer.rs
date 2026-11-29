// The typed `file_offer` Browser operation.
//
// It is the only agent path that may arm a file-offer capability. It reads the
// fixed CEF page and live main-frame document *before* dispatch, resolves one
// fresh snapshot reference to an `input[type=file]` through the same native
// pointer ownership, viewport, stability, hit-target and human-input gates as
// a click, arms that exact document, then sends the native left click. CEF
// enters `on_file_dialog` from that click and reports the exact chooser
// witness. A click alone is not success.
#![cfg(target_os = "macos")]

use super::{AsyncApp, Request, TabControl};
use crate::web_panels::browser_file::BrowserFileHostSlot;
use futures::channel::oneshot;
use std::sync::Arc;
use std::time::{Duration, Instant};
use threadbear_web::{ChooserId, NativeChooserMode, PanelPage};

/// Chromium returns before CEF for a hidden WebContents (`RunFileChooser`),
/// so a hidden page cannot produce the exact chooser. Refuse before any
/// native input rather than click and later report an uncertain outcome.
const HIDDEN_FILE_OFFER: &str =
    "Open this Browser tab before asking for a file; Chromium does not let a hidden tab open a file chooser.";

pub(crate) async fn dispatch(
    request: &Request,
    page: &std::rc::Rc<PanelPage>,
    control: &std::rc::Rc<TabControl>,
    reference: &str,
    host: Arc<BrowserFileHostSlot>,
    cx: &AsyncApp,
) -> serde_json::Value {
    page.reset_file_chooser_observation();
    if reference.is_empty() || reference.len() > 80 || reference.chars().any(char::is_control) {
        return super::denied("The file reference is malformed.");
    }
    if page.hidden() {
        return super::denied(HIDDEN_FILE_OFFER);
    }
    let Some(page_id) = page.file_page_id() else {
        return super::denied("The Browser page has no fixed file identity.");
    };
    let Some(document) = page.file_document_id() else {
        return super::denied("The Browser page has no live document identity.");
    };
    let remaining = request.deadline.saturating_sub(super::millis());
    if remaining == 0 {
        return super::denied("The file offer expired before dispatch.");
    }
    let deadline = Instant::now()
        .checked_add(Duration::from_millis(remaining))
        .unwrap_or_else(Instant::now);
    let request_id = request.id.clone();
    let arm_host = host.clone();
    let arm_page = page.clone();
    let mut armed = Armed(Some((host.clone(), page.clone())));
    let (witness_tx, witness_rx) = oneshot::channel();
    let result = super::native_pointer::dispatch_file_offer(
        request,
        page,
        control,
        reference,
        cx,
        move |multiple, target| {
            if arm_page.hidden() {
                return Err(HIDDEN_FILE_OFFER.to_owned());
            }
            if arm_page.file_page_id() != Some(page_id)
                || arm_page.file_document_id() != Some(document)
            {
                return Err("The page document changed before the file offer.".to_owned());
            }
            if arm_page.pending_dialog().is_some() {
                return Err("The page has an open dialog; answer it first.".to_owned());
            }
            let mode = if multiple {
                NativeChooserMode::OpenMultiple
            } else {
                NativeChooserMode::Open
            };
            arm_page
                .arm_file_chooser_probe(&target.frame, target.backend, mode, document, deadline)
                .map_err(|reason| {
                    format!("The exact file chooser witness could not be armed: {reason}")
                })?;
            if let Err(refusal) =
                arm_host.arm(&request_id, page_id, document, mode, deadline, witness_tx)
            {
                arm_page.disarm_file_chooser_probe();
                return Err(refusal.as_str().to_owned());
            }
            Ok(())
        },
    )
    .await;
    if result["status"].as_str() == Some("not_executed") {
        // No native input was sent, so this is a genuine before-dispatch
        // refusal. Drop any arm made immediately before the gate returned.
        armed.0 = None;
        page.disarm_file_chooser_probe();
        host.disarm();
        return result;
    }
    // Keep the command's existing reply margin. Waiting to the last
    // millisecond lets execute() return after the request has expired, and
    // receive() then drops the result instead of reporting the precise
    // uncertainty. A successful witness still wins immediately.
    let receipt = request
        .deadline
        .saturating_sub(super::REPLY_MARGIN_MS)
        .saturating_sub(super::millis());
    let witness = wait_for_witness(witness_rx, receipt, cx).await;
    if let Some(id) = witness {
        // CEF consumed the exact capability and admitted this offer.
        armed.0 = None;
        let mut result = result;
        result["status"] = serde_json::json!("done");
        result["offered"] = serde_json::json!(true);
        result["offer"] = serde_json::json!(format!("chooser-{}", id.serial()));
        return result;
    }
    armed.0 = None;
    page.disarm_file_chooser_probe();
    host.disarm();
    if result["status"].as_str() != Some("done") {
        // The native click may have reached the page. Keep its uncertainty;
        // never turn it into a false before-dispatch denial.
        return result;
    }
    serde_json::json!({
        "status": "outcome_unknown",
        "reason": "The click may have reached the page, but no exact CEF chooser was observed. The unused file capability was cleared.",
    })
}

struct Armed(Option<(Arc<BrowserFileHostSlot>, std::rc::Rc<PanelPage>)>);

impl Drop for Armed {
    fn drop(&mut self) {
        if let Some((host, page)) = self.0.take() {
            // A cancelled command or an early return must never leave an
            // unconsumed capability or a page-side probe armed.
            page.disarm_file_chooser_probe();
            host.disarm();
        }
    }
}

async fn wait_for_witness(
    rx: oneshot::Receiver<ChooserId>,
    remaining: u64,
    cx: &AsyncApp,
) -> Option<ChooserId> {
    use futures::{pin_mut, FutureExt};

    let wait = async move { rx.await.ok() }.fuse();
    // The caller passes the request's bounded receipt deadline, already inside
    // the normal reply margin. It is not extended and no second offer is made;
    // the exact passive event and the CEF callback may arrive on different
    // pipes, so a fixed 750 ms was shorter than the bounded receipt window the
    // command already owns.
    let timeout = cx
        .background_executor()
        .timer(Duration::from_millis(remaining.max(1)))
        .fuse();
    pin_mut!(wait, timeout);
    futures::select_biased! {
        found = wait => found,
        _ = timeout => None,
    }
}

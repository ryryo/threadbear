// The typed `file_offer` Browser operation.
//
// The agent supplies one fresh snapshot ref. The app resolves that exact
// visible file input through the existing native ownership/geometry gates and
// the existing isolated world, shows its own visible one-use offer, and lets the
// person choose through the ordinary picker. No native click and no CEF
// `OnFileDialog` callback are used, so the old ordering race is gone.
#![cfg(target_os = "macos")]

use super::{exact_file, AsyncApp, Request, TabControl};
use crate::web_panels::browser_file::BrowserFileHostSlot;
use std::sync::Arc;
use threadbear_web::NativeChooserMode;

const HIDDEN_FILE_OFFER: &str = "Open this hidden tab in the Browser before asking for a file.";

pub(crate) async fn dispatch(
    request: &Request,
    page: &std::rc::Rc<threadbear_web::PanelPage>,
    control: &std::rc::Rc<TabControl>,
    reference: &str,
    host: Arc<BrowserFileHostSlot>,
    cx: &AsyncApp,
) -> serde_json::Value {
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
    if page.file_offer().is_some() {
        return super::denied("A file offer is already waiting for this Browser tab.");
    }
    if let Err(refusal) = host.ensure_can_offer(document) {
        return super::denied(match refusal {
            crate::web_panels::browser_file_host::Refusal::AlreadyFinished =>
                "This document already received a file choice. Open a new document before asking again.",
            _ => "A file offer is already in progress on this Browser tab.",
        });
    }
    let remaining = request.deadline.saturating_sub(super::millis());
    if remaining == 0 {
        return super::denied("The file offer expired before dispatch.");
    }
    let deadline = std::time::Instant::now()
        .checked_add(std::time::Duration::from_millis(remaining))
        .unwrap_or_else(std::time::Instant::now);
    let mut target =
        match exact_file::resolve(request, page, control, reference, deadline, cx).await {
            Ok(target) => target,
            Err(reason) => return super::denied(&reason),
        };
    if request.expired() || !target.is_current(cx) {
        exact_file::release_now(page, target.object(), target.group());
        return super::denied("The page changed before the file offer.");
    }
    let mode = if target.multiple() {
        NativeChooserMode::OpenMultiple
    } else {
        NativeChooserMode::Open
    };
    let view = match page.open_exact_file_offer(mode, target.origin(), "", deadline) {
        Ok(view) => view,
        Err(reason) => {
            exact_file::release_now(page, target.object(), target.group());
            return super::denied(&reason);
        }
    };
    if view.id.page() != page_id || view.id.document() != document {
        exact_file::release_now(page, target.object(), target.group());
        let _ = page.cancel_file_offer(view.id);
        return super::denied("The page changed before the file offer.");
    }
    target.set_deadline(view.deadline);
    if let Err(refusal) = host.open_exact(&request.id, view.id, &target) {
        exact_file::release_now(page, target.object(), target.group());
        let _ = page.cancel_file_offer(view.id);
        return super::denied(refusal.as_str());
    }
    cx.update(|cx| {
        if let Some(panels) = crate::web_panels::panels(cx) {
            panels.update(cx, |_, cx| cx.notify());
        }
    });
    serde_json::json!({
        "status": "done",
        "offered": true,
        "offer": format!("chooser-{}", view.id.serial()),
    })
}

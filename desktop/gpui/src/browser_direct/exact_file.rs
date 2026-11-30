//! The production exact-node file offer.
//!
//! The agent supplies one fresh snapshot ref. The existing native-pointer
//! ownership, viewport, stability and hit-target gates prove that ref. The
//! internal `threadbear-direct` control.js action then returns the actual
//! admitted ref's HTMLInputElement from its own refs map, in the same isolated
//! runtime context. The app shows its own visible offer, the person picks
//! through the ordinary picker, and only after a synchronous final recheck
//! does this module send one fixed `DOM.setFileInputFiles` to that object.
//!
//! `Target` is plain `Send` data for the CEF-side host mutex. It holds the
//! originating Rc identities only as equality stamps; it never dereferences
//! them or calls a page from a CEF callback. The current GPUI page is obtained
//! again with `cx.update` at each assignment/cancel point.
#![cfg(target_os = "macos")]

use super::{blocked, devtools_timeout, AsyncApp, Busy, Request, TabControl};
use futures::{pin_mut, FutureExt};
use serde_json::{json, Value};
use std::rc::Rc;
use std::time::{Duration, Instant};
use threadbear_web::{DocumentId, PageId, PanelPage};

const TIMEOUT: Duration = Duration::from_secs(4);

/// A before-dispatch refusal may remove this selection's staged copy. A reply
/// timeout or protocol error after the fixed set was sent is ambiguous and
/// keeps the staged path until the owning document is cleaned.
pub(crate) struct AssignFailure {
    pub(crate) dispatched: bool,
}

/// Plain Send data. `page_ptr`/`control_ptr` are equality-only `Rc` stamps.
#[derive(Clone)]
pub(crate) struct Target {
    thread: String,
    tab: String,
    page: PageId,
    page_ptr: usize,
    control_ptr: usize,
    generation: u64,
    document: DocumentId,
    loads: u32,
    inputs: u64,
    address: String,
    origin: String,
    object: String,
    group: String,
    multiple: bool,
    deadline: Instant,
}

impl Target {
    pub(crate) fn multiple(&self) -> bool {
        self.multiple
    }

    pub(crate) fn deadline(&self) -> Instant {
        self.deadline
    }

    pub(super) fn set_deadline(&mut self, deadline: Instant) {
        self.deadline = deadline;
    }

    pub(super) fn is_current(&self, cx: &AsyncApp) -> bool {
        current(self, cx).is_some()
    }

    pub(crate) fn origin(&self) -> &str {
        &self.origin
    }

    pub(crate) fn object(&self) -> &str {
        &self.object
    }

    pub(crate) fn group(&self) -> &str {
        &self.group
    }
}

/// Resolve the offered ref to one live input without clicking, opening a
/// picker or sending any file. The caller already holds the page/request gates
/// and is before the deadline.
pub(crate) async fn resolve(
    request: &Request,
    page: &Rc<PanelPage>,
    control: &Rc<TabControl>,
    reference: &str,
    deadline: Instant,
    cx: &AsyncApp,
) -> Result<Target, String> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Err("The file offer expired before its input could be resolved.".to_owned());
    }
    let Some(page_id) = page.file_page_id() else {
        return Err("The Browser page has no fixed file identity.".to_owned());
    };
    let Some(document) = page.file_document_id() else {
        return Err("The Browser page has no live document identity.".to_owned());
    };
    let loads = page.loads();
    let inputs = page.input_count();
    let address = page.address();
    let generation = control.generation.get();
    let group = format!("threadbear-exact-file-{}", page_id.get());
    // One live object group per page. A prior offer that CEF dropped without a
    // GPUI cancel is cleaned before this new object exists.
    release_group(page, &group, cx).await;
    let proof = super::native_pointer::file_ref(request, page, control, reference, cx).await?;
    if proof.epoch != generation || proof.address != address {
        return Err("The page changed while resolving the file input.".to_owned());
    }
    let origin = threadbear_core::browser_data::Origin::from_url(&address)
        .map_err(|_| "The page origin is unavailable.".to_owned())?
        .as_str()
        .to_owned();
    let call = json!({
        "action": "file_offer_object",
        "epoch": proof.epoch,
        "deadline": request.deadline,
        "ref": reference,
        "multiple": proof.multiple,
    });
    let expression = format!("globalThis.threadbearDirect?.({call}) ?? null");
    let seen = devtools_timeout(
        page,
        "Runtime.evaluate",
        json!({
            "contextId": proof.world,
            "expression": expression,
            "objectGroup": group.clone(),
            "returnByValue": false,
            "silent": true,
            "userGesture": false,
        }),
        cx,
        TIMEOUT,
    )
    .await
    .ok_or_else(|| "The file input's exact object is unavailable.".to_owned())?;
    if seen.get("exceptionDetails").is_some() {
        return Err("The file input's exact object is unavailable.".to_owned());
    }
    let Some(object) = seen["result"]["objectId"]
        .as_str()
        .filter(|id| !id.is_empty())
        .map(str::to_owned)
    else {
        return Err("The page did not admit this exact file input.".to_owned());
    };
    match valid(page, &object, proof.multiple, cx).await {
        Ok(true) => {}
        _ => {
            release(page, &object, &group, cx).await;
            return Err("The file input is not the exact visible file input.".to_owned());
        }
    }
    if control.generation.get() != generation
        || page.hidden()
        || page.file_page_id() != Some(page_id)
        || page.file_document_id() != Some(document)
        || page.loads() != loads
        || page.address().as_str() != address
    {
        release(page, &object, &group, cx).await;
        return Err("The page changed while resolving the file input.".to_owned());
    }
    Ok(Target {
        thread: request.thread.clone(),
        tab: request.tab.clone().unwrap_or_default(),
        page: page_id,
        page_ptr: Rc::as_ptr(page) as usize,
        control_ptr: Rc::as_ptr(control) as usize,
        generation,
        document,
        loads,
        inputs,
        address,
        origin,
        object,
        group,
        multiple: proof.multiple,
        deadline,
    })
}

/// Revalidate synchronously immediately before the one assignment. A
/// `dispatched: false` failure happened before the fixed set was sent; a
/// `dispatched: true` failure is ambiguous and the staged path is retained.
pub(crate) async fn assign(
    target: &Target,
    paths: &[String],
    cx: &AsyncApp,
) -> Result<(), AssignFailure> {
    let refused = || AssignFailure { dispatched: false };
    let Some((page, control)) = current(target, cx) else {
        return Err(refused());
    };
    if paths.is_empty() || (!target.multiple && paths.len() > 1) {
        release_now(page.as_ref(), target.object(), target.group());
        return Err(refused());
    }
    // The picker can outlive the original tool request. Acquire the same
    // per-tab guard that a fresh Browser mutation would use before the file
    // answer yields to CEF, and leave older queued work its place.
    if !control.waiting.borrow().is_empty() || control.busy.replace(true) {
        release_now(page.as_ref(), target.object(), target.group());
        return Err(refused());
    }
    control.mutation.set(true);
    page.block_browser_input(true);
    let _busy = Busy {
        control: control.clone(),
        page: page.clone(),
    };
    match valid(&page, target.object(), target.multiple, cx).await {
        Ok(true) => {}
        _ => {
            release_now(page.as_ref(), target.object(), target.group());
            return Err(refused());
        }
    }
    // No await from this synchronous owner/selection/control/document check to
    // the send below.
    if current(target, cx).is_none() {
        release_now(page.as_ref(), target.object(), target.group());
        return Err(refused());
    }
    let reply = page.devtools(
        "DOM.setFileInputFiles",
        json!({"objectId": target.object, "files": paths}),
    );
    let dispatched = AssignFailure { dispatched: true };
    let result = wait(reply, cx).await;
    release(&page, target.object(), target.group(), cx).await;
    result.map(|_| ()).map_err(|_| dispatched)
}

/// The only place a Target Rc stamp is compared. The returned Rc values are
/// the current GPUI-owned page/control, never derived from the target.
fn current(target: &Target, cx: &AsyncApp) -> Option<(Rc<PanelPage>, Rc<TabControl>)> {
    let (selected, page, control) = cx.update(|cx| {
        let selected = crate::web_panels::browser_selected(&target.thread, cx)?;
        let page = crate::web_panels::browser_tab_page(&target.thread, &target.tab, cx)?;
        let tab = crate::web_panels::browser_tab(&target.thread, &target.tab, cx)?;
        Some((selected, page, tab.control))
    })?;
    let same_page = Rc::as_ptr(&page) as usize == target.page_ptr;
    let same_control = Rc::as_ptr(&control) as usize == target.control_ptr;
    (Instant::now() < target.deadline
        && selected == target.tab
        && same_page
        && same_control
        && control.generation.get() == target.generation
        && !control.closed.get()
        && !blocked(&control, &page)
        && control.uncertain.get().is_none()
        && !page.hidden()
        && !page.loading()
        && page.pending_dialog().is_none()
        && page.file_page_id() == Some(target.page)
        && page.file_document_id() == Some(target.document)
        && page.loads() == target.loads
        && page.input_count() == target.inputs
        && page.address().as_str() == target.address)
        .then_some((page, control))
}

async fn valid(
    page: &PanelPage,
    object: &str,
    multiple: bool,
    cx: &AsyncApp,
) -> Result<bool, String> {
    let reply = devtools_timeout(
        page,
        "Runtime.callFunctionOn",
        json!({
            "objectId": object,
            "functionDeclaration": r#"function(multiple) {
                if (!(this instanceof HTMLInputElement) || this.type !== "file") return false;
                if (this.webkitdirectory || this.multiple !== multiple) return false;
                if (!this.isConnected || this.ownerDocument !== document || this.disabled) return false;
                const rect = this.getBoundingClientRect();
                if (rect.width <= 0 || rect.height <= 0) return false;
                const x = rect.left + rect.width / 2;
                const y = rect.top + rect.height / 2;
                const hit = document.elementFromPoint(x, y);
                return hit === this || this.contains(hit);
            }"#,
            "arguments": [{"value": multiple}],
            "returnByValue": true,
            "awaitPromise": false,
            "silent": true,
            "userGesture": false,
        }),
        cx,
        TIMEOUT,
    )
    .await
    .ok_or_else(|| "The exact file object did not answer.".to_owned())?;
    if reply.get("exceptionDetails").is_some() {
        return Ok(false);
    }
    Ok(reply["result"]["value"].as_bool() == Some(true))
}

async fn release_group(page: &PanelPage, group: &str, cx: &AsyncApp) {
    let _ = devtools_timeout(
        page,
        "Runtime.releaseObjectGroup",
        json!({"objectGroup": group}),
        cx,
        TIMEOUT,
    )
    .await;
}

async fn release(page: &PanelPage, object: &str, group: &str, cx: &AsyncApp) {
    let _ = devtools_timeout(
        page,
        "Runtime.releaseObject",
        json!({"objectId": object}),
        cx,
        TIMEOUT,
    )
    .await;
    release_group(page, group, cx).await;
}

pub(crate) fn release_now(page: &PanelPage, object: &str, group: &str) {
    let _ = page.devtools("Runtime.releaseObject", json!({"objectId": object}));
    let _ = page.devtools("Runtime.releaseObjectGroup", json!({"objectGroup": group}));
}

async fn wait(
    reply: futures::channel::oneshot::Receiver<Result<Value, String>>,
    cx: &AsyncApp,
) -> Result<Value, String> {
    let reply = reply.fuse();
    let timer = cx.background_executor().timer(TIMEOUT).fuse();
    pin_mut!(reply, timer);
    let answered = futures::select_biased! {
        result = reply => result,
        _ = timer => return Err("The file assignment did not answer.".to_owned()),
    };
    answered.map_err(|_| "The page went away.".to_owned())?
}

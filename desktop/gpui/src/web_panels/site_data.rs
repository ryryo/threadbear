//! A person's scoped site-data reset for one embedded Browser tab.
//!
//! The tab bar's button is enabled only for the selected, finished HTTP(S)
//! Browser page whose exact profile binding is exclusive: an isolated
//! temporary tab, or an app-owned named profile with exactly this one live
//! tab. The launcher/shared context is always refused. The action opens a
//! confirmation for the committed origin and profile; it takes no URL,
//! origin, storage key, cookie, credential or DevTools command from a caller.
//!
//! The only command this module sends is the fixed page-session
//! `Storage.clearDataForOrigin` with the exact origin and
//! [`SITE_DATA_CLEAR_TYPES`]. Chromium 156's handler maps that fixed list to
//! local storage (which also clears session storage), IndexedDB, service
//! workers and Cache Storage. It does not include cookies, file systems,
//! shader cache, `all` or the HTTP cache, and CEF 156 exposes no per-origin
//! HTTP cache clear. `RequestContext::clear_http_cache` is the whole-context
//! operation and this module never calls it.
//!
//! The witness is checked before the command and again after its reply. A
//! selection, frame, document, load, address, control generation, lease
//! instance or exclusivity change stops the command or makes the result
//! unconfirmed; it is never reported as success.
//!
//! Source: CEF 156.0.31 (`desktop/web/Cargo.toml`) is Chromium 156.0.8078.100.
//! Its `Storage.pdl` declares `clearDataForOrigin(origin, storageTypes)` and
//! `storage_handler.cc` maps `local_storage`, `indexeddb`,
//! `service_workers` and `cache_storage` to the storage-partition masks.
//! CEF's `RequestContext` binding has `clear_http_cache` only.

use std::collections::HashMap;
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::AsyncApp;
use serde_json::{json, Value};
use threadbear_core::browser_data::{Origin, SiteDataClearWitness, SITE_DATA_CLEAR_TYPES};
use threadbear_web::PanelPage;

const CLEAR_METHOD: &str = "Storage.clearDataForOrigin";
const CLEAR_TIMEOUT: Duration = Duration::from_secs(10);
const REPLY_LIMIT: usize = 64 * 1024;

/// Why the person's reset could not be planned or kept exact.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    RuntimeUnavailable,
    NoSuchTab,
    NotSelected,
    Closed,
    NotReady,
    NotWeb,
    NotBrowserPage,
    AgentBusy,
    InspectorOpen,
    SharedProfile,
    NotExclusive,
    NotClearable,
    Changed,
    Busy,
}

impl Refusal {
    /// A stable name for the automation route and its fixture.
    #[cfg(feature = "automation")]
    pub(crate) fn name(self) -> &'static str {
        match self {
            Self::RuntimeUnavailable => "RuntimeUnavailable",
            Self::NoSuchTab => "NoSuchTab",
            Self::NotSelected => "NotSelected",
            Self::Closed => "Closed",
            Self::NotReady => "NotReady",
            Self::NotWeb => "NotWeb",
            Self::NotBrowserPage => "NotBrowserPage",
            Self::AgentBusy => "AgentBusy",
            Self::InspectorOpen => "InspectorOpen",
            Self::SharedProfile => "SharedProfile",
            Self::NotExclusive => "NotExclusive",
            Self::NotClearable => "NotClearable",
            Self::Changed => "Changed",
            Self::Busy => "Busy",
        }
    }
}

/// The one confirmation/command in flight for a tab. A dialog claims this
/// before it opens; the command marks it sending; either the cancel or the
/// result releases it. A second click or confirm is refused rather than
/// opening another dialog or sending another command.
#[derive(Default)]
pub(crate) struct Gate {
    next: u64,
    entries: HashMap<(String, String), (u64, bool)>,
}

impl Gate {
    pub(crate) fn begin(&mut self, thread: &str, tab: &str) -> Option<u64> {
        let key = (thread.to_owned(), tab.to_owned());
        if self.entries.contains_key(&key) {
            return None;
        }
        self.next = self.next.wrapping_add(1).max(1);
        let token = self.next;
        self.entries.insert(key, (token, false));
        Some(token)
    }

    pub(crate) fn sending(&mut self, thread: &str, tab: &str, token: u64) -> bool {
        let key = (thread.to_owned(), tab.to_owned());
        match self.entries.get_mut(&key) {
            Some((current, sending)) if *current == token && !*sending => {
                *sending = true;
                true
            }
            _ => false,
        }
    }

    pub(crate) fn is_sending(&self, thread: &str, tab: &str, token: u64) -> bool {
        self.entries
            .get(&(thread.to_owned(), tab.to_owned()))
            .is_some_and(|(current, sending)| *current == token && *sending)
    }

    pub(crate) fn end(&mut self, thread: &str, tab: &str, token: u64) {
        let key = (thread.to_owned(), tab.to_owned());
        if self
            .entries
            .get(&key)
            .is_some_and(|(current, _)| *current == token)
        {
            self.entries.remove(&key);
        }
    }

    pub(crate) fn busy(&self, thread: &str, tab: &str) -> bool {
        self.entries
            .contains_key(&(thread.to_owned(), tab.to_owned()))
    }
}

/// The exact tab/page/profile/origin captured for the confirmation.
#[derive(Clone)]
pub(crate) struct Plan {
    pub(crate) thread: String,
    pub(crate) tab: String,
    pub(crate) profile_label: String,
    pub(crate) page: Rc<PanelPage>,
    pub(crate) witness: SiteDataClearWitness,
}

impl Plan {
    pub(crate) fn origin(&self) -> &Origin {
        self.witness.origin()
    }

    pub(crate) fn profile_label(&self) -> &str {
        &self.profile_label
    }
}

/// What happened to one confirmed reset. Only `Reset` is success.
pub(crate) enum Outcome {
    Reset,
    Refused(Refusal),
    Unconfirmed,
}

/// Revalidates the exact tab/page/profile/origin and sends the fixed command.
/// This never reads a storage value and never asks the page to clear anything
/// by script. A failed or late answer is `Unconfirmed`, not success.
pub(crate) async fn reset(plan: Plan, cx: &mut AsyncApp) -> Outcome {
    let fresh = cx.update(|cx| super::site_data_plan_for(&plan.thread, &plan.tab, cx));
    let fresh = match fresh {
        Ok(fresh) => fresh,
        Err(refusal) => return Outcome::Refused(refusal),
    };
    if fresh.witness != plan.witness || !Rc::ptr_eq(&fresh.page, &plan.page) {
        return Outcome::Refused(Refusal::Changed);
    }
    debug_assert_eq!(fresh.witness.storage_types(), SITE_DATA_CLEAR_TYPES);
    let params = json!({
        "origin": fresh.witness.origin().as_str(),
        "storageTypes": fresh.witness.storage_types(),
    });
    match devtools_timeout(&fresh.page, CLEAR_METHOD, params, cx, CLEAR_TIMEOUT).await {
        Some(Ok(_)) => {}
        Some(Err(_)) | None => return Outcome::Unconfirmed,
    }
    let after = cx.update(|cx| super::site_data_plan_for(&plan.thread, &plan.tab, cx));
    match after {
        Ok(after) if after.witness == plan.witness && Rc::ptr_eq(&after.page, &plan.page) => {
            Outcome::Reset
        }
        _ => Outcome::Unconfirmed,
    }
}

pub(super) async fn devtools_timeout(
    page: &PanelPage,
    method: &str,
    params: Value,
    cx: &AsyncApp,
    timeout: Duration,
) -> Option<Result<Value, String>> {
    use futures::{pin_mut, FutureExt};
    let reply = page.devtools_bounded(method, params, REPLY_LIMIT).fuse();
    let timer = cx.background_executor().timer(timeout).fuse();
    pin_mut!(reply, timer);
    futures::select_biased! { result = reply => result.ok(), _ = timer => None }
}

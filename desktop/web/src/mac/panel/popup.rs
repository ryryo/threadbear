//! Native popup children of one Browser panel page.
//!
//! The opener owns at most four accepted children for its whole life. CEF
//! gives each attempt a popup id before creation and each accepted child a
//! browser id after creation; those are different namespaces, so pending and
//! active cleanup are deliberately separate. No URL, page content, cookie,
//! credential or message payload is kept here.

use crate::panel_rules::site;
use cef::*;
use serde_json::{json, Value as Json};
use std::collections::HashMap;
use std::os::raw::c_int;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

pub(crate) const MAX_POPUPS_PER_OPENER: usize = 4;

static ACTIVE_POPUPS: AtomicUsize = AtomicUsize::new(0);
static CREATED_POPUPS: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct PopupSnapshot {
    pub pending: usize,
    pub active: usize,
    pub created: usize,
    pub native: usize,
    pub popup: bool,
    pub windowed: bool,
}

#[derive(Debug)]
struct PopupState<B> {
    pending: HashMap<i32, u64>,
    active: HashMap<i32, B>,
    created: usize,
    native: usize,
    last_popup: bool,
    last_windowed: bool,
    generation: u64,
    owner_invalidated: bool,
}

impl<B> Default for PopupState<B> {
    fn default() -> Self {
        Self {
            pending: HashMap::new(),
            active: HashMap::new(),
            created: 0,
            native: 0,
            last_popup: false,
            last_windowed: false,
            generation: 0,
            owner_invalidated: false,
        }
    }
}

impl<B: Clone> PopupState<B> {
    fn begin(&mut self, popup_id: i32) -> Option<u64> {
        if self.owner_invalidated
            || self.created + self.pending.len() >= MAX_POPUPS_PER_OPENER
            || self.pending.contains_key(&popup_id)
        {
            return None;
        }
        self.pending.insert(popup_id, self.generation);
        Some(self.generation)
    }

    fn aborted(&mut self, popup_id: i32) {
        self.pending.remove(&popup_id);
    }

    fn activate(
        &mut self,
        popup_id: i32,
        generation: u64,
        browser_id: i32,
        browser: B,
        popup: bool,
        windowed: bool,
    ) -> bool {
        let pending = self.pending.remove(&popup_id);
        if self.owner_invalidated
            || pending != Some(generation)
            || generation != self.generation
            || self.created >= MAX_POPUPS_PER_OPENER
        {
            return false;
        }
        self.created += 1;
        self.native += usize::from(popup && windowed);
        self.last_popup = popup;
        self.last_windowed = windowed;
        self.active.insert(browser_id, browser);
        true
    }

    fn finish(&mut self, browser_id: i32) -> bool {
        self.active.remove(&browser_id).is_some()
    }

    /// Starts a new opener-document generation. Active browsers are returned
    /// for closing; late creation callbacks from the old generation are
    /// rejected when they arrive.
    fn advance(&mut self) -> Vec<B> {
        self.generation = self.generation.wrapping_add(1);
        self.pending.clear();
        // A navigation makes a new opener document, with a new bounded
        // allowance. The old document's active children are still closed
        // below; their close callbacks remove them from `active`.
        self.created = 0;
        self.native = 0;
        self.last_popup = false;
        self.last_windowed = false;
        self.active.values().cloned().collect()
    }

    /// Ends this opener permanently (its tab/page is going away).
    fn invalidate_owner(&mut self) -> Vec<B> {
        self.owner_invalidated = true;
        self.advance()
    }

    fn snapshot(&self) -> PopupSnapshot {
        PopupSnapshot {
            pending: self.pending.len(),
            active: self.active.len(),
            created: self.created,
            native: self.native,
            popup: self.last_popup,
            windowed: self.last_windowed,
        }
    }
}

/// One opener's popup registry. The lock is never held while closing a
/// browser: CEF close callbacks can re-enter it synchronously.
pub(crate) struct PopupRegistry {
    state: Mutex<PopupState<Browser>>,
}

impl Default for PopupRegistry {
    fn default() -> Self {
        Self {
            state: Mutex::new(PopupState::default()),
        }
    }
}

impl PopupRegistry {
    pub fn begin(&self, popup_id: i32) -> Option<u64> {
        self.state
            .lock()
            .ok()
            .and_then(|mut state| state.begin(popup_id))
    }

    pub fn aborted(&self, popup_id: i32) {
        if let Ok(mut state) = self.state.lock() {
            state.aborted(popup_id);
        }
    }

    pub fn activate(&self, popup_id: i32, generation: u64, browser: Browser) -> bool {
        let id = browser.identifier();
        let popup = browser.is_popup() == 1;
        let windowed = browser
            .host()
            .map(|host| !host.window_handle().is_null())
            .unwrap_or(false);
        let accepted = self
            .state
            .lock()
            .map(|mut state| state.activate(popup_id, generation, id, browser, popup, windowed))
            .unwrap_or(false);
        if accepted {
            CREATED_POPUPS.fetch_add(1, Ordering::Relaxed);
            ACTIVE_POPUPS.fetch_add(1, Ordering::Relaxed);
        }
        accepted
    }

    pub fn finish(&self, browser_id: i32) {
        let finished = self
            .state
            .lock()
            .map(|mut state| state.finish(browser_id))
            .unwrap_or(false);
        if finished {
            ACTIVE_POPUPS.fetch_sub(1, Ordering::Relaxed);
        }
    }

    /// Starts a new opener-document generation and returns active browsers
    /// to close outside the lock. Entries stay present until CEF reports
    /// their close, so a failed close remains visible instead of forgotten.
    pub fn advance(&self) -> Vec<Browser> {
        self.state
            .lock()
            .map(|mut state| state.advance())
            .unwrap_or_default()
    }

    /// Marks this owner dead and returns active browsers to close outside
    /// the lock. Pending popup ids cannot create children after this.
    pub fn invalidate_owner(&self) -> Vec<Browser> {
        self.state
            .lock()
            .map(|mut state| state.invalidate_owner())
            .unwrap_or_default()
    }

    pub fn invalidated(&self) -> bool {
        self.state
            .lock()
            .map(|state| state.owner_invalidated)
            .unwrap_or(true)
    }

    pub fn snapshot(&self) -> PopupSnapshot {
        self.state
            .lock()
            .map(|state| state.snapshot())
            .unwrap_or_default()
    }
}

pub(crate) fn snapshot_json(snapshot: PopupSnapshot) -> Json {
    json!({
        "pending": snapshot.pending,
        "active": snapshot.active,
        "created": snapshot.created,
        "native": snapshot.native,
        "popup": snapshot.popup,
        "windowed": snapshot.windowed,
    })
}

pub(crate) fn runtime_json() -> Json {
    json!({
        "active": ACTIVE_POPUPS.load(Ordering::Relaxed),
        "created": CREATED_POPUPS.load(Ordering::Relaxed),
    })
}

/// The child may browse HTTP(S) across origins inside itself. Everything
/// else is cancelled; there is no system-browser handoff from a popup child.
fn child_main_frame_may_browse(url: &str) -> bool {
    site(url).is_some()
}

pub(crate) fn close_browser(browser: Browser) {
    if let Some(host) = browser.host() {
        host.close_browser(1);
    }
}

/// Makes CEF's native Alloy popup path: no parent view and no windowless or
/// external texture flags. CEF owns the resulting NSWindow.
pub(crate) fn native_window_info(window_info: &mut WindowInfo) {
    window_info.parent_view = std::ptr::null_mut();
    window_info.view = std::ptr::null_mut();
    window_info.windowless_rendering_enabled = 0;
    window_info.shared_texture_enabled = 0;
    window_info.external_begin_frame_enabled = 0;
    window_info.hidden = 0;
    window_info.runtime_style = RuntimeStyle::ALLOY;
}

pub(crate) fn client(registry: Arc<PopupRegistry>, popup_id: i32, generation: u64) -> Client {
    PopupClient::new(
        PopupRequests::new(),
        PopupLife::new(registry, popup_id, generation),
    )
}

wrap_client! {
    struct PopupClient {
        requests: RequestHandler,
        life: LifeSpanHandler,
    }

    impl Client {
        fn request_handler(&self) -> Option<RequestHandler> {
            Some(self.requests.clone())
        }
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(self.life.clone())
        }
    }
}

wrap_request_handler! {
    struct PopupRequests;

    impl RequestHandler {
        // The child is a bounded browsing window for HTTP(S), including the
        // cross-origin redirects sign-in providers use. Other schemes never
        // enter the system-browser path here; they are simply cancelled.
        fn on_before_browse(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            request: Option<&mut Request>,
            _user_gesture: c_int,
            _is_redirect: c_int,
        ) -> c_int {
            if !frame.is_some_and(|frame| frame.is_main() == 1) {
                return 0;
            }
            let url = request
                .map(|request| CefString::from(&request.url()).to_string())
                .unwrap_or_default();
            i32::from(!child_main_frame_may_browse(&url))
        }
    }
}

wrap_life_span_handler! {
    struct PopupLife {
        registry: Arc<PopupRegistry>,
        popup_id: c_int,
        generation: u64,
    }

    impl LifeSpanHandler {
        fn on_after_created(&self, browser: Option<&mut Browser>) {
            let Some(browser) = browser else { return };
            let browser = browser.clone();
            if !self
                .registry
                .activate(self.popup_id, self.generation, browser.clone())
            {
                close_browser(browser);
            }
        }

        // A popup child never gets a child of its own.
        fn on_before_popup(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: c_int,
            _target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            _user_gesture: c_int,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut c_int>,
        ) -> c_int {
            1
        }

        // Allow the person or the page to close this child window. This is
        // not the embedded panel's close path and can never be the app's main
        // window: CEF created the child as its own native window.
        fn do_close(&self, _browser: Option<&mut Browser>) -> c_int {
            0
        }

        fn on_before_close(&self, browser: Option<&mut Browser>) {
            if let Some(browser) = browser {
                self.registry.finish(browser.identifier());
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_and_active_ids_are_cleaned_separately() {
        let mut state = PopupState::<usize>::default();
        let first = state.begin(10).unwrap();
        let second = state.begin(11).unwrap();
        state.aborted(10);
        assert_eq!(state.pending.len(), 1);
        assert!(state.activate(11, second, 20, 7, true, true));
        assert!(!state.activate(10, first, 21, 8, true, true));
        assert_eq!(state.snapshot().pending, 0);
        assert_eq!(state.snapshot().active, 1);
        assert!(!state.finish(10));
        assert!(state.finish(20));
        assert_eq!(state.snapshot().active, 0);
    }

    #[test]
    fn one_opener_is_bounded_to_four_created_children() {
        let mut state = PopupState::<usize>::default();
        for index in 0..MAX_POPUPS_PER_OPENER {
            let popup_id = index as i32;
            let generation = state.begin(popup_id).unwrap();
            assert!(state.activate(
                popup_id,
                generation,
                100 + popup_id,
                popup_id as usize,
                true,
                true
            ));
        }
        assert!(state.begin(99).is_none());
        assert!(state.finish(100));
        assert!(
            state.begin(100).is_none(),
            "closing one does not reset the opener's lifetime bound"
        );
        assert_eq!(state.snapshot().created, MAX_POPUPS_PER_OPENER);
        state.advance();
        assert!(
            state.begin(101).is_some(),
            "a new opener document has its own bounded allowance"
        );
    }

    #[test]
    fn owner_invalidation_rejects_late_creation() {
        let mut state = PopupState::<usize>::default();
        let generation = state.begin(1).unwrap();
        state.invalidate_owner();
        assert!(state.begin(2).is_none());
        assert!(!state.activate(1, generation, 10, 3, true, true));
        assert_eq!(state.snapshot().created, 0);
    }

    #[test]
    fn navigation_advances_past_late_creation_without_killing_the_owner() {
        let mut state = PopupState::<usize>::default();
        let old = state.begin(1).unwrap();
        state.advance();
        assert!(!state.activate(1, old, 10, 3, true, true));
        let new = state.begin(2).unwrap();
        assert!(state.activate(2, new, 11, 4, true, true));
        assert_eq!(state.snapshot().created, 1);
    }

    #[test]
    fn child_browsing_allows_cross_origin_http_only() {
        assert!(child_main_frame_may_browse("http://127.0.0.1:3000/start"));
        assert!(child_main_frame_may_browse(
            "https://login.example.com/return"
        ));
        for url in [
            "about:blank",
            "file:///etc/hosts",
            "data:text/html,hi",
            "javascript:alert(1)",
        ] {
            assert!(!child_main_frame_may_browse(url), "{url}");
        }
    }
}

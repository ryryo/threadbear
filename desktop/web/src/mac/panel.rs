// A web panel's page (panel.web, panel.convex): a site a patch or the Convex
// panel names, in a native view placed from the pane's layout slot each
// frame, as page.rs places a sealed one. Unlike a sealed page it runs its
// scripts and keeps its sign-ins (the panels' own request context in the
// profile, as the Swift app's WebPanelPool uses WebKit's default store),
// except the Convex dashboard's, which gets a context that keeps nothing as
// its deploy key is in it. As WebPanelPool:
//
// - A link, a form or a new window to another site, clicked, leaves the page
//   where it is and goes to the app (Event::Leave), which opens it the way a
//   link from a highlight goes (Mike, 11 Nov: a click on a video loaded
//   YouTube in the panel with no way back). A redirect or a script's own
//   navigation stays in a patch's panel, so a sign-in that goes through
//   another site and back still works; in the Convex dashboard it's
//   cancelled. Nothing goes out without a person's click, one page for each
//   click and at most one a second (panel_rules: Codex review, 11 Nov, a
//   script could otherwise open a browser tab a second).
// - A same-site new window, clicked, loads in the same view: there's no
//   other window to give it. The Convex dashboard's links out all leave.
// - Only web addresses load as the panel's page: a file dropped on the page,
//   or a file or data: page in a new window, doesn't. Its iframes are
//   Chromium's to rule on (it keeps files out of them).
// - Nothing downloads; Chromium's View Source isn't offered; what a page
//   logs to its console stays out of Chromium's log.
// - The app hears when it can go back, and when it's loading.
#![expect(
    clippy::too_many_arguments,
    reason = "cef's wrap_client! makes PreviewClient::new take every handler, ten of them"
)]
use super::host::{
    tb_view_block_browser_input, tb_view_comment_rect, tb_view_has_keyboard, tb_view_input_count,
    tb_view_note_input, tb_view_picture_size, tb_view_remove, tb_view_set_frame,
    tb_view_set_hidden, tb_view_set_parent, tb_view_watch_input, tb_view_wrap_browser,
};
use crate::panel_rules::{browse, popup, site, Browse, Event, Kind, LeaveGate, Popup};
use cef::*;
use futures::channel::{mpsc, oneshot};
use serde_json::{json, Value as Json};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::c_void;
use std::os::raw::c_int;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use threadbear_core::browser_data::ProfileLease;

mod browser_contexts;
pub mod cef_input;
mod cef_profile_factory;
mod diagnostics;
pub mod direct_input;
pub mod environment;
mod live_diagnostics;
mod live_prompts;
pub(crate) mod profile_host;
mod prompts;

use profile_host::ProfileContext;

type DevToolsReply = oneshot::Sender<Result<Json, String>>;

/// The one search whose CEF reports this page is listening for. Replacing it
/// (or dropping it) closes the old receiver, so a late report for a previous
/// search reaches nobody.
struct FindWatch {
    tx: mpsc::UnboundedSender<crate::FindResult>,
}

/// What the page's handlers share with it. They run on Chromium's UI
/// thread, which is the app's main thread here, but CEF wants them Send.
pub(crate) struct Shared {
    /// Scheme, host and port of the panel's own page.
    home: Mutex<String>,
    /// The address the app loaded in the panel: the only page that isn't a
    /// web address (a patch's data: page) that may load in it.
    own: Mutex<String>,
    /// How often a page may go from this panel to the browser.
    gate: Mutex<LeaveGate>,
    /// The page's own view (its address), whose clicks and keys AppKit
    /// counts for the gate.
    view: AtomicUsize,
    convex: bool,
    browsing: bool,
    direct_input: AtomicU64,
    can_go_back: AtomicBool,
    can_go_forward: AtomicBool,
    loading: AtomicBool,
    /// Canvas scale survives HostZoomMap resetting at a new origin's commit.
    zoom_level: Mutex<Option<f64>>,
    /// Main-frame loads started, so a dump can tell a page kept between
    /// visits from one loaded again.
    loads: AtomicU32,
    title: Mutex<String>,
    address: Mutex<String>,
    events: Mutex<Option<mpsc::UnboundedSender<Event>>>,
    calls: Mutex<HashMap<i32, (DevToolsReply, usize)>>,
    /// The search whose reports the app is listening for, once it asks.
    find: Mutex<Option<FindWatch>>,
    diagnostics: Mutex<Option<live_diagnostics::LiveDiagnostics>>,
    prompts: Mutex<Option<live_prompts::LivePrompts>>,
    /// A page to load once DevTools has answered this message: the Convex
    /// dashboard, once its credentials script is sure to run in it.
    load_after: Mutex<Option<(i32, String)>>,
    /// DevTools messages that must succeed before `load_after` loads: a
    /// local page's guards. One failing and the page never loads, rather
    /// than running its scripts without them.
    required: Mutex<Vec<i32>>,
    gone: AtomicBool,
}

impl Shared {
    fn input_count(&self) -> u64 {
        // SAFETY: as in leave(): this is the watched view on the main thread,
        // or null before the browser's view has been attached.
        unsafe { tb_view_input_count(self.view.load(Ordering::Acquire) as *mut c_void) }
    }

    fn unattended(&self) -> bool {
        self.browsing && self.input_count() == self.direct_input.load(Ordering::Acquire)
    }

    fn send(&self, event: Event) {
        if let Some(tx) = self.events.lock().ok().and_then(|e| e.clone()) {
            let _ = tx.unbounded_send(event);
        }
    }

    fn apply_zoom(&self, browser: Option<&Browser>) {
        let level = self.zoom_level.lock().ok().and_then(|z| *z);
        if let (Some(level), Some(host)) = (level, browser.and_then(|b| b.host())) {
            if (host.zoom_level() - level).abs() > 1e-6 {
                host.set_zoom_level(level);
            }
        }
    }

    fn home(&self) -> String {
        self.home.lock().map(|h| h.clone()).unwrap_or_default()
    }

    fn own(&self) -> String {
        self.own.lock().map(|o| o.clone()).unwrap_or_default()
    }

    /// A page for the browser, one for each click and at most one a second
    /// from this panel; any more are dropped without a word (`LeaveGate`).
    fn leave(&self, url: String) {
        // SAFETY: the address is 0 until open stores the page's NSView, and
        // the shim returns 0 for null. Handlers run on Chromium's UI thread,
        // the main thread here. It relies on no handler running after the
        // PanelPage's drop removes the view, as the address isn't cleared.
        let inputs =
            unsafe { tb_view_input_count(self.view.load(Ordering::Acquire) as *mut c_void) };
        let allowed = self
            .gate
            .lock()
            .is_ok_and(|mut gate| gate.allow(std::time::Instant::now(), inputs));
        if allowed {
            self.send(Event::Leave(url));
        }
    }

    pub(crate) fn fail_calls(&self, why: &str) {
        self.gone.store(true, Ordering::Release);
        if let Ok(mut state) = self.prompts.lock() {
            if let Some(state) = state.as_mut() {
                let _ = state.close();
            }
        }
        if let Ok(mut diagnostics) = self.diagnostics.lock() {
            if let Some(diagnostics) = diagnostics.as_mut() {
                diagnostics.close();
            }
        }
        let calls: Vec<_> = self
            .calls
            .lock()
            .map(|mut c| c.drain().map(|(_, (tx, _))| tx).collect())
            .unwrap_or_default();
        for tx in calls {
            let _ = tx.send(Err(why.to_owned()));
        }
    }
}

unsafe extern "C" fn page_focused(context: *mut c_void) {
    // SAFETY: native registration borrows Arc::as_ptr while PanelPage owns its
    // Shared. Drop unregisters before removing the view or releasing that Arc.
    let shared = unsafe { &*context.cast::<Shared>() };
    shared.send(Event::Focused);
}

thread_local! {
    /// The Convex dashboards' context: kept in memory, gone with the app.
    static CONVEX_CONTEXT: RefCell<Option<RequestContext>> = const { RefCell::new(None) };
    static BROWSER_CONTEXT: RefCell<Option<RequestContext>> = const { RefCell::new(None) };
}

fn convex_context() -> Option<RequestContext> {
    CONVEX_CONTEXT.with(|c| {
        if c.borrow().is_none() {
            // No cache path: in memory only, shared with nothing else.
            *c.borrow_mut() =
                request_context_create_context(Some(&RequestContextSettings::default()), None);
        }
        c.borrow().clone()
    })
}

fn browser_context() -> Option<RequestContext> {
    BROWSER_CONTEXT.with(|context| {
        let mut context = context.borrow_mut();
        if context.is_none() {
            *context =
                request_context_create_context(Some(&RequestContextSettings::default()), None);
        }
        context.clone()
    })
}

/// The CEF context `kind` selects, plus the checks that keep a local page's
/// scripts off the network and refuse a missing sealed-page context.
fn context_for(
    kind: &Kind,
    profile: Option<&ProfileContext>,
) -> Result<Option<RequestContext>, String> {
    let context = match kind {
        Kind::Patch => request_context_get_global_context(),
        Kind::Browser => match profile {
            Some(profile) => Some(profile.context()),
            None => browser_context(),
        },
        Kind::Convex { .. } => convex_context(),
        Kind::Preview(_) => super::sealed::context(),
    };
    if context.is_none() && matches!(kind, Kind::Browser | Kind::Preview(_)) {
        return Err("the sealed pages' context isn't there".into());
    }
    if matches!(kind, Kind::Preview(p) if p.scripts) && !super::sealed::all_rules() {
        return Err("the web runtime couldn't keep a page with scripts off the network here, so it isn't run".into());
    }
    Ok(context)
}

pub(crate) fn release_contexts() {
    BROWSER_CONTEXT.take();
    CONVEX_CONTEXT.take();
}

pub struct PanelPage {
    environment: environment::Environment,
    browser: Browser,
    view: *mut c_void,
    display_view: *mut c_void,
    parent: Cell<*mut c_void>,
    /// Where it was last put: x, y, width, height and the parent's height,
    /// which the flip to AppKit's coordinates depends on.
    frame: Cell<(f32, f32, f32, f32, f32)>,
    hidden: Cell<bool>,
    browser_input_blocked: Cell<bool>,
    /// The panel's own page, which Reload goes back to.
    url: RefCell<String>,
    shared: Arc<Shared>,
    next: AtomicI32,
    /// Its DevTools answers' observer, let go of before the page closes.
    observer: Option<Registration>,
    /// A local page running its scripts: nothing copies out of it, as a
    /// script could have put what it read in the selection or the copy
    /// (the Swift app's SealedPreviewWebView refuses copy: the same way).
    no_copy: bool,
    /// The named or isolated Browser profile this page opened with. It is the
    /// last field so its lease and context are released after `browser` has
    /// ended. `None` is the existing in-memory Browser context.
    profile: Option<ProfileContext>,
}

impl PanelPage {
    /// Opens `url` in a child view of `parent` (a window's own NSView),
    /// hidden until it's first placed. The receiver hears what the page tells
    /// the app.
    pub fn open(
        parent: *mut c_void,
        url: &str,
        kind: Kind,
    ) -> Result<(PanelPage, mpsc::UnboundedReceiver<Event>), String> {
        Self::open_with_profile(parent, url, kind, None)
    }

    /// Opens a page with a selected named or isolated Browser profile. Only
    /// `Kind::Browser` may receive one; every other kind keeps its existing
    /// context selection.
    pub(crate) fn open_with_profile(
        parent: *mut c_void,
        url: &str,
        kind: Kind,
        profile: Option<ProfileContext>,
    ) -> Result<(PanelPage, mpsc::UnboundedReceiver<Event>), String> {
        if profile.is_some() && !matches!(&kind, Kind::Browser) {
            return Err("only a Browser page can use a browser profile".into());
        }
        if super::host::status() != super::host::Status::Ready {
            return Err("the web runtime isn't running".into());
        }
        if parent.is_null() {
            return Err("the window has no view to put the page in".into());
        }
        let (tx, rx) = mpsc::unbounded();
        let shared = Arc::new(Shared {
            home: Mutex::new(site(url).unwrap_or_default()),
            own: Mutex::new(url.to_owned()),
            gate: Mutex::new(LeaveGate::default()),
            view: AtomicUsize::new(0),
            convex: matches!(kind, Kind::Convex { .. }),
            browsing: matches!(kind, Kind::Browser),
            direct_input: AtomicU64::new(u64::MAX),
            can_go_back: AtomicBool::new(false),
            can_go_forward: AtomicBool::new(false),
            loading: AtomicBool::new(true),
            zoom_level: Mutex::new(None),
            loads: AtomicU32::new(0),
            title: Mutex::new(String::new()),
            address: Mutex::new(String::new()),
            events: Mutex::new(Some(tx)),
            calls: Mutex::new(HashMap::new()),
            find: Mutex::new(None),
            diagnostics: Mutex::new(
                matches!(kind, Kind::Browser).then(live_diagnostics::LiveDiagnostics::new),
            ),
            prompts: Mutex::new(matches!(kind, Kind::Browser).then(live_prompts::LivePrompts::new)),
            load_after: Mutex::new(None),
            required: Mutex::new(Vec::new()),
            gone: AtomicBool::new(false),
        });
        // Alloy (no Chrome toolbar or menus), a native child view.
        let window_info = WindowInfo {
            runtime_style: RuntimeStyle::ALLOY,
            ..WindowInfo::default()
        }
        .set_as_child(
            parent,
            &Rect {
                x: 0,
                y: 0,
                width: 1,
                height: 1,
            },
        );
        let (settings, mut client) = match &kind {
            // A local page: the sealed rules, its scripts off unless Mike
            // chose Run them (mac/preview.rs, preview_rules.rs).
            Kind::Preview(preview) => {
                let scripts = if preview.scripts {
                    State::ENABLED
                } else {
                    State::DISABLED
                };
                let settings = BrowserSettings {
                    javascript: scripts,
                    javascript_access_clipboard: State::DISABLED,
                    javascript_dom_paste: State::DISABLED,
                    javascript_close_windows: State::DISABLED,
                    local_storage: State::DISABLED,
                    databases_deprecated: State::DISABLED,
                    ..Default::default()
                };
                let client = PreviewClient::new(
                    super::preview::PreviewRequests::new(preview.clone()),
                    super::preview::PreviewLife::new({
                        let shared = shared.clone();
                        std::sync::Arc::new(move |why: &str| shared.fail_calls(why))
                    }),
                    PanelLoads::new(shared.clone()),
                    PanelDisplay::new(shared.clone()),
                    super::sealed::NoMenu::new(),
                    super::sealed::NoDownloads::new(),
                    super::preview::NoDrops::new(),
                    super::sealed::NoDialogs::new(),
                    super::sealed::NoFilePicker::new(),
                    PanelFind::new(shared.clone()),
                );
                (settings, client)
            }
            _ => {
                // A page reads the clipboard only when Mike pastes, as in a browser.
                let settings = BrowserSettings {
                    javascript_access_clipboard: State::DISABLED,
                    ..Default::default()
                };
                let client = PanelClient::new(
                    PanelRequests::new(shared.clone()),
                    PanelLife::new(shared.clone()),
                    PanelLoads::new(shared.clone()),
                    PanelDisplay::new(shared.clone()),
                    PanelMenu::new(),
                    super::sealed::NoDownloads::new(),
                    PanelDialogs::new(shared.clone()),
                    PanelFilePicker::new(shared.clone()),
                    PanelFocus::new(shared.clone()),
                    PanelFind::new(shared.clone()),
                );
                (settings, client)
            }
        };
        // The Convex dashboard starts blank, so its credentials answer is in
        // place before its page's first script runs; so does a local page
        // whose scripts run, so its guards are in before them.
        let first = match &kind {
            Kind::Patch | Kind::Browser => url.to_owned(),
            Kind::Preview(preview) if !preview.scripts => preview.page_url(),
            Kind::Convex { .. } | Kind::Preview(_) => "about:blank".to_owned(),
        };
        let mut context = context_for(&kind, profile.as_ref())?;
        let browser = browser_host_create_browser_sync(
            Some(&window_info),
            Some(&mut client),
            Some(&CefString::from(first.as_str())),
            Some(&settings),
            None,
            context.as_mut(),
        )
        .ok_or("Chromium didn't make the page")?;
        let host = browser.host().ok_or("the page has no host")?;
        let view = host.window_handle();
        // A person's clicks and keys in it, counted for the gate.
        shared.view.store(view as usize, Ordering::Release);
        // SAFETY: `view` is the new browser's NSView from window_handle (the
        // shim ignores null), alive in `parent`, and open runs on the main
        // thread. The shim's map holds it weakly.
        unsafe { tb_view_watch_input(view) };
        if matches!(&kind, Kind::Preview(_) | Kind::Browser) {
            // SAFETY: this page's Shared allocation is stable and retained
            // until Drop unregisters, and both calls run on the main thread.
            unsafe {
                super::host::tb_view_watch_focus(
                    view,
                    page_focused,
                    Arc::as_ptr(&shared).cast_mut().cast(),
                )
            };
        }
        let mut observer = Answers::new(shared.clone());
        let registration = host.add_dev_tools_message_observer(Some(&mut observer));
        // Out of sight until the app puts it somewhere.
        // SAFETY: same live NSView as above, on the main thread; messaging
        // nil is a no-op if window_handle gave null.
        unsafe { tb_view_set_hidden(view, true) };
        let display_view = if matches!(kind, Kind::Browser) {
            // SAFETY: the live view is still in parent on the main thread.
            unsafe { tb_view_wrap_browser(view) }
        } else {
            view
        };
        if display_view != view {
            // SAFETY: parent holds the wrapper alive on the main thread.
            unsafe { tb_view_set_hidden(display_view, true) };
            // SAFETY: Chromium's view remains live inside the hidden wrapper.
            unsafe { tb_view_set_hidden(view, false) };
        }
        let page = PanelPage {
            environment: environment::Environment::new(),
            browser,
            view,
            display_view,
            parent: Cell::new(parent),
            frame: Cell::new((0., 0., 0., 0., 0.)),
            hidden: Cell::new(true),
            browser_input_blocked: Cell::new(false),
            url: RefCell::new(url.to_owned()),
            shared,
            next: AtomicI32::new(1),
            observer: registration,
            no_copy: matches!(&kind, Kind::Preview(p) if p.scripts),
            profile,
        };
        if matches!(kind, Kind::Browser) {
            host.was_hidden(1);
            host.set_audio_muted(1);
            drop(page.devtools("Network.enable", json!({"maxPostDataSize":0})));
            drop(page.devtools("Runtime.enable", json!({})));
        }
        if let Kind::Preview(preview) = &kind {
            if preview.scripts {
                // Before the page's own scripts, in every frame: the clipboard
                // guard in its world, the copy and drag guard in one of its
                // own; the page loads once DevTools has both, as the Convex
                // dashboard does.
                drop(page.devtools("Page.enable", json!({})));
                let first = page.next.load(Ordering::Relaxed);
                if let Ok(mut required) = page.shared.required.lock() {
                    required.extend([first, first + 1]);
                }
                if let Ok(mut after) = page.shared.load_after.lock() {
                    *after = Some((first + 1, preview.page_url()));
                }
                drop(page.devtools(
                    "Page.addScriptToEvaluateOnNewDocument",
                    json!({ "source": crate::preview_rules::CLIPBOARD_GUARD }),
                ));
                drop(page.devtools("Page.addScriptToEvaluateOnNewDocument", json!({ "source": crate::preview_rules::COPY_GUARD, "worldName": "threadbear-guard" })));
            }
            return Ok((page, rx));
        }
        if let Kind::Convex { credentials_script } = kind {
            // In every frame from the start, as a WKUserScript at document
            // start; the script itself only answers on the dashboard's origin
            // and only the page's own request.
            // The dashboard loads once DevTools has the script (its answer
            // comes back on Chromium's loop, in Answers): loaded straight
            // away, the page's first scripts ran before it and its request
            // went unanswered.
            drop(page.devtools("Page.enable", json!({})));
            let id = page.next.load(Ordering::Relaxed);
            if let Ok(mut after) = page.shared.load_after.lock() {
                *after = Some((id, url.to_owned()));
            }
            drop(page.devtools(
                "Page.addScriptToEvaluateOnNewDocument",
                json!({ "source": credentials_script }),
            ));
        }
        Ok((page, rx))
    }

    /// A DevTools method on the page (chromedevtools.github.io/devtools-protocol),
    /// its result when it comes. In-process, as the offscreen pages ask theirs.
    pub fn devtools(&self, method: &str, params: Json) -> oneshot::Receiver<Result<Json, String>> {
        self.devtools_bounded(method, params, usize::MAX)
    }

    pub fn devtools_bounded(
        &self,
        method: &str,
        params: Json,
        max_bytes: usize,
    ) -> oneshot::Receiver<Result<Json, String>> {
        let (tx, rx) = oneshot::channel();
        if self.shared.gone.load(Ordering::Acquire) {
            let _ = tx.send(Err("its page closed".into()));
            return rx;
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut calls) = self.shared.calls.lock() {
            calls.insert(id, (tx, max_bytes));
        }
        let message = json!({ "id": id, "method": method, "params": params }).to_string();
        let sent = self
            .browser
            .host()
            .map(|h| h.send_dev_tools_message(Some(message.as_bytes())))
            .unwrap_or(0);
        if sent != 1 {
            if let Some((tx, _)) = self
                .shared
                .calls
                .lock()
                .ok()
                .and_then(|mut c| c.remove(&id))
            {
                let _ = tx.send(Err(format!("DevTools didn't take {method}")));
            }
        }
        rx
    }

    /// Loads `url` as the panel's own page.
    pub fn load(&self, url: &str) {
        if let Ok(mut home) = self.shared.home.lock() {
            *home = site(url).unwrap_or_default();
        }
        if let Ok(mut own) = self.shared.own.lock() {
            *own = url.to_owned();
        }
        *self.url.borrow_mut() = url.to_owned();
        if let Some(frame) = self.browser.main_frame() {
            frame.load_url(Some(&CefString::from(url)));
        }
    }

    /// Reload: back to the panel's own page, as the Swift bar's Reload does,
    /// wherever its links have taken it since.
    pub fn reload(&self) {
        let url = self.url.borrow().clone();
        self.load(&url);
    }

    pub fn reload_current(&self) {
        self.browser.reload();
    }

    pub fn reload_without_cache(&self) {
        self.browser.reload_ignore_cache();
    }

    pub fn stop_loading(&self) {
        self.browser.stop_load();
    }

    pub fn can_go_forward(&self) -> bool {
        self.shared.can_go_forward.load(Ordering::Acquire)
    }

    pub fn go_forward(&self) {
        self.browser.go_forward();
    }

    pub fn can_go_back(&self) -> bool {
        self.shared.can_go_back.load(Ordering::Acquire)
    }

    pub fn loading(&self) -> bool {
        self.shared.loading.load(Ordering::Acquire)
    }

    pub fn loads(&self) -> u32 {
        self.shared.loads.load(Ordering::Acquire)
    }

    pub fn title(&self) -> String {
        self.shared
            .title
            .lock()
            .map(|t| t.clone())
            .unwrap_or_default()
    }

    /// Where the page is now: its own page, or wherever a same-site link took it.
    pub fn address(&self) -> String {
        self.shared
            .address
            .lock()
            .map(|a| a.clone())
            .unwrap_or_default()
    }

    /// The named or isolated profile binding this page holds, or `None` for
    /// the existing in-memory Browser context.
    pub fn profile_lease(&self) -> Option<&ProfileLease> {
        self.profile.as_ref().map(ProfileContext::lease)
    }

    /// Bounded metadata of this live page. Page console text and raw network
    /// material never leave the native observer.
    pub fn diagnostics(&self) -> Option<Json> {
        self.shared.diagnostics.lock().ok()?.as_ref()?.snapshot()
    }

    pub fn environment(&self) -> &environment::Environment {
        &self.environment
    }

    pub fn environment_layout(&self) -> environment::Layout {
        let (_, _, width, height) = self.bounds();
        let settings = self.environment.settings();
        environment::layout(
            environment::Size::new(f64::from(width), f64::from(height)),
            settings.viewport,
            settings.zoom.unwrap_or(1.0),
        )
    }

    pub fn pending_dialog(&self) -> Option<Json> {
        self.shared.prompts.lock().ok()?.as_ref()?.pending()
    }

    pub fn answer_dialog(&self, id: &str, accepted: bool, text: Option<String>) -> bool {
        let answer = self
            .shared
            .prompts
            .lock()
            .ok()
            .and_then(|mut state| state.as_mut()?.answer(id, accepted, text));
        if let Some((callback, applied)) = answer {
            callback.deliver();
            applied
        } else {
            false
        }
    }

    pub fn dismiss_dialog(&self) {
        let callback = self
            .shared
            .prompts
            .lock()
            .ok()
            .and_then(|mut state| state.as_mut()?.dismiss());
        if let Some(callback) = callback {
            callback.deliver();
        }
    }

    pub fn record_diagnostic_action(
        &self,
        generation: u32,
        name: &str,
        started_at_ms: u64,
        status: &str,
    ) {
        if let Ok(mut diagnostics) = self.shared.diagnostics.lock() {
            if let Some(diagnostics) = diagnostics.as_mut() {
                diagnostics.record_action(generation, name, started_at_ms, status);
            }
        }
    }

    pub fn go_back(&self) {
        self.browser.go_back();
    }

    /// Into another window's view: the panel was moved to a window of its
    /// own, or back. AppKit moves the view; Chromium follows its window.
    ///
    /// # Safety
    ///
    /// `parent` must be null or an `NSView` that stays alive while the panel
    /// is in it (a window's content view), and this must run on the main
    /// thread.
    pub unsafe fn move_to(&self, parent: *mut c_void) {
        if parent.is_null() || parent == self.parent.get() {
            return;
        }
        self.parent.set(parent);
        // SAFETY: the caller guarantees `parent` (non-null here) is a live
        // NSView and that we're on the main thread; self.view is this page's
        // view, alive until drop removes it.
        unsafe { tb_view_set_parent(self.display_view, parent) };
        self.frame.set((0., 0., 0., 0., 0.));
        self.environment.note_layout_change();
    }

    pub fn parent(&self) -> *mut c_void {
        self.parent.get()
    }

    /// Places it in a GPUI layout slot: window points, from the top left.
    /// `parent_height` is the window's content height, as the flip into
    /// AppKit's coordinates needs it.
    pub fn set_bounds(&self, x: f32, y: f32, width: f32, height: f32, parent_height: f32) {
        let frame = (x, y, width, height, parent_height);
        if self.frame.get() == frame {
            return;
        }
        self.frame.set(frame);
        self.environment.note_layout(self.environment_layout());
        // SAFETY: self.view is the browser's own NSView (or null, which the shim
        // ignores), kept alive by its parent until drop removes it; PanelPage
        // isn't Send, so this is on the main thread.
        unsafe {
            tb_view_set_frame(
                self.display_view,
                f64::from(x),
                f64::from(y),
                f64::from(width),
                f64::from(height),
            );
            if self.display_view != self.view {
                tb_view_set_frame(self.view, 0., 0., f64::from(width), f64::from(height));
            }
        };
        if let Some(host) = self.browser.host() {
            host.was_resized();
        }
    }

    /// A GPUI comment card's opaque rectangle in Browser viewport points.
    pub fn set_comment_cover(&self, rect: Option<(f32, f32, f32, f32)>) {
        if self.display_view != self.view {
            let (x, y, w, h) = rect.unwrap_or_default();
            // SAFETY: this Browser's wrapper is alive in its parent. This
            // placement, like set_bounds, runs on AppKit's main thread.
            unsafe {
                tb_view_comment_rect(self.display_view, x.into(), y.into(), w.into(), h.into())
            };
        }
    }

    /// Scale CSS content with its canvas card instead of changing its layout viewport.
    pub fn set_zoom_factor(&self, factor: f64) {
        let Some(level) = crate::preview_rules::zoom_level(factor) else {
            return;
        };
        if let Ok(mut desired) = self.shared.zoom_level.lock() {
            *desired = Some(level);
        }
        self.shared.apply_zoom(Some(&self.browser));
    }

    pub fn bounds(&self) -> (f32, f32, f32, f32) {
        let (x, y, w, h, _) = self.frame.get();
        (x, y, w, h)
    }

    /// Out of sight: hidden, its videos and sounds paused, and muted until
    /// it's back, so the page's own script can't start them again unheard.
    /// The pool keeps a page loaded when its panel is closed or another
    /// thread is picked, and a video in the Swift app's played on with
    /// nothing on screen to stop it (Mike, 11 Nov; FirstClickWebView pauses
    /// its page the same way). Coming back unmutes, and leaves them paused.
    pub fn set_hidden(&self, hidden: bool) {
        if self.hidden.get() == hidden {
            return;
        }
        self.hidden.set(hidden);
        // SAFETY: self.view is the browser's own NSView (or null, which the shim
        // ignores), kept alive by its parent until drop removes it; PanelPage
        // isn't Send, so this is on the main thread.
        unsafe { tb_view_set_hidden(self.display_view, hidden) };
        if hidden {
            self.pause_media();
        }
        if let Some(host) = self.browser.host() {
            host.was_hidden(i32::from(hidden));
            host.set_audio_muted(i32::from(hidden));
        }
    }

    /// Pauses every video and sound in the page, in each of its frames.
    fn pause_media(&self) {
        const PAUSE: &str = "for (const m of document.querySelectorAll('video, audio')) { try { m.pause(); } catch (e) {} }";
        let mut ids = CefStringList::new();
        self.browser.frame_identifiers(Some(&mut ids));
        for id in ids {
            if let Some(frame) = self
                .browser
                .frame_by_identifier(Some(&CefString::from(id.as_str())))
            {
                frame.execute_java_script(Some(&CefString::from(PAUSE)), None, 0);
            }
        }
    }

    pub fn hidden(&self) -> bool {
        self.hidden.get()
    }

    pub fn muted(&self) -> bool {
        self.browser.host().is_some_and(|h| h.is_audio_muted() == 1)
    }

    /// CEF's own find-in-page: `cef_browser_host_t::find`, with results
    /// arriving on the receiver until this page is closed or another search
    /// replaces it. `find_next` is true only for the first request of a new
    /// search; changing the words restarts it. No page script runs and the
    /// page keeps its focus and selection.
    pub fn find(
        &self,
        search: &str,
        forward: bool,
        match_case: bool,
        find_next: bool,
    ) -> mpsc::UnboundedReceiver<crate::FindResult> {
        let (tx, rx) = mpsc::unbounded();
        let Some(host) = self.browser.host() else {
            return rx;
        };
        if let Ok(mut watch) = self.shared.find.lock() {
            *watch = Some(FindWatch { tx });
        }
        host.find(
            Some(&CefString::from(search)),
            i32::from(forward),
            i32::from(match_case),
            i32::from(find_next),
        );
        rx
    }

    /// Stops CEF's find; `clear_selection` takes the match's selection too,
    /// as Escape or Done does.
    pub fn stop_finding(&self, clear_selection: bool) {
        if let Ok(mut watch) = self.shared.find.lock() {
            *watch = None;
        }
        if let Some(host) = self.browser.host() {
            host.stop_finding(i32::from(clear_selection));
        }
    }

    /// One of the page's own Edit commands, for ⌘C and the like while it has
    /// the keyboard: the app's key bindings would otherwise take them.
    pub fn edit(&self, command: &str) {
        if self.no_copy && matches!(command, "copy" | "cut") {
            return;
        }
        let Some(frame) = self
            .browser
            .focused_frame()
            .or_else(|| self.browser.main_frame())
        else {
            return;
        };
        match command {
            "copy" => frame.copy(),
            "cut" => frame.cut(),
            "paste" => frame.paste(),
            "selectAll" => frame.select_all(),
            "undo" => frame.undo(),
            "redo" => frame.redo(),
            _ => {}
        }
    }

    /// The size Chromium draws the page's picture at, in points: the view's
    /// own, unless its layer has drifted (appkit_hooks.m, `tb_pin_page_layers`).
    pub fn picture_size(&self) -> Option<(f64, f64)> {
        let (mut width, mut height) = (0., 0.);
        // SAFETY: self.view is this page's NSView, alive until drop removes
        // it, on the main thread (PanelPage isn't Send); the shim writes only
        // the two local f64s it's given.
        unsafe { tb_view_picture_size(self.view, &mut width, &mut height) }
            .then_some((width, height))
    }

    /// Whether the page's view, or one inside it, has the keyboard.
    pub fn has_keyboard(&self) -> bool {
        // SAFETY: self.view is the browser's own NSView (or null, which the shim
        // ignores), kept alive by its parent until drop removes it; PanelPage
        // isn't Send, so this is on the main thread.
        unsafe { tb_view_has_keyboard(self.view) }
    }

    /// How many clicks and keys a person has given the page's view so far:
    /// one changing says it's being used (an update's restart waits for it).
    /// For the automation harness: attempt AppKit focus through the same
    /// first-responder route as native keyboard traversal.
    pub fn try_native_focus(&self) -> bool {
        // SAFETY: self.view is the live CEF view and this runs on the UI thread.
        unsafe { super::host::take_keyboard(self.view) }
    }

    pub fn browser_input_blocked(&self) -> bool {
        self.browser_input_blocked.get()
    }

    pub fn block_browser_input(&self, blocked: bool) {
        if self.display_view != self.view && self.browser_input_blocked.replace(blocked) != blocked
        {
            // SAFETY: this is the live TBCommentWebView wrapper on the main thread.
            unsafe { tb_view_block_browser_input(self.display_view, blocked) };
        }
    }

    /// Browser tool calls have no transient permission to ask AppKit to open a
    /// dialog. Fresh native input on this specific view clears this guard.
    pub fn begin_direct_action(&self) {
        self.shared
            .direct_input
            .store(self.shared.input_count(), Ordering::Release);
    }

    pub fn input_count(&self) -> u64 {
        // SAFETY: self.view is the browser's own NSView (or null, which the shim
        // ignores), kept alive by its parent until drop removes it; PanelPage
        // isn't Send, so this is on the main thread.
        unsafe { tb_view_input_count(self.view) }
    }

    /// A scripted app's stand-in for a person's click in the page: the
    /// specs click through DevTools, which AppKit never sees (`LeaveGate`).
    pub fn note_input(&self) {
        // SAFETY: self.view is the browser's own NSView (or null, which the shim
        // ignores), kept alive by its parent until drop removes it; PanelPage
        // isn't Send, so this is on the main thread.
        unsafe { tb_view_note_input(self.view) };
    }

    /// Gives the page the keyboard, as a click in it does.
    pub fn focus(&self) {
        if let Some(host) = self.browser.host() {
            host.set_focus(1);
        }
    }
}

impl Drop for PanelPage {
    fn drop(&mut self) {
        // SAFETY: the native view and Shared are still alive here; remove
        // their borrowed callback before either can be destroyed.
        unsafe { super::host::tb_view_unwatch_focus(self.view) };
        if let Ok(mut events) = self.shared.events.lock() {
            events.take();
        }
        self.shared.fail_calls("its page closed");
        // Its observer goes while the page it watches is still there.
        self.observer = None;
        // A child page ends when its view goes. CloseBrowser would ask the
        // window it's in to close (CEF's CloseHostWindow sends the window
        // performClose:), and New deploy key took the app's main window
        // with it (11 Nov). The view's parent holds the only reference to
        // it, so taking it out ends the browser (CefBrowserHostView's
        // dealloc tells CEF its window is gone, and CEF destroys it).
        // SAFETY: self.view is this page's NSView, still alive in its parent
        // until this call takes it out; drop runs on the main thread, as
        // PanelPage isn't Send.
        unsafe {
            tb_view_remove(self.view);
            if self.display_view != self.view {
                tb_view_remove(self.display_view);
            }
        };
    }
}

wrap_client! {
    struct PanelClient {
        requests: RequestHandler,
        life: LifeSpanHandler,
        loads: LoadHandler,
        display: DisplayHandler,
        menu: ContextMenuHandler,
        downloads: DownloadHandler,
        dialogs: JsdialogHandler,
        files: DialogHandler,
        focus: FocusHandler,
        find: FindHandler,
    }

    impl Client {
        fn request_handler(&self) -> Option<RequestHandler> {
            Some(self.requests.clone())
        }
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(self.life.clone())
        }
        fn load_handler(&self) -> Option<LoadHandler> {
            Some(self.loads.clone())
        }
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(self.display.clone())
        }
        fn context_menu_handler(&self) -> Option<ContextMenuHandler> {
            Some(self.menu.clone())
        }
        fn download_handler(&self) -> Option<DownloadHandler> {
            Some(self.downloads.clone())
        }
        fn jsdialog_handler(&self) -> Option<JsdialogHandler> {
            Some(self.dialogs.clone())
        }
        fn dialog_handler(&self) -> Option<DialogHandler> {
            Some(self.files.clone())
        }
        fn focus_handler(&self) -> Option<FocusHandler> {
            Some(self.focus.clone())
        }
        fn find_handler(&self) -> Option<FindHandler> {
            Some(self.find.clone())
        }
    }
}

wrap_client! {
    struct PreviewClient {
        requests: RequestHandler,
        life: LifeSpanHandler,
        loads: LoadHandler,
        display: DisplayHandler,
        menu: ContextMenuHandler,
        downloads: DownloadHandler,
        drags: DragHandler,
        dialogs: JsdialogHandler,
        files: DialogHandler,
        find: FindHandler,
    }

    impl Client {
        fn request_handler(&self) -> Option<RequestHandler> {
            Some(self.requests.clone())
        }
        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(self.life.clone())
        }
        fn load_handler(&self) -> Option<LoadHandler> {
            Some(self.loads.clone())
        }
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(self.display.clone())
        }
        fn context_menu_handler(&self) -> Option<ContextMenuHandler> {
            Some(self.menu.clone())
        }
        fn download_handler(&self) -> Option<DownloadHandler> {
            Some(self.downloads.clone())
        }
        fn drag_handler(&self) -> Option<DragHandler> {
            Some(self.drags.clone())
        }
        fn jsdialog_handler(&self) -> Option<JsdialogHandler> {
            Some(self.dialogs.clone())
        }
        fn dialog_handler(&self) -> Option<DialogHandler> {
            Some(self.files.clone())
        }
        fn find_handler(&self) -> Option<FindHandler> {
            Some(self.find.clone())
        }
    }
}

wrap_find_handler! {
    struct PanelFind {
        shared: Arc<Shared>,
    }

    impl FindHandler {
        /// CEF calls this on the UI thread, which is the app's main thread
        /// here. It goes only to the search the app last asked for; a
        /// replaced or closed watch is gone, so an old search's result is
        /// dropped.
        fn on_find_result(
            &self,
            _browser: Option<&mut Browser>,
            identifier: c_int,
            count: c_int,
            _selection_rect: Option<&Rect>,
            active_match_ordinal: c_int,
            final_update: c_int,
        ) {
            let result = crate::FindResult {
                identifier,
                count,
                active: active_match_ordinal,
                final_update: final_update != 0,
            };
            if let Ok(watch) = self.shared.find.lock() {
                if let Some(watch) = watch.as_ref() {
                    let _ = watch.tx.unbounded_send(result);
                }
            }
        }
    }
}

wrap_request_handler! {
    struct PanelRequests {
        shared: Arc<Shared>,
    }

    impl RequestHandler {
        // The panel's own frame: panel_rules::browse says what happens (an
        // iframe's are Chromium's to rule on).
        fn on_before_browse(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, request: Option<&mut Request>, user_gesture: c_int, is_redirect: c_int) -> c_int {
            if !frame.is_some_and(|f| f.is_main() == 1) {
                return 0;
            }
            let url = request.map(|r| CefString::from(&r.url()).to_string()).unwrap_or_default();
            if self.shared.browsing {
                return i32::from(site(&url).is_none() && url != "about:blank");
            }
            match browse(&url, &self.shared.home(), &self.shared.own(), self.shared.convex, user_gesture == 1, is_redirect == 1) {
                Browse::Stay => 0,
                Browse::Leave => {
                    self.shared.leave(url);
                    1
                }
                Browse::Drop => 1,
            }
        }
    }
}

wrap_life_span_handler! {
    struct PanelLife {
        shared: Arc<Shared>,
    }

    impl LifeSpanHandler {
        // No new windows: a click's to another site leaves, one on the same
        // site loads in this view (WebPanelPool's createWebViewWith), and a
        // script's own is dropped (panel_rules::popup).
        fn on_before_popup(
            &self,
            browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _popup_id: c_int,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            _target_disposition: WindowOpenDisposition,
            user_gesture: c_int,
            _popup_features: Option<&PopupFeatures>,
            _window_info: Option<&mut WindowInfo>,
            _client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut c_int>,
        ) -> c_int {
            if self.shared.unattended() { return 1; }
            let url = target_url.map(|u| u.to_string()).unwrap_or_default();
            let home = if self.shared.browsing {
                site(&url).unwrap_or_default()
            } else {
                self.shared.home()
            };
            match popup(&url, &home, self.shared.convex, user_gesture == 1) {
                Popup::Leave => self.shared.leave(url),
                Popup::LoadHere => {
                    if let Some(frame) = browser.and_then(|b| b.main_frame()) {
                        frame.load_url(Some(&CefString::from(url.as_str())));
                    }
                }
                Popup::Drop => {}
            }
            1
        }

        // Never the window the page is in: a close asked for any other way
        // (a page's own window.close()) would otherwise close the app's main
        // window. The page's own end is its view going (PanelPage's drop),
        // which CEF doesn't ask about.
        fn do_close(&self, _browser: Option<&mut Browser>) -> c_int {
            1
        }

        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            self.shared.fail_calls("its page closed");
        }
    }
}

wrap_focus_handler! {
    struct PanelFocus { shared: Arc<Shared> }
    impl FocusHandler {
        fn on_set_focus(&self, _browser: Option<&mut Browser>, _source: FocusSource) -> c_int {
            i32::from(self.shared.unattended())
        }
    }
}

wrap_jsdialog_handler! {
    struct PanelDialogs { shared: Arc<Shared> }
    impl JsdialogHandler {
        fn on_jsdialog(
            &self,
            _browser: Option<&mut Browser>,
            origin: Option<&CefString>,
            kind: JsdialogType,
            _message: Option<&CefString>,
            _prompt: Option<&CefString>,
            callback: Option<&mut JsdialogCallback>,
            suppress: Option<&mut c_int>,
        ) -> c_int {
            if !self.shared.unattended() { return 0; }
            let kind = match kind {
                JsdialogType::ALERT => Some(prompts::PromptKind::Alert),
                JsdialogType::CONFIRM => Some(prompts::PromptKind::Confirm),
                JsdialogType::PROMPT => Some(prompts::PromptKind::Prompt),
                _ => None,
            };
            let origin = origin.filter(|s| s.as_slice().is_some_and(|s| s.len() <= 2048)).map(|s| s.to_string());
            if let (Some(kind), Some(callback)) = (kind, callback) {
                if open_agent_dialog(&self.shared, kind, origin.as_deref(), callback) { return 1; }
            }
            if let Some(suppress) = suppress { *suppress = 1; }
            0
        }
        fn on_before_unload_dialog(&self, _browser: Option<&mut Browser>, _message: Option<&CefString>, _reload: c_int, callback: Option<&mut JsdialogCallback>) -> c_int {
            if !self.shared.unattended() { return 0; }
            if let Some(callback) = callback {
                if !open_agent_dialog(&self.shared, prompts::PromptKind::BeforeUnload, None, callback) {
                    callback.cont(1, None);
                }
            }
            1
        }

        fn on_reset_dialog_state(&self, _browser: Option<&mut Browser>) {
            if let Ok(mut state) = self.shared.prompts.lock() {
                if let Some(state) = state.as_mut() { state.reset(prompts::CancelCause::Interrupted); }
            }
        }
    }
}

fn open_agent_dialog(
    shared: &Arc<Shared>,
    kind: prompts::PromptKind,
    origin: Option<&str>,
    callback: &JsdialogCallback,
) -> bool {
    let opened = shared.prompts.lock().ok().is_some_and(|mut state| {
        state
            .as_mut()
            .is_some_and(|state| state.open(kind, origin, callback.clone()))
    });
    if opened {
        let mut timer = ExpireAgentDialog::new(Arc::downgrade(shared));
        post_delayed_task(
            ThreadId::UI,
            Some(&mut timer),
            live_prompts::TIMEOUT.as_millis() as i64 + 1,
        );
    }
    opened
}

wrap_task! {
    struct ExpireAgentDialog { shared: std::sync::Weak<Shared> }

    impl Task {
        fn execute(&self) {
            let Some(shared) = self.shared.upgrade() else { return };
            let callback = shared.prompts.lock().ok().and_then(|mut state| state.as_mut()?.expire());
            if let Some(callback) = callback { callback.deliver(); }
        }
    }
}

wrap_dialog_handler! {
    struct PanelFilePicker { shared: Arc<Shared> }
    impl DialogHandler {
        fn on_file_dialog(
            &self,
            _browser: Option<&mut Browser>,
            _mode: FileDialogMode,
            _title: Option<&CefString>,
            _path: Option<&CefString>,
            _filters: Option<&mut CefStringList>,
            _extensions: Option<&mut CefStringList>,
            _descriptions: Option<&mut CefStringList>,
            callback: Option<&mut FileDialogCallback>,
        ) -> c_int {
            if !self.shared.unattended() { return 0; }
            if let Some(callback) = callback { callback.cancel(); }
            1
        }
    }
}

wrap_load_handler! {
    struct PanelLoads {
        shared: Arc<Shared>,
    }

    impl LoadHandler {
        fn on_loading_state_change(&self, browser: Option<&mut Browser>, is_loading: c_int, can_go_back: c_int, can_go_forward: c_int) {
            if is_loading == 0 { self.shared.apply_zoom(browser.as_deref()); }
            self.shared.loading.store(is_loading == 1, Ordering::Release);
            self.shared.can_go_back.store(can_go_back == 1, Ordering::Release);
            self.shared.can_go_forward.store(can_go_forward == 1, Ordering::Release);
            self.shared.send(Event::Changed);
        }

        fn on_load_start(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, _transition_type: TransitionType) {
            if frame.is_some_and(|f| f.is_main() == 1) {
                self.shared.apply_zoom(browser.as_deref());
                let count = self.shared.loads.fetch_add(1, Ordering::AcqRel).wrapping_add(1);
                if let Ok(mut state) = self.shared.prompts.lock() {
                    if let Some(state) = state.as_mut() { let _ = state.changed(); }
                }
                if let Ok(mut diagnostics) = self.shared.diagnostics.lock() {
                    if let Some(diagnostics) = diagnostics.as_mut() { diagnostics.loaded(count); }
                }
            }
        }
    }
}

wrap_display_handler! {
    struct PanelDisplay {
        shared: Arc<Shared>,
    }

    impl DisplayHandler {
        // What a page says to its console stays out of Chromium's log
        // (web-runtime.log), as the sealed pages' does: a dashboard's code,
        // or a script on its site, could log the deploy key (Codex review,
        // 11 Nov).
        fn on_console_message(&self, _browser: Option<&mut Browser>, level: LogSeverity, message: Option<&CefString>, source: Option<&CefString>, line: c_int) -> c_int {
            if let Ok(mut diagnostics) = self.shared.diagnostics.lock() {
                if let Some(diagnostics) = diagnostics.as_mut() {
                    let source = source.filter(|s| s.as_slice().is_some_and(|s| s.len() <= 512)).map(|s| s.to_string());
                    let byte_count = message.and_then(CefString::as_slice).map_or(0, |s| s.len().saturating_mul(2));
                    diagnostics.console(level.get_raw(), source.as_deref(), line.max(0) as u32, byte_count);
                }
            }
            1
        }

        fn on_title_change(&self, _browser: Option<&mut Browser>, title: Option<&CefString>) {
            if let Ok(mut now) = self.shared.title.lock() {
                *now = title.map(|t| t.to_string()).unwrap_or_default();
            }
            self.shared.send(Event::Changed);
        }

        fn on_address_change(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, url: Option<&CefString>) {
            if !frame.is_some_and(|f| f.is_main() == 1) {
                return;
            }
            if let Ok(mut now) = self.shared.address.lock() {
                *now = url.map(|u| u.to_string()).unwrap_or_default();
            }
            self.shared.send(Event::Changed);
        }
    }
}

wrap_context_menu_handler! {
    struct PanelMenu;

    impl ContextMenuHandler {
        // Chromium's own menu, less View Source (which would open a window
        // of its own) and Print.
        fn on_before_context_menu(&self, _browser: Option<&mut Browser>, _frame: Option<&mut Frame>, _params: Option<&mut ContextMenuParams>, model: Option<&mut MenuModel>) {
            if let Some(model) = model {
                // MENU_ID_VIEW_SOURCE and MENU_ID_PRINT (cef_menu_id_t).
                model.remove(132);
                model.remove(131);
            }
        }
    }
}

wrap_dev_tools_message_observer! {
    struct Answers {
        shared: Arc<Shared>,
    }

    impl DevToolsMessageObserver {
        fn on_dev_tools_event(&self, _browser: Option<&mut Browser>, method: Option<&CefString>, params: Option<&[u8]>) {
            let (Some(method), Some(params)) = (method, params) else { return };
            if let Ok(mut diagnostics) = self.shared.diagnostics.lock() {
                if let Some(diagnostics) = diagnostics.as_mut() {
                    diagnostics.event(&method.to_string(), params);
                }
            }
        }

        fn on_dev_tools_method_result(&self, browser: Option<&mut Browser>, message_id: c_int, success: c_int, result: Option<&[u8]>) {
            // Loaded from a task of its own on Chromium's loop, not from in
            // here: a navigation started inside DevTools' own callback sends
            // it events while it's still telling its observers this answer,
            // which Chromium flags ("Check failed: !check_reentrancy"), and
            // the app went down soon after (11 Nov).
            // A guard that didn't go in: the page it was for never loads.
            if success != 1 && self.shared.required.lock().is_ok_and(|r| r.contains(&message_id)) {
                if let Ok(mut after) = self.shared.load_after.lock() {
                    after.take();
                }
            }
            let then = self.shared.load_after.lock().ok().and_then(|mut after| after.take_if(|(id, _)| *id == message_id));
            if let (Some((_, url)), Some(browser)) = (then, browser) {
                let mut task = LoadLater::new(browser.clone(), url);
                post_task(ThreadId::UI, Some(&mut task));
            }
            let Some((tx, max_bytes)) = self.shared.calls.lock().ok().and_then(|mut c| c.remove(&message_id)) else { return };
            if result.is_some_and(|bytes| bytes.len() > max_bytes) {
                let _ = tx.send(Err("The DevTools reply exceeded its size limit".into()));
                return;
            }
            let parsed = result.and_then(|bytes| serde_json::from_slice::<Json>(bytes).ok()).unwrap_or(Json::Null);
            let answer = if success == 1 { Ok(parsed) } else { Err(parsed["message"].as_str().unwrap_or("DevTools said no").to_owned()) };
            let _ = tx.send(answer);
        }
    }
}

// The Convex dashboard's first load, once its credentials script is in.
wrap_task! {
    struct LoadLater {
        browser: Browser,
        url: String,
    }

    impl Task {
        fn execute(&self) {
            if let Some(frame) = self.browser.main_frame() {
                frame.load_url(Some(&CefString::from(self.url.as_str())));
            }
        }
    }
}

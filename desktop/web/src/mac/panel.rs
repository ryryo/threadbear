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
// - Nothing downloads unless the parent binds its existing Browser media
//   host; Chromium's View Source isn't offered; what a page logs to its
//   console stays out of Chromium's log.
// - The app hears when it can go back, and when it's loading.
#![expect(
    clippy::too_many_arguments,
    reason = "cef's wrap_client! makes PreviewClient::new take every handler, ten of them; PanelClient adds the permission handler"
)]
use super::host::{
    tb_view_block_browser_input, tb_view_comment_rect, tb_view_has_keyboard, tb_view_input_count,
    tb_view_note_input, tb_view_picture_size, tb_view_remove, tb_view_set_frame,
    tb_view_set_hidden, tb_view_set_parent, tb_view_watch_input, tb_view_wrap_browser,
};
use crate::panel_rules::{
    browse, browser_popup, popup, site, Browse, BrowserPopup, Event, Kind, LeaveGate, Popup,
};
use crate::panel_rules::{
    browse, browser_popup, grants, popup, site, Browse, BrowserPopup, Event, Kind, LeaveGate, Popup,
    LOOPBACK_NETWORK,
};
use cef::*;
use futures::channel::{mpsc, oneshot};
use serde_json::{json, Value as Json};
use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::c_void;
#[cfg(feature = "automation")]
use std::io::Read as _;
use std::os::raw::c_int;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicU32, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
#[cfg(feature = "automation")]
use std::time::Duration;
use std::time::Instant;
use threadbear_core::browser_data::ProfileLease;
use threadbear_core::private_file;

#[cfg(feature = "automation")]
use live_files::StopReason;

pub mod browser_auth;
pub mod browser_auth_cef;
mod browser_contexts;
pub mod browser_permission;
pub mod browser_permission_cef;
mod cef_file_handlers;
pub mod cef_input;
mod cef_profile_factory;
mod diagnostics;
pub mod direct_input;
pub mod environment;
pub mod file_attachment;
mod file_chooser_probe;
mod files;
mod live_diagnostics;
mod live_files;
mod live_prompts;
mod owned_download;
mod pdf_print;
mod popup;
pub(crate) mod profile_host;
mod prompts;

use profile_host::ProfileContext;

type DevToolsReply = oneshot::Sender<Result<Json, String>>;

/// Unique for the life of the app, never reused across a restarted page.
static NEXT_PAGE: AtomicU64 = AtomicU64::new(1);
/// Unique for one app-owned Browser transfer. It is opaque and never encodes
/// a URL, path, page, document or CEF handle.
static NEXT_OWNED_DOWNLOAD: AtomicU64 = AtomicU64::new(1);
/// The largest file one owned transfer may authorize or write.
const MAX_OWNED_DOWNLOAD_BYTES: u64 = 64 * 1024 * 1024;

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
    /// Whether the page is out of sight. A held authentication callback for
    /// a hidden or background page is cancelled before it can show a bar.
    hidden: AtomicBool,
    /// The page's profile binding instance, or 0 for the default/shared
    /// context. A permission lease is scoped to this exact binding.
    profile_instance: u64,
    direct_input: AtomicU64,
    /// The Convex dashboard of a local deployment: it may reach this Mac's
    /// own address (panel_rules::grants).
    local_convex: bool,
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
    /// Browser pages only: SEC-04's one pending permission and its leases.
    permission: Mutex<Option<browser_permission_cef::LivePermission>>,
    #[cfg(feature = "automation")]
    permission_prompt_seen: AtomicBool,
    /// Browser pages only: SEC-02's one held authentication callback.
    auth: Mutex<Option<browser_auth_cef::Live>>,
    /// Browser pages only: native file callbacks and the host bound at open.
    files: OnceLock<Arc<cef_file_handlers::CefFiles>>,
    /// A page to load once DevTools has answered this message: the Convex
    /// dashboard, once its credentials script is sure to run in it.
    load_after: Mutex<Option<(i32, String)>>,
    /// DevTools messages that must succeed before `load_after` loads: a
    /// local page's guards. One failing and the page never loads, rather
    /// than running its scripts without them.
    required: Mutex<Vec<i32>>,
    gone: AtomicBool,
    /// Browser pages only: the native popup children this opener owns.
    popups: Arc<popup::PopupRegistry>,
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

    /// Ends this opener's popup ownership. Close calls happen after the
    /// registry lock is released because CEF may answer them synchronously.
    fn close_popups(&self, owner_closing: bool) {
        let browsers = if owner_closing {
            self.popups.invalidate_owner()
        } else {
            self.popups.advance()
        };
        for browser in browsers {
            popup::close_browser(browser);
        }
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
        if let Some(files) = self.files.get() {
            let _ = files.page_closed();
        }
        if let Ok(mut state) = self.prompts.lock() {
            if let Some(state) = state.as_mut() {
                let _ = state.close();
            }
        }
        if let Ok(mut state) = self.permission.lock() {
            if let Some(state) = state.as_mut() {
                state.clear();
            }
        }
        if let Ok(mut state) = self.auth.lock() {
            if let Some(state) = state.as_mut() {
                state.clear();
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
        Kind::Convex { local: true, .. } => local_convex_context(),
        Kind::Convex { .. } => convex_context(),
        Kind::Preview(_) => super::sealed::context(),
    };
    if context.is_none() && matches!(kind, Kind::Browser | Kind::Preview(_)) {
        return Err("the sealed pages' context isn't there".into());
    }
    // Never Chromium's shared context, which is kept on disk: the page
    // gets a deploy key, and a local one's leave to reach this Mac.
    if context.is_none() && matches!(kind, Kind::Convex { .. }) {
        return Err("the Convex dashboards' context isn't there".into());
    }
    if matches!(kind, Kind::Preview(p) if p.scripts) && !super::sealed::all_rules() {
        return Err("the web runtime couldn't keep a page with scripts off the network here, so it isn't run".into());
    }
    Ok(context)
}

fn panel_client(kind: &Kind, shared: &Arc<Shared>) -> (BrowserSettings, Client) {
    match kind {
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
            let (downloads, file_picker) = match shared.files.get() {
                Some(files) => (files.download_handler(), files.dialog_handler()),
                None => (
                    super::sealed::NoDownloads::new(),
                    PanelFilePicker::new(shared.clone()),
                ),
            };
            let client = PanelClient::new(
                PanelRequests::new(shared.clone()),
                PanelLife::new(shared.clone()),
                PanelLoads::new(shared.clone()),
                PanelDisplay::new(shared.clone()),
                PanelMenu::new(),
                downloads,
                PanelDialogs::new(shared.clone()),
                file_picker,
                PanelFocus::new(shared.clone()),
                PanelFind::new(shared.clone()),
                if matches!(kind, Kind::Browser) {
                    browser_permission_cef::handler(shared.clone())
                } else {
                    PanelPermissions::new(shared.clone())
                },
            );
            (settings, client)
        }
    }
}

pub(crate) fn release_contexts() {
    BROWSER_CONTEXT.take();
    CONVEX_CONTEXT.take();
    LOCAL_CONVEX_CONTEXT.take();
}

/// Content-free popup counts for the automation dump.
pub fn popup_runtime_dump() -> Json {
    popup::runtime_json()
}

/// One opaque receipt for an app-owned Browser transfer. It is minted by the
/// page and recognised only by that page; it carries no URL, path, page,
/// document, frame, display name or CEF handle.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct OwnedDownloadId(u64);

impl OwnedDownloadId {
    fn next() -> Self {
        Self(NEXT_OWNED_DOWNLOAD.fetch_add(1, Ordering::Relaxed).max(1))
    }

    /// The only wire form of a receipt. It is a bounded lowercase hexadecimal
    /// number, never a URL, path, page, document, frame or CEF handle.
    pub fn token(self) -> String {
        format!("{:x}", self.0)
    }

    pub fn parse_token(raw: &str) -> Option<Self> {
        if raw.is_empty()
            || raw.len() > 16
            || !raw
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        {
            return None;
        }
        u64::from_str_radix(raw, 16)
            .ok()
            .filter(|id| *id != 0)
            .map(Self)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum OwnedDownloadStatus {
    Active,
    Completed { bytes: u64, name: String },
    Failed(file_attachment::TransferFailure),
    Cancelled(file_attachment::StopReason),
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OwnedDownloadRefusal {
    StalePage,
    StaleDocument,
    NoFrame,
    Duplicate,
    BadLink(&'static str),
    BadSize,
    Staging(&'static str),
    Start(&'static str),
    Expired,
}

impl OwnedDownloadRefusal {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::StalePage => "the Browser page changed before the download started",
            Self::StaleDocument => "the Browser document changed before the download started",
            Self::NoFrame => "the Browser page has no live main frame",
            Self::Duplicate => "this Browser page already has an owned download",
            Self::BadLink(reason) => reason,
            Self::BadSize => "the download size is outside its bounds",
            Self::Staging(reason) => reason,
            Self::Start(reason) => reason,
            Self::Expired => "the download expired before it could start",
        }
    }
}

impl std::fmt::Display for OwnedDownloadRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A completed owned file, held only by the app until the explicit save
/// registers it. The path is app-internal and never comes from a caller.
pub struct OwnedDownloadArtifact {
    artifact: Option<owned_download::StagedArtifact>,
    dir: Option<PathBuf>,
    page: file_attachment::PageId,
    document: file_attachment::DocumentId,
}

impl OwnedDownloadArtifact {
    pub fn name(&self) -> &str {
        self.artifact
            .as_ref()
            .map_or("download", owned_download::StagedArtifact::name)
    }

    pub fn bytes(&self) -> u64 {
        match &self.artifact {
            Some(artifact) => artifact.bytes(),
            None => 0,
        }
    }

    pub const fn page(&self) -> file_attachment::PageId {
        self.page
    }

    pub const fn document(&self) -> file_attachment::DocumentId {
        self.document
    }

    pub fn mime(&self) -> &str {
        // The checked staging metadata is the only MIME source. A missing
        // artifact still gets the generic binary type so a caller cannot
        // mistake an absent file for an active document.
        self.artifact.as_ref().map_or(
            "application/octet-stream",
            owned_download::StagedArtifact::mime,
        )
    }

    pub fn has_active_content(&self) -> bool {
        self.artifact
            .as_ref()
            .is_none_or(|artifact| owned_download::active_mime(artifact.mime()))
    }

    /// The exact native file and its stamp, for the app's private store.
    /// Never serialized and never returned to a Browser caller.
    pub fn file(&self) -> Option<(&Path, threadbear_core::private_file::FileStamp)> {
        self.artifact
            .as_ref()
            .map(|artifact| (artifact.path(), artifact.stamp()))
    }
}

impl Drop for OwnedDownloadArtifact {
    fn drop(&mut self) {
        drop(self.artifact.take());
        if let Some(dir) = self.dir.take() {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

struct OwnedJob {
    id: OwnedDownloadId,
    page: file_attachment::PageId,
    document: file_attachment::DocumentId,
    deadline: Instant,
    dir: Option<PathBuf>,
    download: Option<owned_download::OwnedDownload>,
}

impl Drop for OwnedJob {
    fn drop(&mut self) {
        drop(self.download.take());
        if let Some(dir) = self.dir.take() {
            let _ = std::fs::remove_dir(dir);
        }
    }
}

thread_local! {
    /// The local deployments' dashboards' context, kept apart from the cloud
    /// ones': Chromium remembers a permission for a site in its context, and
    /// only these pages may reach this Mac's own address.
    static LOCAL_CONVEX_CONTEXT: RefCell<Option<RequestContext>> = const { RefCell::new(None) };
}

fn local_convex_context() -> Option<RequestContext> {
    LOCAL_CONVEX_CONTEXT.with(|c| {
        if c.borrow().is_none() {
            *c.borrow_mut() =
                request_context_create_context(Some(&RequestContextSettings::default()), None);
        }
        c.borrow().clone()
    })
}

const _: () = assert!(
    LOOPBACK_NETWORK
        == sys::cef_permission_request_types_t::CEF_PERMISSION_TYPE_LOOPBACK_NETWORK as u32
);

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
    /// Fixture-only request handle. Production paths never set it.
    #[cfg(feature = "automation")]
    fixture_download: RefCell<Option<owned_download::OwnedDownload>>,
    /// The one private run directory for the fixture request, if any.
    #[cfg(feature = "automation")]
    fixture_staging: RefCell<Option<PathBuf>>,
    /// App-owned Browser transfers started from this exact page/document.
    owned_downloads: RefCell<Vec<OwnedJob>>,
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
        Self::open_inner(parent, url, kind, None, None)
    }

    /// A Browser page with the parent's existing private media host. The
    /// existing `open` and profile paths keep their behavior; this is opt-in.
    pub fn open_with_file_host(
        parent: *mut c_void,
        url: &str,
        kind: Kind,
        file_host: Option<Arc<dyn file_attachment::FileAttachmentHost>>,
    ) -> Result<(PanelPage, mpsc::UnboundedReceiver<Event>), String> {
        Self::open_inner(parent, url, kind, None, file_host)
    }

    /// W07 profile selection plus the W06 private file host, for a Browser
    /// page that needs both. Other page kinds keep their default paths.
    pub(crate) fn open_with_profile_and_file_host(
        parent: *mut c_void,
        url: &str,
        kind: Kind,
        profile: Option<ProfileContext>,
        file_host: Option<Arc<dyn file_attachment::FileAttachmentHost>>,
    ) -> Result<(PanelPage, mpsc::UnboundedReceiver<Event>), String> {
        Self::open_inner(parent, url, kind, profile, file_host)
    }

    fn open_inner(
        parent: *mut c_void,
        url: &str,
        kind: Kind,
        profile: Option<ProfileContext>,
        mut file_host: Option<Arc<dyn file_attachment::FileAttachmentHost>>,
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
            hidden: AtomicBool::new(true),
            profile_instance: profile
                .as_ref()
                .map(|profile| profile.lease().instance().get())
                .unwrap_or(0),
            direct_input: AtomicU64::new(u64::MAX),
            local_convex: matches!(kind, Kind::Convex { local: true, .. }),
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
            permission: Mutex::new(None),
            #[cfg(feature = "automation")]
            permission_prompt_seen: AtomicBool::new(false),
            auth: Mutex::new(None),
            files: OnceLock::new(),
            load_after: Mutex::new(None),
            required: Mutex::new(Vec::new()),
            gone: AtomicBool::new(false),
            popups: Arc::new(popup::PopupRegistry::default()),
        });
        if matches!(&kind, Kind::Browser) {
            let page = prompts::PageId::new(NEXT_PAGE.fetch_add(1, Ordering::Relaxed));
            if let Ok(mut state) = shared.permission.lock() {
                *state = Some(browser_permission_cef::LivePermission::new(
                    page,
                    shared.profile_instance,
                ));
            }
            if let Ok(mut state) = shared.auth.lock() {
                *state = Some(browser_auth_cef::new(page, shared.profile_instance));
            }
            let files = file_attachment::attach(page, Arc::downgrade(&shared), file_host.take());
            let _ = shared.files.set(files);
        } else if file_host.is_some() {
            return Err("file attachment is only for Browser pages".into());
        }
        if shared.files.get().is_some() {
            let mut timer = ExpireBrowserFiles::new(Arc::downgrade(&shared));
            post_delayed_task(ThreadId::UI, Some(&mut timer), 1000);
        }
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
        let (settings, mut client) = panel_client(&kind, &shared);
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
            #[cfg(feature = "automation")]
            fixture_download: RefCell::new(None),
            #[cfg(feature = "automation")]
            fixture_staging: RefCell::new(None),
            owned_downloads: RefCell::new(Vec::new()),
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
        if let Kind::Convex {
            credentials_script, ..
        } = kind
        {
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

    /// Goes to `url`, another of the panel's own site's pages, as a link in
    /// the page would: Reload still goes back to the panel's own page, and
    /// Back to where it was. Another site's address is ignored.
    pub fn visit(&self, url: &str) {
        if site(url).is_none_or(|s| s != self.shared.home()) {
            return;
        }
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

    /// Whether the page may talk to this Mac's own address: only a local
    /// deployment's Convex dashboard (panel_rules::grants).
    pub fn reaches_this_mac(&self) -> bool {
        self.shared.local_convex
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

    /// The CEF page identity for this Browser page. It is fixed for the
    /// page's life and is the same identity `file_offer`/`FileGrantKey` use.
    pub fn file_page_id(&self) -> Option<file_attachment::PageId> {
        self.shared.files.get()?.page_id().ok()
    }

    /// The live main-frame document identity at this instant. It advances
    /// only on a real cross-document commit, so a file-offer capability can
    /// be bound before dispatch and checked again by CEF.
    pub fn file_document_id(&self) -> Option<file_attachment::DocumentId> {
        self.shared.files.get()?.document_id().ok()
    }

    /// The main frame's CEF identifier. It stays the same across a
    /// cross-document commit, so a caller checks it with the document id,
    /// never instead of it.
    pub fn main_frame_id(&self) -> Option<String> {
        self.browser
            .main_frame()
            .map(|frame| CefString::from(&frame.identifier()).to_string())
            .filter(|id| !id.is_empty())
    }

    /// Fixture-only: start the app-owned adapter against a fixed loopback
    /// route of the current Browser fixture page. No caller URL or path is
    /// accepted; `case` names one reviewed route and `expected_bytes` is the
    /// exact payload the fixture server serves.
    #[cfg(feature = "automation")]
    pub fn fixture_download_start(
        &self,
        case: &str,
        expected_bytes: u64,
        root: &Path,
    ) -> Result<(), String> {
        let address = self.address();
        let origin = site(&address).ok_or("the fixture page is not a web address")?;
        if !origin.starts_with("http://127.0.0.1:") {
            return Err("the fixture download needs the loopback fixture page".to_owned());
        }
        let path =
            fixture_download_path(case).ok_or("that fixture download case is not allowed")?;
        let plan =
            owned_download::RequestPlan::for_exposed_link(&format!("{origin}{path}"), &address)
                .map_err(|refusal| refusal.as_str().to_owned())?;
        let page = self
            .file_page_id()
            .ok_or("the fixture page has no CEF page identity")?;
        let document = self
            .file_document_id()
            .ok_or("the fixture page has no current document")?;
        let mut frame = self
            .browser
            .main_frame()
            .ok_or("the fixture page has no live main frame")?;
        let frame_identifier = CefString::from(&frame.identifier()).to_string();
        let frame_url = CefString::from(&frame.url()).to_string();
        let witness =
            owned_download::DocumentWitness::new(page, document, &frame_identifier, &frame_url)
                .map_err(|refusal| refusal.as_str().to_owned())?;
        private_file::dir(root)
            .map_err(|_| "the fixture staging root is unavailable".to_owned())?;
        let run_dir = private_file::staging_dir(root, "fixture")
            .map_err(|_| "the fixture staging folder is unavailable".to_owned())?;
        let staging = owned_download::Staging::create(&run_dir, "download.partial")
            .map_err(|refusal| refusal.as_str().to_owned())?;
        let limits = owned_download::Limits::new(
            expected_bytes,
            expected_bytes,
            64,
            Duration::from_secs(15),
        )
        .map_err(|refusal| refusal.as_str().to_owned())?;
        let _ = self.fixture_download.borrow_mut().take();
        if let Some(previous) = self.fixture_staging.borrow_mut().take() {
            let _ = std::fs::remove_dir(previous);
        }
        match owned_download::start(
            &mut frame,
            plan,
            witness,
            staging,
            limits,
            Instant::now(),
            true,
        ) {
            Ok(download) => {
                *self.fixture_download.borrow_mut() = Some(download);
                *self.fixture_staging.borrow_mut() = Some(run_dir);
                Ok(())
            }
            Err(refusal) => {
                let _ = std::fs::remove_dir(&run_dir);
                Err(refusal.as_str().to_owned())
            }
        }
    }

    /// Fixture-only: one poll of the request. A terminal answer never carries
    /// a path; a completed answer carries the bounded staged text and mode.
    #[cfg(feature = "automation")]
    pub fn fixture_download_poll(&self) -> Result<Json, String> {
        let terminal = {
            let mut slot = self.fixture_download.borrow_mut();
            let Some(download) = slot.as_mut() else {
                return Err("there is no fixture download".to_owned());
            };
            match download.status() {
                owned_download::OwnedStatus::Awaiting | owned_download::OwnedStatus::Active => {
                    return Ok(json!({ "status": "active", "staged": false }));
                }
                owned_download::OwnedStatus::Completed => {
                    let artifact = download
                        .take_completed()
                        .ok_or("the fixture download completed without an artifact")?;
                    *slot = None;
                    Ok(artifact)
                }
                owned_download::OwnedStatus::Failed(failure) => {
                    let gate = download.failure_gate();
                    *slot = None;
                    Err(("failed", failure.as_str(), gate))
                }
                owned_download::OwnedStatus::Cancelled(reason) => {
                    *slot = None;
                    Err(("cancelled", reason.as_str(), None))
                }
            }
        };
        match terminal {
            Ok(artifact) => self.fixture_artifact_reply(artifact),
            Err((status, reason, gate)) => Ok(self.fixture_terminal(status, reason, gate)),
        }
    }

    /// Fixture-only: navigate the current main frame to a fixed same-origin
    /// fixture page, then cancel exactly as the parent's document-change
    /// path will. No caller URL is accepted.
    #[cfg(feature = "automation")]
    pub fn fixture_download_navigate(&self) -> Result<Json, String> {
        let origin = site(&self.address()).ok_or("the fixture page is not a web address")?;
        if !origin.starts_with("http://127.0.0.1:") {
            return Err("the fixture download needs the loopback fixture page".to_owned());
        }
        if let Some(frame) = self.browser.main_frame() {
            let next = format!("{origin}/second");
            frame.load_url(Some(&CefString::from(next.as_str())));
        }
        self.fixture_download_cancel("navigation")
    }

    /// Fixture-only: the close path drops the request, whose `Drop` cancels
    /// with `PageClosed`.
    #[cfg(feature = "automation")]
    pub fn fixture_download_close(&self) -> Result<Json, String> {
        let download = self.fixture_download.borrow_mut().take();
        drop(download);
        let empty = self.fixture_staging_empty();
        self.fixture_clear();
        Ok(json!({
            "status": "cancelled",
            "reason": StopReason::PageClosed.as_str(),
            "staged": false,
            "staging_empty": empty,
        }))
    }

    #[cfg(feature = "automation")]
    pub fn fixture_download_cancel(&self, reason: &str) -> Result<Json, String> {
        let reason = match reason {
            "navigation" => StopReason::Navigation,
            "close" => StopReason::PageClosed,
            "expired" => StopReason::Expired,
            _ => return Err("that fixture cancellation is not allowed".to_owned()),
        };
        let download = self.fixture_download.borrow_mut().take();
        if let Some(mut download) = download {
            download.cancel(reason);
        }
        let empty = self.fixture_staging_empty();
        self.fixture_clear();
        Ok(json!({
            "status": "cancelled",
            "reason": reason.as_str(),
            "staged": false,
            "staging_empty": empty,
        }))
    }

    #[cfg(feature = "automation")]
    fn fixture_artifact_reply(
        &self,
        artifact: owned_download::StagedArtifact,
    ) -> Result<Json, String> {
        let path = artifact.path();
        let file = private_file::open_private(path)
            .map_err(|_| "the fixture artifact is unavailable".to_owned())?;
        let metadata = file
            .metadata()
            .map_err(|_| "the fixture artifact cannot be measured".to_owned())?;
        let bytes = artifact.bytes();
        let mut text = String::new();
        file.take(4096)
            .read_to_string(&mut text)
            .map_err(|_| "the fixture artifact is not the expected text".to_owned())?;
        #[cfg(unix)]
        let mode = {
            use std::os::unix::fs::PermissionsExt as _;
            metadata.permissions().mode() & 0o777
        };
        #[cfg(not(unix))]
        let mode = 0_u32;
        drop(artifact);
        let empty = self.fixture_staging_empty();
        self.fixture_clear();
        Ok(json!({
            "status": "completed",
            "reason": null,
            "staged": true,
            "staging_empty": empty,
            "bytes": bytes,
            "mode": mode,
            "text": text,
        }))
    }

    #[cfg(feature = "automation")]
    fn fixture_terminal(&self, status: &str, reason: &str, gate: Option<&str>) -> Json {
        let empty = self.fixture_staging_empty();
        self.fixture_clear();
        json!({
            "status": status,
            "reason": reason,
            "gate": gate,
            "staged": false,
            "staging_empty": empty,
        })
    }

    #[cfg(feature = "automation")]
    fn fixture_staging_empty(&self) -> bool {
        self.fixture_staging
            .borrow()
            .as_ref()
            .and_then(|dir| std::fs::read_dir(dir).ok())
            .is_some_and(|mut entries| entries.next().is_none())
    }

    #[cfg(feature = "automation")]
    fn fixture_clear(&self) {
        if let Some(dir) = self.fixture_staging.borrow_mut().take() {
            let _ = std::fs::remove_dir(dir);
        }
    }

    /// Starts exactly one app-owned Browser transfer for the current
    /// document. Production takes the exact size from the first response's own
    /// `Content-Length`, never from a DOM value, agent value or second HEAD.
    pub fn owned_download_start(
        &self,
        link_url: &str,
        page: file_attachment::PageId,
        document: file_attachment::DocumentId,
        root: &Path,
        deadline: Instant,
    ) -> Result<OwnedDownloadId, OwnedDownloadRefusal> {
        self.owned_download_begin(link_url, page, document, None, root, deadline)
    }

    /// The exact-length fixture path, automation-only and independent of
    /// production. The response must declare and deliver exactly
    /// `expected_bytes`; a shorter, longer, unknown or ambiguous response
    /// fails and removes staging.
    #[cfg(feature = "automation")]
    pub fn owned_download_start_exact(
        &self,
        link_url: &str,
        page: file_attachment::PageId,
        document: file_attachment::DocumentId,
        expected_bytes: u64,
        root: &Path,
        deadline: Instant,
    ) -> Result<OwnedDownloadId, OwnedDownloadRefusal> {
        if expected_bytes == 0 || expected_bytes > MAX_OWNED_DOWNLOAD_BYTES {
            return Err(OwnedDownloadRefusal::BadSize);
        }
        self.owned_download_begin(
            link_url,
            page,
            document,
            Some(expected_bytes),
            root,
            deadline,
        )
    }

    fn owned_download_begin(
        &self,
        link_url: &str,
        page: file_attachment::PageId,
        document: file_attachment::DocumentId,
        expected_bytes: Option<u64>,
        root: &Path,
        deadline: Instant,
    ) -> Result<OwnedDownloadId, OwnedDownloadRefusal> {
        if !self.shared.browsing || self.file_page_id() != Some(page) {
            return Err(OwnedDownloadRefusal::StalePage);
        }
        if self.file_document_id() != Some(document) {
            return Err(OwnedDownloadRefusal::StaleDocument);
        }
        let address = self.address();
        let plan = owned_download::RequestPlan::for_exposed_link(link_url, &address)
            .map_err(|refusal| OwnedDownloadRefusal::BadLink(refusal.as_str()))?;
        if self
            .owned_downloads
            .borrow()
            .iter()
            .any(|job| job.page == page)
        {
            return Err(OwnedDownloadRefusal::Duplicate);
        }
        let now = Instant::now();
        let ttl = deadline.saturating_duration_since(now);
        if ttl.is_zero() {
            return Err(OwnedDownloadRefusal::Expired);
        }
        let limits = match expected_bytes {
            Some(expected) => owned_download::Limits::new(expected, expected, 120, ttl),
            None => owned_download::Limits::bounded(MAX_OWNED_DOWNLOAD_BYTES, 120, ttl),
        }
        .map_err(|_| OwnedDownloadRefusal::BadSize)?;
        private_file::dir(root).map_err(|_| {
            OwnedDownloadRefusal::Staging("the private download folder is unavailable")
        })?;
        let run_dir = private_file::staging_dir(root, "owned-download-").map_err(|_| {
            OwnedDownloadRefusal::Staging("the private download folder is unavailable")
        })?;
        let staging = match owned_download::Staging::create(&run_dir, "download.partial") {
            Ok(staging) => staging,
            Err(refusal) => {
                let _ = std::fs::remove_dir(&run_dir);
                return Err(OwnedDownloadRefusal::Staging(refusal.as_str()));
            }
        };
        let Some(mut frame) = self.browser.main_frame() else {
            let _ = std::fs::remove_dir(&run_dir);
            return Err(OwnedDownloadRefusal::NoFrame);
        };
        let frame_identifier = CefString::from(&frame.identifier()).to_string();
        let frame_url = CefString::from(&frame.url()).to_string();
        let witness = match owned_download::DocumentWitness::new(
            page,
            document,
            &frame_identifier,
            &frame_url,
        ) {
            Ok(witness) => witness,
            Err(refusal) => {
                let _ = std::fs::remove_dir(&run_dir);
                return Err(OwnedDownloadRefusal::Start(refusal.as_str()));
            }
        };
        let download =
            match owned_download::start(&mut frame, plan, witness, staging, limits, now, false) {
                Ok(download) => download,
                Err(refusal) => {
                    let _ = std::fs::remove_dir(&run_dir);
                    return Err(OwnedDownloadRefusal::Start(refusal.as_str()));
                }
            };
        let id = OwnedDownloadId::next();
        self.owned_downloads.borrow_mut().push(OwnedJob {
            id,
            page,
            document,
            deadline: now + ttl,
            dir: Some(run_dir),
            download: Some(download),
        });
        Ok(id)
    }

    /// Pure status: no take, move, registration, consumption or permission
    /// change. Expiry and ownership loss are reported without being applied.
    pub fn owned_download_status(&self, id: OwnedDownloadId) -> OwnedDownloadStatus {
        let jobs = self.owned_downloads.borrow();
        let Some(job) = jobs.iter().find(|job| job.id == id) else {
            return OwnedDownloadStatus::Unknown;
        };
        if self.file_page_id() != Some(job.page) || self.file_document_id() != Some(job.document) {
            return OwnedDownloadStatus::Cancelled(file_attachment::StopReason::Navigation);
        }
        if Instant::now() >= job.deadline {
            return OwnedDownloadStatus::Cancelled(file_attachment::StopReason::Expired);
        }
        match job
            .download
            .as_ref()
            .map(owned_download::OwnedDownload::status)
        {
            Some(owned_download::OwnedStatus::Awaiting | owned_download::OwnedStatus::Active) => {
                OwnedDownloadStatus::Active
            }
            Some(owned_download::OwnedStatus::Completed) => match job
                .download
                .as_ref()
                .and_then(owned_download::OwnedDownload::completed_view)
            {
                Some((bytes, name)) => OwnedDownloadStatus::Completed { bytes, name },
                None => OwnedDownloadStatus::Failed(file_attachment::TransferFailure::Interrupted),
            },
            Some(owned_download::OwnedStatus::Failed(failure)) => {
                OwnedDownloadStatus::Failed(failure)
            }
            Some(owned_download::OwnedStatus::Cancelled(reason)) => {
                OwnedDownloadStatus::Cancelled(reason)
            }
            None => OwnedDownloadStatus::Unknown,
        }
    }

    /// Explicit write: consumes the one verified completed file. It refuses
    /// before taking anything when the page/document/deadline no longer match.
    pub fn owned_download_save(&self, id: OwnedDownloadId) -> Option<OwnedDownloadArtifact> {
        let mut jobs = self.owned_downloads.borrow_mut();
        let at = jobs.iter().position(|job| job.id == id)?;
        if self.file_page_id() != Some(jobs[at].page)
            || self.file_document_id() != Some(jobs[at].document)
            || Instant::now() >= jobs[at].deadline
            || !matches!(
                jobs[at].download.as_ref()?.status(),
                owned_download::OwnedStatus::Completed
            )
        {
            return None;
        }
        let artifact = jobs[at].download.as_ref()?.take_completed()?;
        let mut job = jobs.remove(at);
        Some(OwnedDownloadArtifact {
            artifact: Some(artifact),
            dir: job.dir.take(),
            page: job.page,
            document: job.document,
        })
    }

    pub fn owned_download_cancel(
        &self,
        id: OwnedDownloadId,
        reason: file_attachment::StopReason,
    ) -> bool {
        let mut jobs = self.owned_downloads.borrow_mut();
        let Some(at) = jobs.iter().position(|job| job.id == id) else {
            return false;
        };
        let mut job = jobs.remove(at);
        if let Some(download) = job.download.as_mut() {
            let _ = download.cancel(reason);
        }
        true
    }

    pub fn owned_download_cancel_all(&self, reason: file_attachment::StopReason) {
        let mut jobs = std::mem::take(&mut *self.owned_downloads.borrow_mut());
        for job in &mut jobs {
            if let Some(download) = job.download.as_mut() {
                let _ = download.cancel(reason);
            }
        }
    }

    /// Arms the one exact passive witness for a typed `file_offer`. The frame
    /// and node were resolved by Chromium's own hit test at the exact target
    /// point immediately before the click. This grants nothing by itself.
    pub fn arm_file_chooser_probe(
        &self,
        frame: &str,
        backend: i64,
        mode: file_attachment::NativeChooserMode,
        document: file_attachment::DocumentId,
        deadline: std::time::Instant,
    ) -> Result<(), String> {
        self.shared
            .files
            .get()
            .ok_or_else(|| "the page's file state is unavailable".to_owned())?
            .arm_file_chooser_probe(frame, backend, mode, document, deadline)
            .map_err(|error| error.as_str().to_owned())
    }

    /// Drops the page's probe. A later agent chooser fails closed until
    /// another command arms one.
    pub fn disarm_file_chooser_probe(&self) {
        if let Some(files) = self.shared.files.get() {
            files.disarm_agent_file_offer();
        }
    }

    /// Starts a blank observation for a new typed file_offer request.
    pub fn reset_file_chooser_observation(&self) {
        if let Some(files) = self.shared.files.get() {
            files.reset_file_chooser_observation();
        }
    }

    /// Static observation names for the one file-offer request on this page:
    /// event, callback, decision, slot. It carries no URL, path, mode, frame,
    /// node or page identity.
    pub fn file_chooser_state(&self) -> Option<[&'static str; 4]> {
        self.shared.files.get()?.chooser_state()
    }

    /// The current app-owned Browser file offer, if one is waiting. Every
    /// offer here is `ChooserOwner::Agent`; a person's ordinary native picker
    /// never appears here and stays with CEF.
    pub fn file_offer(&self) -> Option<file_attachment::ChooserView> {
        let files = self.shared.files.get()?;
        files
            .pending()
            .ok()?
            .into_iter()
            .find_map(|pending| match pending {
                files::FilePending::Chooser(view) => Some(view),
                files::FilePending::Download(_) => None,
            })
    }

    /// Current callback-owned Browser downloads, for a status view or an
    /// exact cancellation. The conversation check stays with the caller.
    pub fn file_downloads(&self) -> Vec<file_attachment::DownloadView> {
        self.shared
            .files
            .get()
            .and_then(|files| files.pending().ok())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|pending| match pending {
                files::FilePending::Download(view) => Some(view),
                files::FilePending::Chooser(_) => None,
            })
            .collect()
    }

    /// Open one app-owned exact offer with no CEF callback. The GPUI side has
    /// already resolved the live object; `Files` still mints the one-use id
    /// under the page/document deadline.
    pub fn open_exact_file_offer(
        &self,
        mode: file_attachment::NativeChooserMode,
        origin: &str,
        accept: &str,
        deadline: std::time::Instant,
    ) -> Result<file_attachment::ChooserView, String> {
        if std::time::Instant::now() >= deadline {
            return Err("the file offer expired".to_owned());
        }
        self.shared
            .files
            .get()
            .ok_or_else(|| "the page's file state is unavailable".to_owned())?
            .open_exact_chooser(mode, Some(origin), accept)
    }

    /// Answer an exact app-owned offer. There is no CEF callback; the host
    /// keeps the staged paths until the document changes, closes or the app
    /// explicitly cancels them.
    pub fn answer_exact_file_offer(
        &self,
        id: file_attachment::ChooserId,
        files: Vec<file_attachment::FileHandle>,
    ) -> Result<file_attachment::LiveChooserAnswer, file_attachment::CefFileError> {
        self.shared
            .files
            .get()
            .ok_or(file_attachment::CefFileError::Unavailable)?
            .answer_exact_chooser(id, files)
    }

    /// Answer the exact Browser file offer after staging each opaque handle
    /// and storing its `FileGrantKey`. The state rejects a stale page,
    /// document, deadline, owner-mismatched grant or over-cap selection.
    pub fn answer_file_offer(
        &self,
        id: file_attachment::ChooserId,
        files: Vec<file_attachment::FileHandle>,
    ) -> Result<file_attachment::LiveChooserAnswer, file_attachment::CefFileError> {
        self.shared
            .files
            .get()
            .ok_or(file_attachment::CefFileError::Unavailable)?
            .answer_chooser(id, files)
    }

    pub fn cancel_file_offer(
        &self,
        id: file_attachment::ChooserId,
    ) -> Result<bool, file_attachment::CefFileError> {
        self.shared
            .files
            .get()
            .ok_or(file_attachment::CefFileError::Unavailable)?
            .cancel_chooser(id)
    }

    /// Cancel one callback-owned Browser download by its exact page,
    /// document and serial. The caller must also have checked that the
    /// conversation owns this page.
    pub fn cancel_file_download(
        &self,
        id: file_attachment::DownloadId,
    ) -> Result<Option<file_attachment::DownloadTerminal>, file_attachment::CefFileError> {
        self.shared
            .files
            .get()
            .ok_or(file_attachment::CefFileError::Unavailable)?
            .cancel_download(id)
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

    /// SEC-04: the one pending Browser permission, if the person can answer it.
    pub fn permission_request(&self) -> Option<browser_permission_cef::PermissionView> {
        self.shared
            .permission
            .lock()
            .ok()?
            .as_ref()?
            .view(std::time::Instant::now())
    }

    #[cfg(feature = "automation")]
    pub fn permission_prompt_seen(&self) -> bool {
        self.shared.permission_prompt_seen.load(Ordering::Acquire)
    }

    /// The last settlement this page observed, for the automation fixture's
    /// causal assertion. It is a diagnostic, never a grant.
    pub fn last_permission(&self) -> Option<browser_permission_cef::PermissionDecision> {
        self.shared
            .permission
            .lock()
            .ok()?
            .as_ref()?
            .last()
            .cloned()
    }

    /// The CEF page identity the pending request was bound to.
    pub fn permission_page_id(&self) -> Option<u64> {
        self.shared
            .permission
            .lock()
            .ok()?
            .as_ref()
            .map(|state| state.page().get())
    }

    /// The live main-frame document identity for the pending request.
    pub fn permission_document_id(&self) -> Option<u64> {
        self.shared
            .permission
            .lock()
            .ok()?
            .as_ref()
            .map(|state| state.document().get())
    }

    /// The ownership generation the pending lease was bound to.
    pub fn permission_generation(&self) -> Option<u64> {
        self.shared
            .permission
            .lock()
            .ok()?
            .as_ref()
            .map(|state| state.generation())
    }

    /// Consume an existing lease for this exact request, without a new person
    /// action. Returns true only when the request was settled.
    pub fn auto_permission(
        &self,
        id: u64,
        selected: &browser_permission_cef::SelectedPermissionContext,
        os_media: browser_permission_cef::OsMedia,
    ) -> bool {
        let settled = self.shared.permission.lock().ok().and_then(|mut state| {
            state
                .as_mut()?
                .auto(id, selected, os_media, std::time::Instant::now())
        });
        if let Some(settled) = settled {
            settled.settle();
            true
        } else {
            false
        }
    }

    /// Answer the one pending request after the person's one operation. The
    /// app-owned context is checked again inside the page state; a stale,
    /// cross-origin or unowned answer settles nothing and returns false.
    pub fn answer_permission(
        &self,
        id: u64,
        choice: browser_permission_cef::PermissionChoice,
        selected: &browser_permission_cef::SelectedPermissionContext,
        os_media: browser_permission_cef::OsMedia,
    ) -> bool {
        let settled = self.shared.permission.lock().ok().and_then(|mut state| {
            state
                .as_mut()?
                .answer(id, choice, selected, os_media, std::time::Instant::now())
        });
        if let Some(settled) = settled {
            settled.settle();
            true
        } else {
            false
        }
    }

    /// A still-selected page can have one outstanding system prompt. The
    /// returned token names exactly that prompt; only it may settle the
    /// callback after the asynchronous OS answer.
    pub fn start_permission_os_request(
        &self,
        id: u64,
        selected: &browser_permission_cef::SelectedPermissionContext,
    ) -> Option<u64> {
        self.shared.permission.lock().ok().and_then(|mut state| {
            state
                .as_mut()?
                .start_os_request(id, selected, std::time::Instant::now())
        })
    }

    /// Settle the one in-flight OS answer only when its token still names the
    /// pending callback. The page checks the selected identity again inside.
    pub fn answer_permission_os(
        &self,
        id: u64,
        token: u64,
        choice: browser_permission_cef::PermissionChoice,
        selected: &browser_permission_cef::SelectedPermissionContext,
        os_media: browser_permission_cef::OsMedia,
    ) -> bool {
        let settled = self.shared.permission.lock().ok().and_then(|mut state| {
            state.as_mut()?.answer_os(
                id,
                token,
                choice,
                selected,
                os_media,
                std::time::Instant::now(),
            )
        });
        if let Some(settled) = settled {
            settled.settle();
            true
        } else {
            false
        }
    }

    /// The tab lost selection or is closing: its pending request is denied
    /// and every cached lease for this page is revoked.
    pub fn dismiss_permission(&self) {
        let settled = self
            .shared
            .permission
            .lock()
            .ok()
            .and_then(|mut state| state.as_mut()?.dismiss());
        if let Some(settled) = settled {
            settled.settle();
        }
    }

    /// SEC-02: the one held Browser authentication challenge, if the person
    /// can answer it. It carries only redacted native facts.
    pub fn auth_request(&self) -> Option<browser_auth_cef::AuthView> {
        self.shared
            .auth
            .lock()
            .ok()
            .and_then(|state| state.as_ref()?.view(std::time::Instant::now()))
    }

    pub fn last_auth(&self) -> Option<browser_auth_cef::AuthDecision> {
        self.shared
            .auth
            .lock()
            .ok()
            .and_then(|state| state.as_ref()?.last().cloned())
    }

    pub fn auth_page_id(&self) -> Option<u64> {
        self.shared
            .auth
            .lock()
            .ok()
            .and_then(|state| state.as_ref().map(|state| state.page().get()))
    }

    /// The live main-frame document identity for the held challenge.
    pub fn auth_document_id(&self) -> Option<u64> {
        self.shared
            .auth
            .lock()
            .ok()
            .and_then(|state| state.as_ref().map(|state| state.document().get()))
    }

    /// The ownership generation the held challenge was bound to.
    pub fn auth_generation(&self) -> Option<u64> {
        self.shared
            .auth
            .lock()
            .ok()
            .and_then(|state| state.as_ref().map(|state| state.generation()))
    }

    /// Answer exactly one held challenge. The selected context is checked
    /// again inside the page state; a stale or cross-context answer cancels
    /// rather than leaving the CEF callback open.
    pub fn answer_auth(
        &self,
        id: u64,
        answer: browser_auth::AuthAnswer,
        selected: &browser_auth::SelectedAuthContext,
    ) -> bool {
        let settled = self.shared.auth.lock().ok().and_then(|mut state| {
            let state = state.as_mut()?;
            match state.answer(id, answer, selected, std::time::Instant::now()) {
                browser_auth::AnswerOutcome::Settled(settled) => Some(settled),
                browser_auth::AnswerOutcome::Refused => None,
            }
        });
        if let Some(settled) = settled {
            settled.settle();
            self.shared.send(Event::Changed);
            true
        } else {
            false
        }
    }

    /// The tab lost selection, was replaced or is closing: settle its held
    /// callback as a cancel.
    pub fn dismiss_auth(&self) {
        let settled = self
            .shared
            .auth
            .lock()
            .ok()
            .and_then(|mut state| state.as_mut()?.dismiss());
        if let Some(settled) = settled {
            settled.settle();
            self.shared.send(Event::Changed);
        }
    }

    /// The CEF browser is closing while its callback is still valid.
    pub fn close_auth(&self) {
        let settled = self
            .shared
            .auth
            .lock()
            .ok()
            .and_then(|mut state| state.as_mut()?.page_closed());
        if let Some(settled) = settled {
            settled.settle();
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
        self.shared.hidden.store(hidden, Ordering::Release);
        // SAFETY: self.view is the browser's own NSView (or null, which the shim
        // ignores), kept alive by its parent until drop removes it; PanelPage
        // isn't Send, so this is on the main thread.
        unsafe { tb_view_set_hidden(self.display_view, hidden) };
        if hidden {
            self.dismiss_permission();
            self.dismiss_auth();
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

    /// CEF's `CefBrowserHost::PrintToPDF`, the agent-only PDF path. It writes
    /// to `path` and reports completion once through `done`. It never opens a
    /// print dialog or evaluates page script. CEF cannot cancel an ongoing
    /// job: the caller keeps the destination owned until `done`.
    pub fn print_to_pdf(
        &self,
        path: &std::path::Path,
        done: impl FnOnce(Option<String>, bool) + Send + 'static,
    ) -> Result<(), String> {
        let Some(host) = self.browser.host() else {
            return Err("The page has no browser host".to_owned());
        };
        pdf_print::print(&host, path, done)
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

    /// Content-free popup lifecycle metadata for the automation dump.
    pub fn popup_dump(&self) -> Json {
        popup::snapshot_json(self.shared.popups.snapshot())
    }

    /// Whether this page can have the human inspector at all. Only a Browser
    /// page may: a sealed preview, the Convex dashboard and a patch panel keep
    /// their own kinds and are refused here as well as by the menu.
    pub fn is_browser_page(&self) -> bool {
        self.shared.browsing && !self.shared.gone.load(Ordering::Acquire)
    }

    /// Opens CEF's own inspector for this exact browser, associated with it
    /// alone. `None` makes CEF put it in a separate window, as Chrome's own
    /// DevTools window is; there is no remote-debugging port or page bridge.
    /// CEF focuses an inspector that is already open and ignores the other
    /// arguments. Shapes the same pinned call the CEF header documents:
    /// `ShowDevTools(windowInfo, client, settings, inspect_element_at)`.
    /// Returns whether the browser host accepted the request; CEF's call has
    /// no failure result of its own. Runs on the app's UI thread, which CEF
    /// requires: `HasDevTools` documents it, and `ShowDevTools` posts to the
    /// UI thread internally when called elsewhere.
    pub fn show_dev_tools(&self) -> bool {
        if !self.is_browser_page() {
            return false;
        }
        // The requested tab URL is not the document yet: a loading page or the
        // initial `about:blank` must not be promoted into an inspected page.
        let address = self.address();
        if self.loading() || address.is_empty() || address == "about:blank" {
            return false;
        }
        if site(&address).is_none() {
            return false;
        }
        let Some(host) = self.browser.host() else {
            return false;
        };
        host.show_dev_tools(None, None, None, None);
        // CEF installs its DevTools browser host synchronously when the open
        // is allowed. `ShowDevTools` has no return value, so read the actual
        // association now rather than claiming a window that was refused.
        host.has_dev_tools() != 0
    }

    /// Closes this browser's associated inspector, if any. No other page or
    /// another tab's inspector is touched. CEF calls `TryCloseBrowser` and
    /// then clears its WeakPtr, so this returns before the frontend window has
    /// necessarily finished tearing down; CEF owns that remaining teardown.
    pub fn close_dev_tools(&self) {
        if let Some(host) = self.browser.host() {
            host.close_dev_tools();
        }
    }

    /// Whether CEF has this exact page's inspector open. CEF requires the UI
    /// thread for this query; PanelPage is used only there. This witnesses the
    /// associated browser host, not the final destruction of the frontend
    /// window: closing clears that host before Chromium has finished tearing
    /// the window down.
    pub fn has_dev_tools(&self) -> bool {
        self.browser
            .host()
            .is_some_and(|host| host.has_dev_tools() != 0)
    }
}

impl Drop for PanelPage {
    fn drop(&mut self) {
        // The inspector is associated with this browser; close it before the
        // browser goes so its window doesn't outlive the page it was showing.
        self.close_dev_tools();
        // SAFETY: the native view and Shared are still alive here; remove
        // their borrowed callback before either can be destroyed.
        unsafe { super::host::tb_view_unwatch_focus(self.view) };
        // Settle a held authentication callback while the CEF browser is
        // still alive; a later `clear` is only for a callback CEF released.
        self.close_auth();
        // Cancel app-owned transfers while the CEF browser/frame are alive.
        self.owned_download_cancel_all(file_attachment::StopReason::PageClosed);
        if let Some(files) = self.shared.files.get() {
            let _ = files.page_closed();
        }
        // Cancel while the CEF browser/frame are still alive.
        #[cfg(feature = "automation")]
        {
            drop(self.fixture_download.borrow_mut().take());
            self.fixture_clear();
        }
        if let Ok(mut events) = self.shared.events.lock() {
            events.take();
        }
        self.shared.fail_calls("its page closed");
        self.shared.close_popups(true);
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

#[cfg(feature = "automation")]
fn fixture_download_path(case: &str) -> Option<&'static str> {
    match case {
        "attachment" => Some("/download/attachment"),
        "redirect" => Some("/download/redirect"),
        "auth" => Some("/download/auth"),
        "wrong-size" => Some("/download/wrong-size"),
        "no-length" => Some("/download/no-length"),
        "navigation" | "close" => Some("/download/slow"),
        _ => None,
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
        permissions: PermissionHandler,
    }

    impl Client {
        fn permission_handler(&self) -> Option<PermissionHandler> {
            Some(self.permissions.clone())
        }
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
        fn permission_handler(&self) -> Option<PermissionHandler> {
            Some(self.permissions.clone())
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
                // An opener that navigates away can no longer receive the
                // child's result, so its popup ownership ends with the old
                // document. The child itself is a different browser and is
                // not governed by this opener handler.
                self.shared.close_popups(false);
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

        // SEC-02: CEF's HTTP authentication callback, on the IO thread. The
        // adapter decides before it stores anything; a refusal is cancelled
        // here so Chromium cannot show its own login prompt.
        fn auth_credentials(
            &self,
            browser: Option<&mut Browser>,
            origin_url: Option<&CefString>,
            is_proxy: c_int,
            host: Option<&CefString>,
            port: c_int,
            _realm: Option<&CefString>,
            scheme: Option<&CefString>,
            callback: Option<&mut AuthCallback>,
        ) -> c_int {
            browser_auth_cef::handle(
                &self.shared,
                browser,
                browser_auth_cef::ChallengeFields {
                    origin_url,
                    is_proxy,
                    host,
                    port,
                    scheme,
                },
                callback,
            )
        }

        // The renderer holding this page is gone. CEF will not deliver the
        // file callbacks it still holds, so settle this page's state now.
        fn on_render_process_terminated(
            &self,
            _browser: Option<&mut Browser>,
            _status: TerminationStatus,
            _error_code: c_int,
            _error_string: Option<&CefString>,
        ) {
            if let Some(files) = self.shared.files.get() {
                let _ = files.renderer_gone();
            }
        }
    }
}

wrap_permission_handler! {
    struct PanelPermissions {
        shared: Arc<Shared>,
    }

    impl PermissionHandler {
        // What a page asks Chromium's leave for. One thing is granted, a
        // local deployment's Convex dashboard reaching this Mac's own
        // address (panel_rules::grants); the rest is left unanswered, which
        // in a view like this one (Alloy) Chromium takes as no.
        fn on_show_permission_prompt(
            &self,
            _browser: Option<&mut Browser>,
            _prompt_id: u64,
            requesting_origin: Option<&CefString>,
            requested_permissions: u32,
            callback: Option<&mut PermissionPromptCallback>,
        ) -> c_int {
            let origin = requesting_origin.map(|o| o.to_string()).unwrap_or_default();
            let (true, Some(callback)) = (
                grants(self.shared.local_convex, &origin, &self.shared.home(), requested_permissions),
                callback,
            ) else {
                return 0;
            };
            callback.cont(PermissionRequestResult::ACCEPT);
            1
        }
    }
}

wrap_life_span_handler! {
    struct PanelLife {
        shared: Arc<Shared>,
    }

    impl LifeSpanHandler {
        // Browser pages may use CEF's native popup only for a person's real
        // window/popup disposition. Other panels and ordinary tab dispositions
        // keep the established leave/load-here rules.
        fn on_before_popup(
            &self,
            browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            popup_id: c_int,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            target_disposition: WindowOpenDisposition,
            user_gesture: c_int,
            _popup_features: Option<&PopupFeatures>,
            window_info: Option<&mut WindowInfo>,
            client: Option<&mut Option<Client>>,
            settings: Option<&mut BrowserSettings>,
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
            if self.shared.browsing {
                let real_window = target_disposition == WindowOpenDisposition::NEW_POPUP
                    || target_disposition == WindowOpenDisposition::NEW_WINDOW;
                match browser_popup(&url, &home, real_window, user_gesture == 1) {
                    BrowserPopup::Native => {
                        if self.shared.gone.load(Ordering::Acquire)
                            || self.shared.popups.invalidated()
                        {
                            return 1;
                        }
                        let (Some(window_info), Some(client_slot)) = (window_info, client) else {
                            return 1;
                        };
                        let Some(generation) = self.shared.popups.begin(popup_id) else {
                            return 1;
                        };
                        popup::native_window_info(window_info);
                        if let Some(settings) = settings {
                            // Only this dedicated child may close itself from
                            // script; the opener and app window close paths do
                            // not change. `no_javascript_access` is CEF's own.
                            settings.javascript_close_windows = State::ENABLED;
                        }
                        *client_slot = Some(popup::client(
                            self.shared.popups.clone(),
                            popup_id,
                            generation,
                        ));
                        return 0;
                    }
                    BrowserPopup::Existing(Popup::Leave) => self.shared.leave(url),
                    BrowserPopup::Existing(Popup::LoadHere) => {
                        if let Some(frame) = browser.and_then(|b| b.main_frame()) {
                            frame.load_url(Some(&CefString::from(url.as_str())));
                        }
                    }
                    BrowserPopup::Existing(Popup::Drop) | BrowserPopup::Drop => {}
                }
                return 1;
            }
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

        fn on_before_popup_aborted(&self, _browser: Option<&mut Browser>, popup_id: c_int) {
            self.shared.popups.aborted(popup_id);
        }

        // Never the window the page is in: a close asked for any other way
        // (a page's own window.close()) would otherwise close the app's main
        // window. The page's own end is its view going (PanelPage's drop),
        // which CEF doesn't ask about.
        fn do_close(&self, _browser: Option<&mut Browser>) -> c_int {
            1
        }

        fn on_before_close(&self, _browser: Option<&mut Browser>) {
            let settled = self
                .shared
                .permission
                .lock()
                .ok()
                .and_then(|mut state| state.as_mut()?.page_closed());
            if let Some(settled) = settled { settled.settle(); }
            let settled = self
                .shared
                .auth
                .lock()
                .ok()
                .and_then(|mut state| state.as_mut()?.page_closed());
            if let Some(settled) = settled { settled.settle(); }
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

// Browser file choosers and downloads have caller-set deadlines. The task
// holds only a weak page handle, so it cannot keep a closed page alive.
wrap_task! {
    struct ExpireBrowserFiles { shared: std::sync::Weak<Shared> }

    impl Task {
        fn execute(&self) {
            let Some(shared) = self.shared.upgrade() else { return };
            let mut keep_going = !shared.gone.load(Ordering::Acquire);
            if let Some(files) = shared.files.get() {
                let _ = files.expire(std::time::Instant::now());
                keep_going = keep_going && !files.is_closed().unwrap_or(true);
            }
            if keep_going {
                let mut timer = ExpireBrowserFiles::new(self.shared.clone());
                post_delayed_task(ThreadId::UI, Some(&mut timer), 1000);
            }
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
                // A cross-document commit makes every held native chooser
                // stale. Downloads stay page-scoped in live_files.
                if let Some(files) = self.shared.files.get() {
                    let _ = files.document_changed();
                }
                if let Ok(mut state) = self.shared.prompts.lock() {
                    if let Some(state) = state.as_mut() { let _ = state.changed(); }
                }
                let settled = self
                    .shared
                    .permission
                    .lock()
                    .ok()
                    .and_then(|mut state| state.as_mut()?.document_changed());
                if let Some(settled) = settled { settled.settle(); }
                let settled = self
                    .shared
                    .auth
                    .lock()
                    .ok()
                    .and_then(|mut state| state.as_mut()?.document_changed());
                if let Some(settled) = settled {
                    settled.settle();
                    self.shared.send(Event::Changed);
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
            if method.to_string() == "Page.fileChooserOpened" {
                if let Some(files) = self.shared.files.get() {
                    files.observe_file_chooser_opened(params);
                }
            }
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

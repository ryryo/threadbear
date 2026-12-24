// The web runtime for the GPUI app: CEF's official Chromium build and the
// pages it shows. The signed Mac app bundles CEF for sandboxed subprocesses.
// Unbundled developer builds can fetch a runtime (download.rs). Sealed
// pages keep the restrictions in mac/sealed.rs with both layouts.//
// Nothing here draws GPUI; desktop/gpui shows the state and hosts the pages.
// On Windows and Linux there's no runtime yet, so everything says so and the
// app shows source and offers the browser, as it does before an install.
pub mod download;
#[cfg(target_os = "macos")]
mod mac;
pub mod panel_rules;
pub mod pictures;
pub mod preview_rules;

pub use download::Progress;

#[cfg(target_os = "macos")]
pub use cef::MouseButtonType;
#[cfg(target_os = "macos")]
pub use mac::early_zone::reserve_malloc_zone;
#[cfg(target_os = "macos")]
pub use mac::host::{
    after_shutdown, bundle_identifier, initialize_called, retry, shutting_down, start, status,
    Launch, Status,
};
/// A web panel's page: a patch's site or the Convex dashboard (mac/panel.rs),
/// and the native menu for controls over one.
#[cfg(target_os = "macos")]
pub use mac::host::{
    keyboard_holder, popup_menu, send_click, send_keys, send_shortcut, take_keyboard, MenuItem,
};
#[cfg(target_os = "macos")]
pub use mac::offscreen::{picture, png_size, Offscreen, Options, Reply};
/// A page in a native view, placed from a GPUI layout slot (mac/page.rs).
#[cfg(target_os = "macos")]
pub use mac::page::Page;
#[cfg(target_os = "macos")]
pub use mac::panel::browser_auth::{
    is_local_fixture_origin_url, AuthAnswer, AuthDecision, AuthView, Secret, SelectedAuthContext,
};
#[cfg(all(target_os = "macos", feature = "automation"))]
pub use mac::panel::browser_auth_cef::{fixture_identity, FixtureIdentity};
#[cfg(target_os = "macos")]
pub use mac::panel::browser_permission::{MediaPermissions, Origin, PermissionTypes};
#[cfg(target_os = "macos")]
pub use mac::panel::browser_permission_cef::{
    OsAuthorization, OsMedia, PermissionChoice, PermissionView, SelectedPermissionContext,
};
#[cfg(target_os = "macos")]
pub use mac::panel::cef_input::CefInput;
#[cfg(target_os = "macos")]
pub use mac::panel::direct_input;
#[cfg(target_os = "macos")]
pub use mac::panel::environment;
#[cfg(target_os = "macos")]
pub use mac::panel::file_attachment::{
    ArtifactView, CancelCause, CefFileError, ChooserId, ChooserOwner, ChooserReject, ChooserView,
    DocumentId, DownloadId, DownloadTerminal, DownloadView, FileAttachmentHost, FileGrantKey,
    FileHandle, Limits, LiveChooserAnswer, NativeChooserMode, PageId, StopReason, TransferFailure,
};
#[cfg(target_os = "macos")]
pub use mac::panel::profile_host::{PreparedPage, ProfileHost, ProfileHostError, ProfileSelection};
#[cfg(target_os = "macos")]
pub use mac::panel::PanelPage;
#[cfg(target_os = "macos")]
pub use mac::panel::{
    popup_runtime_dump, OwnedDownloadArtifact, OwnedDownloadId, OwnedDownloadRefusal,
    OwnedDownloadStatus,
};

/// One report from CEF's own find-in-page (`cef_browser_host_t::find` and
/// `cef_find_handler_t::on_find_result`): which search it belongs to, how
/// many matches there are, which one is picked (1-based, 0 when none), and
/// whether this is the last report for that search. Per live page only; a
/// navigation or a tab switch makes the old reports stale.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FindResult {
    /// CEF's identifier for the active search: a later search has a later one.
    pub identifier: i32,
    pub count: i32,
    /// The match picked, 1-based, or 0 when CEF has none.
    pub active: i32,
    pub final_update: bool,
}
/// The transcript's diagrams and pages, drawn into pictures (mac/rich.rs).
#[cfg(target_os = "macos")]
pub use mac::rich::{data_url, draw_diagram, draw_page, reset as reset_rich, Drawn};
pub use panel_rules::{site, Event as PanelEvent, Kind as PanelKind};
pub use preview_rules::PreviewSite;

/// Who has the keyboard in the window GPUI's view fills (AppKit's first
/// responder), for the dump and for giving it back (web_panels.rs).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum KeyboardHolder {
    /// GPUI's own view: what GPUI has focused gets the keys.
    App,
    /// A page's view that's showing, after a click in it.
    Page,
    /// A page's view that's hidden.
    HiddenPage,
    /// Nobody, or the window itself: a page's view that had it went.
    Window,
    Other,
}

impl KeyboardHolder {
    pub fn name(self) -> &'static str {
        match self {
            Self::App => "app",
            Self::Page => "page",
            Self::HiddenPage => "hidden page",
            Self::Window => "window",
            Self::Other => "other",
        }
    }
}

/// The helper processes' main (the threadbear-web-helper binary).
pub fn helper_main() -> i32 {
    #[cfg(target_os = "macos")]
    return mac::helper::run();
    #[cfg(not(target_os = "macos"))]
    {
        use std::io::Write as _;
        let _ = writeln!(
            std::io::stderr(),
            "threadbear-web-helper: there's no web runtime for this system yet"
        );
        1
    }
}

#[cfg(not(target_os = "macos"))]
mod elsewhere {
    use std::path::PathBuf;

    #[derive(Clone, Debug, PartialEq, Eq)]
    pub enum Status {
        NotStarted,
        Starting,
        Ready,
        Failed(String),
    }

    pub struct Launch {
        pub bundle: PathBuf,
        pub framework: PathBuf,
        pub helper: PathBuf,
        pub profile: PathBuf,
        pub log_file: PathBuf,
        pub accept_language_list: &'static str,
        pub sandboxed: bool,
    }

    pub fn status() -> Status {
        Status::Failed("there's no web runtime for this system yet".into())
    }

    pub fn start(_launch: Launch) -> Result<(), String> {
        Err("there's no web runtime for this system yet".into())
    }

    pub fn bundle_identifier() -> Option<String> {
        None
    }

    pub fn retry() -> bool {
        false
    }

    pub fn initialize_called() -> bool {
        false
    }

    /// What a drawing gives back (mac/rich.rs has the real one).
    pub struct Drawn {
        pub width: f32,
        pub height: f32,
        pub clipped: bool,
        pub dark: Vec<u8>,
        pub light: Vec<u8>,
        pub window_page: String,
    }

    pub async fn draw_diagram(_source: &str, _zoom: u32, _scale: f32) -> Result<Drawn, String> {
        Err("there's no web runtime for this system yet".into())
    }

    pub async fn draw_page(_html: &str, _zoom: u32, _scale: f32) -> Result<Drawn, String> {
        Err("there's no web runtime for this system yet".into())
    }

    pub fn reset_rich() {}

    /// One item of a native menu (mac/host.rs has the real one).
    #[derive(Clone, Debug, Default)]
    pub struct MenuItem {
        pub title: String,
        pub symbol: String,
        pub tip: String,
        pub checked: bool,
    }

    /// # Safety
    ///
    /// As mac/host.rs's: nothing here reads `view`.
    pub unsafe fn popup_menu(
        _view: *mut std::ffi::c_void,
        _x: f32,
        _y: f32,
        _items: &[MenuItem],
    ) -> Option<usize> {
        None
    }

    /// No pages here to take the keyboard from GPUI's view.
    /// # Safety
    ///
    /// As mac/host.rs's: nothing here reads `view`.
    pub unsafe fn keyboard_holder(_view: *mut std::ffi::c_void) -> crate::KeyboardHolder {
        crate::KeyboardHolder::App
    }

    /// # Safety
    ///
    /// As mac/host.rs's: nothing here reads `view`.
    pub unsafe fn take_keyboard(_view: *mut std::ffi::c_void) -> bool {
        false
    }

    /// # Safety
    ///
    /// As mac/host.rs's: nothing here reads `view`.
    pub unsafe fn send_keys(_view: *mut std::ffi::c_void, _text: &str) {}
    /// # Safety
    /// As mac/host.rs's: nothing here reads `view`.
    pub unsafe fn send_shortcut(
        _view: *mut std::ffi::c_void,
        _code: u16,
        _text: &str,
        _modifiers: u32,
    ) {
    }
    /// # Safety
    ///
    /// As mac/host.rs's: nothing here reads `view`.
    pub unsafe fn send_click(_view: *mut std::ffi::c_void, _x: f32, _y: f32) -> String {
        String::new()
    }

    /// No popup children exist without the macOS runtime.
    pub fn popup_runtime_dump() -> serde_json::Value {
        serde_json::json!({ "active": 0, "created": 0 })
    }

    /// A web panel's page (mac/panel.rs has the real one). There's no
    /// runtime here to make one, so none is ever made.
    pub struct PanelPage(());

    impl PanelPage {
        pub fn open(
            _parent: *mut std::ffi::c_void,
            _url: &str,
            _kind: crate::PanelKind,
        ) -> Result<
            (
                PanelPage,
                futures::channel::mpsc::UnboundedReceiver<crate::PanelEvent>,
            ),
            String,
        > {
            Err("there's no web runtime for this system yet".into())
        }
        pub fn devtools(
            &self,
            _method: &str,
            _params: serde_json::Value,
        ) -> futures::channel::oneshot::Receiver<Result<serde_json::Value, String>> {
            let (tx, rx) = futures::channel::oneshot::channel();
            let _ = tx.send(Err("there's no web runtime for this system yet".into()));
            rx
        }
        pub fn load(&self, _url: &str) {}
        pub fn visit(&self, _url: &str) {}
        pub fn reload(&self) {}
        pub fn reload_current(&self) {}
        pub fn reload_without_cache(&self) {}
        pub fn stop_loading(&self) {}
        pub fn can_go_forward(&self) -> bool {
            false
        }
        pub fn go_forward(&self) {}
        pub fn can_go_back(&self) -> bool {
            false
        }
        pub fn loading(&self) -> bool {
            false
        }
        pub fn loads(&self) -> u32 {
            0
        }
        pub fn reaches_this_mac(&self) -> bool {
            false
        }
        pub fn title(&self) -> String {
            String::new()
        }
        pub fn address(&self) -> String {
            String::new()
        }
        pub fn is_browser_page(&self) -> bool {
            false
        }
        pub fn popup_dump(&self) -> serde_json::Value {
            serde_json::json!({
                "pending": 0,
                "active": 0,
                "created": 0,
                "native": 0,
                "popup": false,
                "windowed": false,
            })
        }
        pub fn show_dev_tools(&self) -> bool {
            false
        }
        pub fn close_dev_tools(&self) {}
        pub fn has_dev_tools(&self) -> bool {
            false
        }
        pub fn diagnostics(&self) -> Option<serde_json::Value> {
            None
        }
        pub fn pending_dialog(&self) -> Option<serde_json::Value> {
            None
        }
        pub fn answer_dialog(&self, _id: &str, _accepted: bool, _text: Option<String>) -> bool {
            false
        }
        pub fn dismiss_dialog(&self) {}
        pub fn record_diagnostic_action(
            &self,
            _generation: u32,
            _name: &str,
            _started_at_ms: u64,
            _status: &str,
        ) {
        }
        pub fn go_back(&self) {}
        /// # Safety
        ///
        /// As mac/panel.rs's: nothing here reads `parent`.
        pub unsafe fn move_to(&self, _parent: *mut std::ffi::c_void) {}
        pub fn set_comment_cover(&self, _rect: Option<(f32, f32, f32, f32)>) {}
        pub fn set_bounds(&self, _x: f32, _y: f32, _width: f32, _height: f32, _parent_height: f32) {
        }
        pub fn set_zoom_factor(&self, _factor: f64) {}
        pub fn bounds(&self) -> (f32, f32, f32, f32) {
            (0., 0., 0., 0.)
        }
        pub fn set_hidden(&self, _hidden: bool) {}
        pub fn hidden(&self) -> bool {
            true
        }
        pub fn muted(&self) -> bool {
            false
        }
        pub fn edit(&self, _command: &str) {}
        /// CEF's own find-in-page; there's no web runtime here, so nothing
        /// is ever found.
        pub fn find(
            &self,
            _search: &str,
            _forward: bool,
            _match_case: bool,
            _find_next: bool,
        ) -> futures::channel::mpsc::UnboundedReceiver<crate::FindResult> {
            let (_tx, rx) = futures::channel::mpsc::unbounded();
            rx
        }
        pub fn stop_finding(&self, _clear_selection: bool) {}
        pub fn picture_size(&self) -> Option<(f64, f64)> {
            None
        }
        pub fn has_keyboard(&self) -> bool {
            false
        }
        pub fn block_browser_input(&self, _blocked: bool) {}
        pub fn try_native_focus(&self) -> bool {
            false
        }
        pub fn browser_input_blocked(&self) -> bool {
            false
        }
        pub fn devtools_bounded(
            &self,
            method: &str,
            params: serde_json::Value,
            _max_bytes: usize,
        ) -> futures::channel::oneshot::Receiver<Result<serde_json::Value, String>> {
            self.devtools(method, params)
        }
        pub fn input_count(&self) -> u64 {
            0
        }
        pub fn focus(&self) {}
        pub fn note_input(&self) {}
        pub fn begin_direct_action(&self) {}
    }
}
#[cfg(not(target_os = "macos"))]
pub use elsewhere::*;

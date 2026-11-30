// The concrete CEF side of `live_files`: two handler objects the panel client
// can return, plus the app-owned host they call into.
//
// `live_files` owns the one native callback for each chooser or download item.
// This module only translates CEF 156's `DialogHandler` and `DownloadHandler`
// into that state, and translates the state's callbacks back into the exact
// `FileDialogCallback`, `BeforeDownloadCallback` and `DownloadItemCallback`
// cited by the pinned crate. It does not keep a second callback map, does not
// open a file, does not build a path, and does not have a fallback picker.
//
// CEF 156 binding facts used here, from
// `cef-156.7.0+156.0.31/src/bindings/x86_64_apple_darwin.rs`:
//
// - `DialogHandler::on_file_dialog` receives `Option<&mut FileDialogCallback>`.
//   The wrapper is a borrowed `RefGuard`; `FileDialogCallback::clone` adds a
//   reference for the one callback owner in `live_files`.
//   `FileDialogCallback::cont(Option<&mut CefStringList>)` and `cancel()` are
//   the only settlements. A null list is cancel. Returning 0 asks Chromium
//   for its native dialog, which is correct only for the user-origin fallback.
// - `DownloadHandler::can_download` returns 1 to allow the item, 0 to cancel.
//   The app's existing link/origin gate decides; this adapter has no URL
//   policy of its own.
// - `DownloadHandler::on_before_download` receives a `DownloadItem` valid only
//   for the call and an owned `BeforeDownloadCallback`. Return 1 and execute
//   `cont(Some(path), 0)`, or return 1 and destroy the callback without
//   executing to cancel. Returning 0 can fall back to Chromium's own download
//   UI, so this handler always returns 1.
// - `DownloadHandler::on_download_updated` receives a `DownloadItem` and a
//   `DownloadItemCallback`. `DownloadItem` must not escape the call. The
//   callback is cloned into `live_files`'s single control slot; the item is
//   read into `DownloadSnapshot`.
// Callback ownership is deterministic because CEF 156 creates these handlers
// from the Client passed to `browser_host_create_browser_sync`; this module is
// instantiated once per Browser page and its `CefFiles` carries that page's
// unique `PageId`. `FileDialogCallback` itself has no browser id, so if a
// future binding shared one DialogHandler or DownloadHandler across Browser
// clients, or could not guarantee callback-to-Client delivery, this attachment
// must not be used: it cannot tell two pages apart and fails closed by never
// being constructed that way.
//
// - `DownloadItem::id() -> u32`, `total_bytes()`, `received_bytes()`,
//   `is_complete()`, `is_interrupted()`, `interrupt_reason()` and
//   `is_canceled()` are the only item fields used. `full_path`, `url`,
//   `original_url` and `suggested_file_name` are not used as storage.
//
// Parent registration, and the parts that stay parent-owned:
//
// - `Shared` needs one `Arc<CefFiles>` (or `Option<Arc<CefFiles>>` filled once)
//   and a unique `PageId`; its `DocumentId` starts at 1 and advances only on a
//   cross-document main-frame commit.
// - `PanelClient` takes `files.dialog_handler()` and
//   `files.download_handler()` in its `files` and `downloads` slots. Its
//   previous `PanelFilePicker` / `NoDownloads` are replaced, not wrapped.
//   `PreviewClient` keeps the sealed `NoDownloads` and `NoFilePicker`.
// - `LifeSpanHandler::on_before_close` and `PanelPage::drop` call
//   `CefFiles::page_closed`. `LoadHandler::on_load_start`, main frame only,
//   calls `CefFiles::document_changed`. A renderer-process termination path
//   calls `CefFiles::renderer_gone`. A timer calls `CefFiles::expire`.
// - CEF's upload order is fixed: an app-owned typed Browser operation first
//   arms one short-lived capability, `on_file_dialog` consumes it before
//   `Files` mints a chooser serial, and only the resulting exact offer can
//   later receive a one-use descriptor grant. A capability, offer, grant,
//   navigation or close removes the pending permissions. The existing media
//   store supplies `download_partial`, `verify_download` and
//   `publish_download`.
// - HTTP auth, certificates, site/OS permissions and WebAuthn stay in their
//   existing handlers. None of them is a `CefFileHost` method.
#![allow(
    dead_code,
    reason = "the parent registers these in panel.rs; this module is checked against pinned CEF names"
)]

use super::file_chooser_probe::{Decision, Observation, Probe, State};
use super::files::{
    ArtifactView, ChooserId, ChooserOpen, ChooserOwner, ChooserReject, ChooserView, DownloadId,
    DownloadView, FileGrantKey, FileHandle, FilePending, Files, Limits, TransferFailure,
};
use super::live_files::{
    BeforeDownloadReply, ChooserReply, DownloadControl, DownloadHost, DownloadSnapshot,
    DownloadState, DownloadTerminal, FileDialogAction, LiveChooserAnswer, LiveFiles,
    NativeChooserMode, StagedDownload, StopReason,
};
use super::prompts::{DocumentId, PageId};
use cef::*;
use serde_json::Value;
use std::fmt;
use std::os::raw::c_int;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

/// Why a parent-facing `CefFiles` call could not run. The text is static and
/// carries no path, URL or page content.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CefFileError {
    /// The per-page mutex was poisoned. The new CEF callback is cancelled,
    /// but the already-held callbacks cannot be settled safely.
    Unavailable,
}

impl CefFileError {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Unavailable => "the page's file state is unavailable",
        }
    }
}

impl fmt::Display for CefFileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// The app-owned half of the two handlers. The parent implements this next
/// to its existing media store and GPUI picker. It is a narrow bridge, not a
/// replacement policy: no browse rules, no popup, no filesystem I/O here.
///
/// These methods run while the page's `CefFiles` mutex is held. They must not
/// call back into `CefFiles`, must not hold a strong `Arc<CefFiles>` (use a
/// weak page handle or a separate sender; a pending chooser already holds this
/// host), and must not block on the same event the page is waiting for.
pub trait CefFileHost: Send + Sync + 'static {
    /// The caller's lane at this exact dispatch. This must come from native
    /// input/agent state, never from the page. A person keeps CEF's native
    /// picker; an agent is never sent to `0` (which would be an OS sheet).
    fn chooser_owner(&self) -> ChooserOwner;

    /// Consume the short-lived capability an app-owned Browser operation
    /// armed. It returns the document the operation expects, and nothing more:
    /// no file descriptor, path or selection. `None` cancels before an offer
    /// is stored. It is consulted only for an `Agent` owner and an upload
    /// mode, so a person keeps CEF's native picker and an agent never reaches
    /// one.
    fn take_agent_file_offer(&self, _mode: NativeChooserMode) -> Option<DocumentId> {
        None
    }

    /// Drops an unconsumed or ambiguous capability. A later chooser on the
    /// same page must not inherit it.
    fn disarm_agent_file_offer(&self) {}

    /// The exact offer identity `Files` minted after the capability was
    /// consumed. The host records it; a descriptor grant for another offer is
    /// refused.
    fn agent_file_offer_opened(&self, _chooser: ChooserId) {}

    /// The app answered or cancelled the offer. Its identity is no longer a
    /// permission to supply a descriptor.
    fn agent_file_offer_answered(&self, _chooser: ChooserId) {}
    fn agent_file_offer_cancelled(&self, _chooser: ChooserId) {}

    /// A real main-frame document commit. Pending capabilities, offers and
    /// grants from the old document go with it.
    fn document_changed(&self, _document: DocumentId) {}

    /// The page or renderer is gone; every pending file permission goes.
    fn closed(&self) {}

    /// The app-known origin for this page, if the app wants one shown with
    /// the chooser. CEF's `DialogHandler` supplies none; the adapter never
    /// derives one from the browser URL or the default file path. `Files`
    /// reduces this to scheme and authority and drops an overlong value.
    fn chooser_origin(&self) -> Option<String> {
        None
    }

    /// Resolve one exact grant. The key carries the dialog's `ChooserId`
    /// (page, document, serial), the caller owner captured at dispatch, and the
    /// opaque `FileHandle::id` the person chose for that dialog. Return an
    /// app-owned staging path, never a path from the page, the CEF default
    /// path, or a display name. `None` cancels the whole chooser; no partial
    /// list is ever continued.
    fn upload_path(&self, grant: FileGrantKey) -> Option<String>;

    /// The parent's existing scheme/origin/link gate. URL and method are
    /// bounded before this call; the adapter does not interpret them.
    fn allow_download(&self, url: Option<&str>, request_method: Option<&str>) -> bool;

    /// The existing app-owned private `.partial` destination for this item.
    /// The path must be generated from the app's id, under private media, and
    /// end in `.partial`. `can_download` had only URL/method; this callback is
    /// the first with the real `DownloadId` and item total, so the host must
    /// bind the settled permit to this id/document/limit and refuse a
    /// duplicate. `None` cancels the download.
    fn download_partial(&self, id: DownloadId, view: &DownloadView) -> Option<String>;

    /// Verify the completed `.partial` with the existing media store. Do not
    /// publish or promote here; this is the one chance to turn completion
    /// into a `Failed` status.
    fn verify_download(&self, artifact: &ArtifactView) -> Result<(), TransferFailure>;

    /// The existing one-time publication. `Completed` is already verified and
    /// claimable once; `Failed`, `Cancelled` and `Dropped` must remove the
    /// `.partial` and any evicted private files.
    fn publish_download(&self, terminal: &DownloadTerminal);
}

/// One page's live native file state. The two CEF handlers hold clones of the
/// same `Arc<CefFiles>`, so there is exactly one callback owner per page.
pub struct CefFiles {
    host: Arc<dyn CefFileHost>,
    state: Mutex<LiveFiles<CefDownloadHost>>,
    probe: Mutex<Probe>,
}

impl CefFiles {
    pub fn new(
        page: PageId,
        document: DocumentId,
        limits: Limits,
        host: Arc<dyn CefFileHost>,
    ) -> Self {
        Self::from_files(Files::new(page, document, limits), host)
    }

    /// Adopts a `Files` the parent already holds for the wire offer. Call it
    /// before any live chooser or download; it cannot adopt CEF callbacks
    /// that another object already holds. The parent must not answer that
    /// state through another object; every chooser and download decision goes
    /// through this `CefFiles`.
    pub fn from_files(files: Files, host: Arc<dyn CefFileHost>) -> Self {
        let download_host = CefDownloadHost { host: host.clone() };
        Self {
            host,
            state: Mutex::new(LiveFiles::from_files(files, download_host)),
            probe: Mutex::new(Probe::default()),
        }
    }

    /// The one agent admission path, in CEF's real order: consume the armed
    /// operation capability first, require its document to be the page's
    /// current document, then let `Files` mint the offer and its serial. No
    /// descriptor or grant exists yet, and none is copied here.
    pub(crate) fn admit_agent_file_dialog(
        &self,
        mode: NativeChooserMode,
        origin: Option<&str>,
        accept: &str,
        now: Instant,
        callback: Box<dyn ChooserReply + Send>,
    ) -> FileDialogAction {
        let document = match self.lock() {
            Ok(state) => state.document(),
            Err(_) => {
                callback.cancel();
                return FileDialogAction::Handled;
            }
        };
        let decision = match self.probe.lock() {
            Ok(mut probe) => probe.decide(mode, document, now),
            Err(_) => Decision::Invalid,
        };
        match decision {
            Decision::Unarmed | Decision::Exact => {
                self.admit_exact(mode, origin, accept, now, document, callback)
            }
            Decision::Missing => {
                callback.cancel();
                self.invalidate_probe();
                self.host.disarm_agent_file_offer();
                FileDialogAction::Handled
            }
            Decision::Spent => {
                callback.cancel();
                FileDialogAction::Handled
            }
            Decision::Invalid => {
                callback.cancel();
                self.host.disarm_agent_file_offer();
                FileDialogAction::Handled
            }
        }
    }

    fn admit_exact(
        &self,
        mode: NativeChooserMode,
        origin: Option<&str>,
        accept: &str,
        now: Instant,
        document: DocumentId,
        callback: Box<dyn ChooserReply + Send>,
    ) -> FileDialogAction {
        let action = match self.lock() {
            Ok(mut state) => {
                if document != state.document() {
                    callback.cancel();
                    self.note_slot(true);
                    self.host.disarm_agent_file_offer();
                    return FileDialogAction::Handled;
                }
                let Some(taken) = self.host.take_agent_file_offer(mode) else {
                    callback.cancel();
                    self.note_slot(true);
                    self.host.disarm_agent_file_offer();
                    return FileDialogAction::Handled;
                };
                if taken != document {
                    callback.cancel();
                    self.note_slot(true);
                    self.host.disarm_agent_file_offer();
                    return FileDialogAction::Handled;
                }
                state.on_brokered_file_dialog(
                    mode,
                    ChooserOwner::Agent,
                    origin,
                    accept,
                    now,
                    callback,
                )
            }
            Err(_) => {
                callback.cancel();
                return FileDialogAction::Handled;
            }
        };
        if let FileDialogAction::Admitted(id) = action {
            self.host.agent_file_offer_opened(id);
            self.note_slot(false);
        } else {
            self.note_slot(true);
        }
        action
    }

    /// Arms the one exact passive witness for this page. The frame and node
    /// come from the browser's own hit test immediately before the click. The
    /// witness must arrive before the CEF callback; a callback first is a
    /// race and is cancelled rather than held.
    pub fn arm_file_chooser_probe(
        &self,
        frame: &str,
        backend: i64,
        mode: NativeChooserMode,
        document: DocumentId,
        deadline: Instant,
    ) -> Result<(), CefFileError> {
        let state = self.lock().map_err(|_| CefFileError::Unavailable)?;
        if state.is_closed() || state.document() != document {
            return Err(CefFileError::Unavailable);
        }
        drop(state);
        self.probe
            .lock()
            .map_err(|_| CefFileError::Unavailable)?
            .arm(frame, backend, mode, document, deadline)
            .map_err(|_| CefFileError::Unavailable)
    }

    /// The passive `Page.fileChooserOpened` event. It is not a permission by
    /// itself: it only answers the already-armed expectation. Any ambiguity
    /// cancels the callback and clears the capability.
    pub fn observe_file_chooser_opened(&self, params: &[u8]) {
        let Ok(value) = serde_json::from_slice::<Value>(params) else {
            return;
        };
        let observation = match self.probe.lock() {
            Ok(mut probe) => probe.observe(&value, Instant::now()),
            Err(_) => Observation::Invalid,
        };
        match observation {
            Observation::Ignored => {}
            Observation::Exact => {}
            Observation::Invalid => {
                self.invalidate_probe();
                self.host.disarm_agent_file_offer();
            }
        }
    }

    /// Records one native CEF chooser arrival as a static class only. This
    /// runs before any owner/mode/callback decision, so the observation can
    /// distinguish arrival from a later refusal.
    pub fn note_file_chooser_callback(&self, owner: ChooserOwner, upload: bool, callback: bool) {
        if let Ok(mut probe) = self.probe.lock() {
            probe.callback(owner == ChooserOwner::Person, upload, callback);
        }
    }

    /// Starts a new request's observation without touching the armed
    /// expectation or any admission decision.
    pub fn reset_file_chooser_observation(&self) {
        if let Ok(mut probe) = self.probe.lock() {
            probe.reset_state();
        }
    }

    /// The one request's static observation names: event, callback, decision,
    /// slot. It never contains a frame, node, mode, URL, path or page id.
    pub fn chooser_state(&self) -> Option<[&'static str; 4]> {
        let probe = self.probe.lock().ok()?;
        let state = probe.state();
        (state != State::default()).then(|| state.names())
    }

    /// Drops the page's probe. A later agent chooser on this page fails closed
    /// until a new probe is armed.
    pub fn disarm_agent_file_offer(&self) {
        self.invalidate_probe();
        self.host.disarm_agent_file_offer();
    }

    fn invalidate_probe(&self) {
        if let Ok(mut probe) = self.probe.lock() {
            probe.disarm();
        }
    }

    fn note_slot(&self, rejected: bool) {
        if let Ok(mut probe) = self.probe.lock() {
            probe.slot(rejected);
        }
    }

    /// The two handler objects for `Client::dialog_handler` and
    /// `Client::download_handler`.
    pub fn dialog_handler(self: &Arc<Self>) -> DialogHandler {
        CefFileDialog::new(self.clone())
    }

    pub fn download_handler(self: &Arc<Self>) -> DownloadHandler {
        CefDownloads::new(self.clone())
    }

    pub fn page_id(&self) -> Result<PageId, CefFileError> {
        self.lock().map(|state| state.page())
    }

    pub fn document_id(&self) -> Result<DocumentId, CefFileError> {
        self.lock().map(|state| state.document())
    }

    /// The parent's UI/timer view. A native fallback chooser never appears
    /// here because its callback was left with CEF.
    pub fn pending(&self) -> Result<Vec<FilePending>, CefFileError> {
        self.lock().map(|state| state.files().pending())
    }

    /// Answer the app's handoff picker. The caller must already have staged
    /// every chosen handle and stored grants under the exact `ChooserId`.
    /// `LiveFiles` revalidates page, document, deadline and caps before any
    /// grant is looked up.
    pub fn answer_chooser(
        &self,
        id: ChooserId,
        files: Vec<FileHandle>,
    ) -> Result<LiveChooserAnswer, CefFileError> {
        let result = self
            .lock()
            .map(|mut state| state.answer_chooser(id, files, Instant::now()));
        if let Ok(answer) = &result {
            match answer {
                LiveChooserAnswer::Accepted { .. } => self.host.agent_file_offer_answered(id),
                // A cap refusal keeps the same offer and callback open for
                // another selection; every other answer settles it.
                LiveChooserAnswer::Rejected(
                    ChooserReject::TooManyFiles
                    | ChooserReject::FileTooLarge
                    | ChooserReject::TotalTooLarge,
                ) => {}
                _ => self.host.agent_file_offer_cancelled(id),
            }
        }
        result
    }

    /// Open one app-owned exact offer with no CEF callback. The parent has
    /// already resolved the live object and rechecked the page/document.
    pub fn open_exact_chooser(
        &self,
        mode: NativeChooserMode,
        origin: Option<&str>,
        accept: &str,
    ) -> Result<ChooserView, String> {
        let mut state = self
            .lock()
            .map_err(|_| "the page's file state is unavailable".to_owned())?;
        let opened = state.open_exact_chooser(mode, origin, accept, Instant::now());
        drop(state);
        match opened {
            Some(ChooserOpen::Opened { view, replaced }) if replaced.is_empty() => Ok(view),
            Some(ChooserOpen::Opened { view, .. }) => {
                let _ = self.cancel_chooser(view.id);
                Err("another file offer is already waiting".to_owned())
            }
            Some(ChooserOpen::Refused(reason)) => Err(reason.as_str().to_owned()),
            None => Err("this file mode is not an upload".to_owned()),
        }
    }

    /// Answer an exact app-owned offer. `Files` checks page, document,
    /// deadline, owner and caps; there is no CEF callback to touch.
    pub fn answer_exact_chooser(
        &self,
        id: ChooserId,
        files: Vec<FileHandle>,
    ) -> Result<LiveChooserAnswer, CefFileError> {
        let result = self
            .lock()
            .map(|mut state| state.answer_exact_chooser(id, files, Instant::now()));
        if let Ok(answer) = &result {
            match answer {
                LiveChooserAnswer::Accepted { .. } => self.host.agent_file_offer_answered(id),
                LiveChooserAnswer::Rejected(
                    ChooserReject::TooManyFiles
                    | ChooserReject::FileTooLarge
                    | ChooserReject::TotalTooLarge,
                ) => {}
                _ => self.host.agent_file_offer_cancelled(id),
            }
        }
        result.map_err(|_| CefFileError::Unavailable)
    }

    pub fn cancel_chooser(&self, id: ChooserId) -> Result<bool, CefFileError> {
        let result = self
            .lock()
            .map(|mut state| state.cancel_chooser(id, super::prompts::CancelCause::User));
        if result.is_ok() {
            self.host.agent_file_offer_cancelled(id);
        }
        result
    }

    /// Cancel one callback-owned download. This checks the exact page,
    /// document and serial in `DownloadId`; the parent must separately prove
    /// that the calling conversation owns that page before calling it.
    pub fn cancel_download(
        &self,
        id: DownloadId,
    ) -> Result<Option<DownloadTerminal>, CefFileError> {
        self.lock()
            .map(|mut state| state.cancel_download(id, StopReason::User))
    }

    /// A cross-document main-frame commit. The parent calls this only for a
    /// real new document, not for same-document history or an iframe.
    pub fn document_changed(&self) -> Result<usize, CefFileError> {
        let changed = self.lock().map(|mut state| {
            let cancelled = state.document_changed();
            (cancelled, state.document())
        })?;
        self.invalidate_probe();
        self.host.document_changed(changed.1);
        Ok(changed.0)
    }

    /// The parent's timer. Download timeouts and chooser deadlines settle
    /// exactly once through the host publication. The returned terminals are
    /// diagnostic; `publish_download` already received them.
    pub fn expire(&self, now: Instant) -> Result<Vec<DownloadTerminal>, CefFileError> {
        self.lock().map(|mut state| state.expire(now))
    }

    /// `on_before_close` and the page's destructor. Idempotent. The returned
    /// terminals are diagnostic; `publish_download` already received them.
    pub fn page_closed(&self) -> Result<Vec<DownloadTerminal>, CefFileError> {
        let result = self.lock().map(|mut state| state.page_closed());
        self.invalidate_probe();
        self.host.closed();
        result
    }

    /// The renderer-process termination path. CEF will not deliver the held
    /// callbacks after this, so settle them now. This closes the page state:
    /// a page kept across a renderer restart needs a fresh `CefFiles` and
    /// document identity after its reload. Returned terminals are diagnostic;
    /// `publish_download` already received them.
    pub fn renderer_gone(&self) -> Result<Vec<DownloadTerminal>, CefFileError> {
        let result = self.lock().map(|mut state| state.renderer_gone());
        self.invalidate_probe();
        self.host.closed();
        result
    }

    pub fn is_closed(&self) -> Result<bool, CefFileError> {
        self.lock().map(|state| state.is_closed())
    }

    pub fn held_choosers(&self) -> Result<usize, CefFileError> {
        self.lock().map(|state| state.held_choosers())
    }

    pub fn held_downloads(&self) -> Result<usize, CefFileError> {
        self.lock().map(|state| state.held_downloads())
    }

    fn lock(&self) -> Result<MutexGuard<'_, LiveFiles<CefDownloadHost>>, CefFileError> {
        self.state.lock().map_err(|_| CefFileError::Unavailable)
    }
}

struct CefDownloadHost {
    host: Arc<dyn CefFileHost>,
}

impl DownloadHost for CefDownloadHost {
    fn stage_download(&self, id: DownloadId, view: &DownloadView) -> Option<StagedDownload> {
        self.host
            .download_partial(id, view)
            .map(StagedDownload::new)
    }

    fn verify_completed(&self, artifact: &ArtifactView) -> Result<(), TransferFailure> {
        self.host.verify_download(artifact)
    }

    fn publish(&self, terminal: DownloadTerminal) {
        self.host.publish_download(&terminal);
    }
}

/// One CEF chooser. It owns the cloned `FileDialogCallback`; `live_files`
/// owns this wrapper. That is the only callback owner for the request.
struct CefChooser {
    callback: FileDialogCallback,
    owner: ChooserOwner,
    // The host, not `CefFiles`: the state holds this wrapper, so a strong
    // `Arc<CefFiles>` here would be a reference cycle and the Drop backstop
    // could never run.
    host: Arc<dyn CefFileHost>,
}

impl ChooserReply for CefChooser {
    fn accept(&self, id: ChooserId, files: &[FileHandle]) -> bool {
        // Every accepted handle is resolved through the exact dialog id. One
        // missing grant cancels the whole chooser without calling cont with a
        // shorter list.
        let Some(paths) = exact_upload_paths(self.host.as_ref(), id, self.owner, files) else {
            return false;
        };
        let mut list = CefStringList::new();
        for path in paths {
            if !list.append(&path) {
                return false;
            }
        }
        self.callback.cont(Some(&mut list));
        true
    }

    fn cancel(&self) {
        self.callback.cancel();
    }
}

fn exact_upload_paths(
    host: &dyn CefFileHost,
    id: ChooserId,
    owner: ChooserOwner,
    files: &[FileHandle],
) -> Option<Vec<String>> {
    if files.is_empty() {
        return None;
    }
    let mut paths = Vec::with_capacity(files.len());
    for file in files {
        let grant = FileGrantKey::new(id, owner, file.id());
        paths.push(host.upload_path(grant)?);
    }
    Some(paths)
}

struct CefBefore {
    callback: BeforeDownloadCallback,
}

impl BeforeDownloadReply for CefBefore {
    fn continue_to(&self, destination: &StagedDownload) {
        let path = CefString::from(destination.as_str());
        // 0: never ask Chromium to show its Save As sheet. The destination is
        // the app's private .partial file.
        self.callback.cont(Some(&path), 0);
    }
}

struct CefControl(DownloadItemCallback);

impl DownloadControl for CefControl {
    fn cancel(&self) {
        self.0.cancel();
    }
}

fn native_mode(mode: FileDialogMode) -> NativeChooserMode {
    if mode == FileDialogMode::OPEN_MULTIPLE {
        NativeChooserMode::OpenMultiple
    } else if mode == FileDialogMode::SAVE {
        NativeChooserMode::Save
    } else if mode == FileDialogMode::OPEN_FOLDER {
        NativeChooserMode::OpenFolder
    } else if mode == FileDialogMode::OPEN {
        NativeChooserMode::Open
    } else {
        // A future mode is never treated as an upload. Person gets the
        // native fallback; an agent is cancelled.
        NativeChooserMode::Save
    }
}

fn is_upload(mode: NativeChooserMode) -> bool {
    matches!(
        mode,
        NativeChooserMode::Open | NativeChooserMode::OpenMultiple
    )
}

/// Bound a CEF string before allocating or passing it to app policy. `Ok(None)`
/// is CEF's null string; `Err(())` is an overlong value that must be denied or
/// replaced, never truncated into a different-looking value.
fn bounded_string(value: Option<&CefString>, max_code_units: usize) -> Result<Option<String>, ()> {
    let Some(value) = value else {
        return Ok(None);
    };
    match value.as_slice() {
        Some(slice) if slice.len() <= max_code_units => Ok(Some(value.to_string())),
        Some(_) => Err(()),
        None => Ok(Some(String::new())),
    }
}

/// The page's accept hint, display-only. CEF gives one list entry per filter;
/// the state bounds it again. A very long list is cut at a filter boundary.
fn accept_string(filters: Option<&mut CefStringList>) -> String {
    let Some(filters) = filters else {
        return String::new();
    };
    let mut out = String::new();
    for (index, value) in filters.clone().into_iter().take(32).enumerate() {
        if index > 0 {
            out.push(',');
        }
        if out.len().saturating_add(value.len()) > 1024 {
            break;
        }
        out.push_str(&value);
    }
    out
}

/// Map CEF's detailed interruption reason to the bounded transfer failure the
/// app reports. Unknown file reasons are disk failures; no reason text reaches
/// a status line.
fn interrupt_failure(reason: DownloadInterruptReason) -> TransferFailure {
    match reason {
        DownloadInterruptReason::FILE_TOO_LARGE => TransferFailure::TooLarge,
        DownloadInterruptReason::FILE_VIRUS_INFECTED
        | DownloadInterruptReason::FILE_SECURITY_CHECK_FAILED
        | DownloadInterruptReason::FILE_SAME_AS_SOURCE
        | DownloadInterruptReason::FILE_HASH_MISMATCH
        | DownloadInterruptReason::FILE_BLOCKED
        | DownloadInterruptReason::SERVER_BAD_CONTENT
        | DownloadInterruptReason::SERVER_CERT_PROBLEM
        | DownloadInterruptReason::SERVER_CROSS_ORIGIN_REDIRECT => TransferFailure::Unsupported,
        DownloadInterruptReason::NETWORK_DISCONNECTED
        | DownloadInterruptReason::NETWORK_FAILED
        | DownloadInterruptReason::NETWORK_INVALID_REQUEST
        | DownloadInterruptReason::NETWORK_SERVER_DOWN
        | DownloadInterruptReason::NETWORK_TIMEOUT
        | DownloadInterruptReason::SERVER_FAILED
        | DownloadInterruptReason::SERVER_UNREACHABLE
        | DownloadInterruptReason::SERVER_CONTENT_LENGTH_MISMATCH
        | DownloadInterruptReason::SERVER_NO_RANGE
        | DownloadInterruptReason::SERVER_UNAUTHORIZED
        | DownloadInterruptReason::SERVER_FORBIDDEN => TransferFailure::Network,
        DownloadInterruptReason::USER_CANCELED
        | DownloadInterruptReason::USER_SHUTDOWN
        | DownloadInterruptReason::CRASH
        | DownloadInterruptReason::NONE => TransferFailure::Interrupted,
        _ => TransferFailure::Disk,
    }
}

wrap_dialog_handler! {
    pub(crate) struct CefFileDialog {
        files: Arc<CefFiles>,
    }

    impl DialogHandler {
        fn on_file_dialog(
            &self,
            _browser: Option<&mut Browser>,
            mode: FileDialogMode,
            _title: Option<&CefString>,
            _default_file_path: Option<&CefString>,
            filters: Option<&mut CefStringList>,
            _extensions: Option<&mut CefStringList>,
            _descriptions: Option<&mut CefStringList>,
            callback: Option<&mut FileDialogCallback>,
        ) -> c_int {
            let mode = native_mode(mode);
            let owner = self.files.host.chooser_owner();
            self.files
                .note_file_chooser_callback(owner, is_upload(mode), callback.is_some());

            // Ordinary human input keeps the app's existing native picker,
            // for open, save and folder alike. The callback is untouched.
            if owner == ChooserOwner::Person {
                return 0;
            }

            // An agent never reaches a native picker. Save and folder are
            // cancelled too: this bridge only offers uploads.
            if !is_upload(mode) {
                if let Some(callback) = callback {
                    callback.cancel();
                }
                return 1;
            }

            let Some(callback) = callback else {
                // There is no CEF callback to own, so there can be no app
                // offer. Cancel rather than fall through to the OS.
                return 1;
            };
            let chooser = CefChooser {
                callback: callback.clone(),
                owner,
                host: self.files.host.clone(),
            };
            // CEF's DialogHandler does not supply an origin. Use only the
            // app-known origin; never derive one from the browser URL or the
            // default file path.
            let origin = self.files.host.chooser_origin();
            let accept = accept_string(filters);
            // The capability is consumed here, before `Files` mints the
            // chooser serial. The returned document is rechecked against the
            // page's current document inside `admit_agent_file_dialog`.
            let _ = self.files.admit_agent_file_dialog(
                mode,
                origin.as_deref(),
                &accept,
                Instant::now(),
                Box::new(chooser),
            );
            1
        }
    }
}

wrap_download_handler! {
    pub(crate) struct CefDownloads {
        files: Arc<CefFiles>,
    }

    impl DownloadHandler {
        fn can_download(
            &self,
            _browser: Option<&mut Browser>,
            url: Option<&CefString>,
            request_method: Option<&CefString>,
        ) -> c_int {
            // CEF 156's can_download has no DownloadItem and therefore no
            // item id, total bytes or destination. Only this exact URL and
            // method can settle an app-minted permit here; the real id,
            // document and bounded total are checked in on_before_download.
            // A missing/overlong URL is denied rather than interpreted here.
            let Some(url) = bounded_string(url, 4096).ok().flatten() else {
                return 0;
            };
            let method = match bounded_string(request_method, 32) {
                Ok(method) => method,
                Err(()) => return 0,
            };
            i32::from(self.files.host.allow_download(
                Some(&url),
                method.as_deref(),
            ))
        }

        fn on_before_download(
            &self,
            _browser: Option<&mut Browser>,
            download_item: Option<&mut DownloadItem>,
            suggested_name: Option<&CefString>,
            callback: Option<&mut BeforeDownloadCallback>,
        ) -> c_int {
            let Some(item) = download_item else {
                return 1;
            };
            let item_id = item.id();
            let expected = u64::try_from(item.total_bytes())
                .ok()
                .filter(|bytes| *bytes > 0);
            // The suggested name is display-only; live_files bounds and
            // sanitizes it. It is never joined to a media directory.
            let name = bounded_string(suggested_name, 1024)
                .ok()
                .flatten()
                .unwrap_or_else(|| "download".to_owned());
            let Some(callback) = callback.map(|callback| callback.clone()) else {
                return 1;
            };
            let before = CefBefore { callback };
            let mut state = match self.files.lock() {
                Ok(state) => state,
                Err(_) => {
                    // Dropping CefBefore without executing it cancels the
                    // item under CEF 156's on_before_download contract.
                    return 1;
                }
            };
            let _ = state.on_before_download(item_id, &name, expected, Instant::now(), before);
            // Proceed already called cont with the app-owned path. Every
            // other action dropped the callback, which cancels the item.
            1
        }

        fn on_download_updated(
            &self,
            _browser: Option<&mut Browser>,
            download_item: Option<&mut DownloadItem>,
            callback: Option<&mut DownloadItemCallback>,
        ) {
            let Some(item) = download_item else {
                return;
            };
            let item_id = item.id();
            let snapshot = DownloadSnapshot {
                received: u64::try_from(item.received_bytes()).unwrap_or(0),
                total: u64::try_from(item.total_bytes())
                    .ok()
                    .filter(|bytes| *bytes > 0),
                state: if item.is_complete() == 1 {
                    DownloadState::Complete
                } else if item.is_canceled() == 1 {
                    DownloadState::Canceled
                } else if item.is_interrupted() == 1 {
                    DownloadState::Interrupted(interrupt_failure(item.interrupt_reason()))
                } else {
                    DownloadState::InProgress
                },
            };
            let Some(callback) = callback.map(|callback| callback.clone()) else {
                return;
            };
            match self.files.lock() {
                Ok(mut state) => {
                    let _ = state.on_download_updated(
                        item_id,
                        snapshot,
                        Instant::now(),
                        CefControl(callback),
                    );
                }
                Err(_) => {
                    // Stop the transfer if the state cannot record it.
                    callback.cancel();
                }
            }
        }
    }
}

#[cfg(test)]
#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests: a panic is the test's failure, with the line"
)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    enum Said {
        Cancelled,
        Accepted,
    }

    struct FakeReply(Arc<Mutex<Vec<Said>>>);

    impl ChooserReply for FakeReply {
        fn accept(&self, _id: ChooserId, _files: &[FileHandle]) -> bool {
            self.0.lock().unwrap().push(Said::Accepted);
            true
        }

        fn cancel(&self) {
            self.0.lock().unwrap().push(Said::Cancelled);
        }
    }

    #[derive(Default)]
    struct FakeHost {
        capability: Mutex<Option<(DocumentId, NativeChooserMode)>>,
        opened: Mutex<Vec<ChooserId>>,
        answered: Mutex<Vec<ChooserId>>,
        cancelled: Mutex<Vec<ChooserId>>,
        document: Mutex<Option<DocumentId>>,
        closed: Mutex<u32>,
    }

    impl FakeHost {
        fn arm(&self, document: DocumentId, mode: NativeChooserMode) {
            *self.capability.lock().unwrap() = Some((document, mode));
        }

        fn opened(&self) -> Vec<ChooserId> {
            self.opened.lock().unwrap().clone()
        }

        fn cancelled(&self) -> Vec<ChooserId> {
            self.cancelled.lock().unwrap().clone()
        }

        fn answered(&self) -> Vec<ChooserId> {
            self.answered.lock().unwrap().clone()
        }
    }

    impl CefFileHost for FakeHost {
        fn chooser_owner(&self) -> ChooserOwner {
            ChooserOwner::Agent
        }

        fn take_agent_file_offer(&self, mode: NativeChooserMode) -> Option<DocumentId> {
            let mut held = self.capability.lock().unwrap();
            let (document, armed) = (*held)?;
            if armed != mode {
                return None;
            }
            *held = None;
            Some(document)
        }

        fn agent_file_offer_opened(&self, chooser: ChooserId) {
            self.opened.lock().unwrap().push(chooser);
        }

        fn agent_file_offer_answered(&self, chooser: ChooserId) {
            self.answered.lock().unwrap().push(chooser);
        }

        fn agent_file_offer_cancelled(&self, chooser: ChooserId) {
            self.cancelled.lock().unwrap().push(chooser);
        }

        fn document_changed(&self, document: DocumentId) {
            *self.document.lock().unwrap() = Some(document);
        }

        fn closed(&self) {
            *self.closed.lock().unwrap() += 1;
        }

        fn upload_path(&self, _grant: FileGrantKey) -> Option<String> {
            None
        }

        fn allow_download(&self, _url: Option<&str>, _request_method: Option<&str>) -> bool {
            false
        }

        fn download_partial(&self, _id: DownloadId, _view: &DownloadView) -> Option<String> {
            None
        }

        fn verify_download(&self, _artifact: &ArtifactView) -> Result<(), TransferFailure> {
            Err(TransferFailure::Interrupted)
        }

        fn publish_download(&self, _terminal: &DownloadTerminal) {}
    }

    fn test_files(host: Arc<FakeHost>) -> CefFiles {
        CefFiles::new(PageId::new(1), DocumentId::new(1), Limits::default(), host)
    }

    fn reply(events: &Arc<Mutex<Vec<Said>>>) -> Box<dyn ChooserReply + Send> {
        Box::new(FakeReply(events.clone()))
    }

    /// CEF's actual upload order: on_file_dialog first, with no chooser
    /// serial and no grant. Without a consumed capability the callback is
    /// cancelled and nothing is admitted.
    #[test]
    fn an_unarmed_agent_dialog_is_cancelled_before_a_chooser_exists() {
        let host = Arc::new(FakeHost::default());
        let files = test_files(host.clone());
        let events = Arc::new(Mutex::new(Vec::new()));
        assert_eq!(
            files.admit_agent_file_dialog(
                NativeChooserMode::Open,
                None,
                "",
                Instant::now(),
                reply(&events),
            ),
            FileDialogAction::Handled
        );
        assert_eq!(*events.lock().unwrap(), vec![Said::Cancelled]);
        assert!(host.opened().is_empty());
        assert_eq!(files.held_choosers().unwrap(), 0);
    }

    /// The capability is consumed before `Files` mints the serial; exactly one
    /// offer follows, and its exact identity reaches the host before any
    /// descriptor grant can be made.
    #[test]
    fn one_capability_admits_one_exact_offer_then_a_repeat_needs_another() {
        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(1), NativeChooserMode::Open);
        let files = test_files(host.clone());
        let events = Arc::new(Mutex::new(Vec::new()));
        let admitted = files.admit_agent_file_dialog(
            NativeChooserMode::Open,
            None,
            "",
            Instant::now(),
            reply(&events),
        );
        let FileDialogAction::Admitted(id) = admitted else {
            panic!("the armed capability should admit an offer");
        };
        assert!(events.lock().unwrap().is_empty());
        assert_eq!(host.opened(), vec![id]);
        assert_eq!(files.held_choosers().unwrap(), 1);

        // The same capability cannot make a second offer.
        assert_eq!(
            files.admit_agent_file_dialog(
                NativeChooserMode::Open,
                None,
                "",
                Instant::now(),
                reply(&events),
            ),
            FileDialogAction::Handled
        );
        assert_eq!(*events.lock().unwrap(), vec![Said::Cancelled]);
        assert_eq!(files.held_choosers().unwrap(), 1);
    }

    #[test]
    fn a_capability_for_another_document_never_admits() {
        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(2), NativeChooserMode::Open);
        let files = test_files(host.clone());
        let events = Arc::new(Mutex::new(Vec::new()));
        assert_eq!(
            files.admit_agent_file_dialog(
                NativeChooserMode::Open,
                None,
                "",
                Instant::now(),
                reply(&events),
            ),
            FileDialogAction::Handled
        );
        assert_eq!(*events.lock().unwrap(), vec![Said::Cancelled]);
        assert!(host.opened().is_empty());
        assert_eq!(files.held_choosers().unwrap(), 0);
    }

    #[test]
    fn a_cancelled_or_repeated_offer_does_not_keep_an_identity() {
        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(1), NativeChooserMode::Open);
        let files = test_files(host.clone());
        let events = Arc::new(Mutex::new(Vec::new()));
        let FileDialogAction::Admitted(id) = files.admit_agent_file_dialog(
            NativeChooserMode::Open,
            None,
            "",
            Instant::now(),
            reply(&events),
        ) else {
            panic!("the armed capability should admit an offer");
        };
        assert!(files.cancel_chooser(id).unwrap());
        assert_eq!(host.cancelled(), vec![id]);
        assert_eq!(files.held_choosers().unwrap(), 0);

        // Answering consumes the identity; an identical second answer is
        // refused and does not reach the host as a new permission.
        host.arm(DocumentId::new(1), NativeChooserMode::Open);
        let FileDialogAction::Admitted(id) = files.admit_agent_file_dialog(
            NativeChooserMode::Open,
            None,
            "",
            Instant::now(),
            reply(&events),
        ) else {
            panic!("the armed capability should admit another offer");
        };
        let file = FileHandle::new(7, "chosen.txt", 4, Some("text/plain"));
        assert!(matches!(
            files.answer_chooser(id, vec![file.clone()]).unwrap(),
            LiveChooserAnswer::Accepted { .. }
        ));
        assert_eq!(host.answered(), vec![id]);
        assert!(matches!(
            files.answer_chooser(id, vec![file]).unwrap(),
            LiveChooserAnswer::Rejected(_)
        ));
        assert_eq!(host.answered(), vec![id]);
    }

    #[test]
    fn document_change_and_close_clear_the_host_permissions() {
        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(1), NativeChooserMode::Open);
        let files = test_files(host.clone());
        assert_eq!(files.document_changed().unwrap(), 0);
        assert_eq!(*host.document.lock().unwrap(), Some(DocumentId::new(2)));
        assert_eq!(files.page_closed().unwrap(), vec![]);
        assert_eq!(*host.closed.lock().unwrap(), 1);
    }

    fn arm_probe(files: &CefFiles) {
        files
            .arm_file_chooser_probe(
                "frame-1",
                7,
                NativeChooserMode::OpenMultiple,
                DocumentId::new(1),
                Instant::now() + Duration::from_secs(10),
            )
            .unwrap();
    }

    const EXACT_EVENT: &[u8] =
        br#"{"frameId":"frame-1","backendNodeId":7,"mode":"selectMultiple"}"#;

    #[test]
    fn the_observation_reports_arrival_decision_and_slot_only() {
        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(1), NativeChooserMode::OpenMultiple);
        let files = test_files(host);
        arm_probe(&files);
        files.note_file_chooser_callback(ChooserOwner::Agent, true, true);
        assert_eq!(
            files.chooser_state(),
            Some(["armed", "seen", "none", "none"])
        );
        files.observe_file_chooser_opened(EXACT_EVENT);
        let events = Arc::new(Mutex::new(Vec::new()));
        assert!(matches!(
            files.admit_agent_file_dialog(
                NativeChooserMode::OpenMultiple,
                None,
                "",
                Instant::now(),
                reply(&events),
            ),
            FileDialogAction::Admitted(_)
        ));
        assert_eq!(
            files.chooser_state(),
            Some(["seen", "seen", "exact", "admitted"])
        );
    }

    #[test]
    fn the_exact_passive_event_is_the_only_one_that_admits() {
        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(1), NativeChooserMode::OpenMultiple);
        let files = test_files(host.clone());
        arm_probe(&files);
        files.observe_file_chooser_opened(EXACT_EVENT);
        let events = Arc::new(Mutex::new(Vec::new()));
        assert!(matches!(
            files.admit_agent_file_dialog(
                NativeChooserMode::OpenMultiple,
                None,
                "",
                Instant::now(),
                reply(&events),
            ),
            FileDialogAction::Admitted(_)
        ));
        assert_eq!(host.opened().len(), 1);
        assert!(events.lock().unwrap().is_empty());
    }

    #[test]
    fn a_sibling_node_or_second_event_never_admits() {
        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(1), NativeChooserMode::OpenMultiple);
        let files = test_files(host.clone());
        arm_probe(&files);
        files.observe_file_chooser_opened(
            br#"{"frameId":"frame-1","backendNodeId":8,"mode":"selectMultiple"}"#,
        );
        let events = Arc::new(Mutex::new(Vec::new()));
        assert_eq!(
            files.admit_agent_file_dialog(
                NativeChooserMode::OpenMultiple,
                None,
                "",
                Instant::now(),
                reply(&events),
            ),
            FileDialogAction::Handled
        );
        assert!(host.opened().is_empty());
        assert_eq!(*events.lock().unwrap(), vec![Said::Cancelled]);

        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(1), NativeChooserMode::OpenMultiple);
        let files = test_files(host.clone());
        arm_probe(&files);
        files.observe_file_chooser_opened(EXACT_EVENT);
        files.observe_file_chooser_opened(EXACT_EVENT);
        let events = Arc::new(Mutex::new(Vec::new()));
        assert_eq!(
            files.admit_agent_file_dialog(
                NativeChooserMode::OpenMultiple,
                None,
                "",
                Instant::now(),
                reply(&events),
            ),
            FileDialogAction::Handled
        );
        assert!(host.opened().is_empty());
        assert_eq!(*events.lock().unwrap(), vec![Said::Cancelled]);
    }

    #[test]
    fn a_callback_before_its_event_is_cancelled_rather_than_held() {
        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(1), NativeChooserMode::OpenMultiple);
        let files = test_files(host.clone());
        arm_probe(&files);
        let events = Arc::new(Mutex::new(Vec::new()));
        assert_eq!(
            files.admit_agent_file_dialog(
                NativeChooserMode::OpenMultiple,
                None,
                "",
                Instant::now(),
                reply(&events),
            ),
            FileDialogAction::Handled
        );
        assert!(host.opened().is_empty());
        assert_eq!(*events.lock().unwrap(), vec![Said::Cancelled]);
        files.observe_file_chooser_opened(EXACT_EVENT);
        assert!(host.opened().is_empty());
    }

    #[test]
    fn disarm_drops_an_event_before_any_callback() {
        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(1), NativeChooserMode::OpenMultiple);
        let files = test_files(host.clone());
        arm_probe(&files);
        files.observe_file_chooser_opened(EXACT_EVENT);
        files.disarm_agent_file_offer();
        let events = Arc::new(Mutex::new(Vec::new()));
        assert_eq!(
            files.admit_agent_file_dialog(
                NativeChooserMode::OpenMultiple,
                None,
                "",
                Instant::now(),
                reply(&events),
            ),
            FileDialogAction::Handled
        );
        assert!(host.opened().is_empty());
        assert_eq!(*events.lock().unwrap(), vec![Said::Cancelled]);
    }

    #[test]
    fn a_document_change_poisons_the_probe_before_the_event() {
        let host = Arc::new(FakeHost::default());
        host.arm(DocumentId::new(1), NativeChooserMode::OpenMultiple);
        let files = test_files(host.clone());
        arm_probe(&files);
        assert_eq!(files.document_changed().unwrap(), 0);
        files.observe_file_chooser_opened(EXACT_EVENT);
        let events = Arc::new(Mutex::new(Vec::new()));
        assert_eq!(
            files.admit_agent_file_dialog(
                NativeChooserMode::OpenMultiple,
                None,
                "",
                Instant::now(),
                reply(&events),
            ),
            FileDialogAction::Handled
        );
        assert!(host.opened().is_empty());
    }
}

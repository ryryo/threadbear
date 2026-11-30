// The native lifetime around `files::Files`: CEF's file-dialog and download
// callbacks, held until a page/document/wire decision settles them exactly
// once.
//
// `files.rs` is the bounded state. This module is the adapter the parent puts
// next to one `PanelPage`; it owns the callback objects CEF hands to the
// browser-process UI thread and settles each one on answer, cancel, expiry,
// navigation, close, renderer exit or a missing app-owned destination. It
// never reads or stores a renderer path, never opens a file, never starts a
// process, and never talks to auth, TLS, permissions or WebAuthn.
//
// CEF 156 ownership, read from the pinned `cef` crate
// (`cef-156.7.0+156.0.31`, `src/bindings/x86_64_apple_darwin.rs`):
//
// - `DialogHandler::on_file_dialog` (raw `cef_dialog_handler_t`, bindings
//   `ImplDialogHandler::on_file_dialog`) receives `Option<&mut
//   FileDialogCallback>`. The wrapper is a `RefGuard` borrowed for the call;
//   clone it to keep the DLL-side object after returning. `cont(Some(&mut
//   CefStringList))` and `cancel()` are the only two settlements, exactly
//   once. CEF documents a NULL list as `cancel`. Return 1 from the handler in
//   every case here. Returning 0 asks Chromium to show its default picker,
//   which is the OS sheet an agent action must never raise.
// - `DownloadHandler::can_download` (bindings `ImplDownloadHandler`) gates
//   whether `on_before_download` is reached. The parent owns link/origin/scheme
//   policy; this adapter only knows files.
// - `DownloadHandler::on_before_download` gets a `DownloadItem` valid only for
//   the call and an owned `BeforeDownloadCallback`. Return 1 and execute
//   `BeforeDownloadCallback::cont(Some(path), 0)`. `show_dialog` must be 0:
//   the destination is the app's private `.partial` file, not a Save As sheet.
//   Returning 0 falls back to Chromium's default handling, which can show its
//   own download UI, so this adapter never asks for 0. If the app has no
//   destination, return 1 and drop the callback without executing it; CEF 156
//   documents that as cancelling the download.
// - `DownloadHandler::on_download_updated` gets a `DownloadItem` and a
//   `DownloadItemCallback`. CEF says not to keep `DownloadItem` outside the
//   call, so the parent copies `is_complete`, `is_interrupted`,
//   `interrupt_reason`, `is_canceled`, `received_bytes` and `total_bytes` into
//   `DownloadSnapshot`. A clone of `DownloadItemCallback` may be kept and
//   executed later; this adapter stores the latest one so timeout, page close
//   and renderer exit can call `cancel()`.
// - `DownloadItem::id()` is a `u32`, unique for the browser process. The map
//   here is page-scoped, so a future renderer process cannot answer for an
//   older page. Outstanding callbacks at renderer exit are settled through
//   `renderer_gone`, not left to CEF teardown.
//
// The callback traits below are the boundary. `panel.rs` supplies tiny
// wrappers around the real CEF objects; the tests supply recorders. That is
// why this file compiles and runs as std-only Rust, with no live CEF.
//
// Behaviour provenance, read at the pinned commits:
// - T3 Code `apps/server/src/preview/ServerBrowser.ts` (46c0db9):
//   `offerFileChooser` keeps one live offer and replaces the older one,
//   `isFileChooserCurrent` checks the document, `answerFileChooser` publishes
//   once, `saveDownload` writes into a private directory then offers the
//   artifact once. T3 is MIT, (c) 2026 T3 Tools Inc.; see
//   `desktop/gpui/src/browser_direct/T3-LICENSE` and
//   `docs/third-party/t3-code-MIT.txt`.
// - Orca `src/main/browser/cdp/input/guest-file-chooser.ts` (1d0435c) blocks
//   the picker unless the person's own viewer owns it, and
//   `guest-lifecycle/prompts/browser-file-chooser-viewers.ts` holds one picker
//   per viewer/page, cancels a replaced held picker and rejects an answer from
//   a viewer that no longer owns it. `browser-download-copy-offers.ts` makes a
//   finished download's offer one-time and refuses a changed file. Orca is
//   MIT, (c) 2026 Lovecast Inc.; see
//   `desktop/gpui/src/browser_direct/ORCA-LICENSE`.
//
// No upstream source is copied. The state machine is std-only Rust.
//
// Deliberately outside this module, and still the parent's: the GPUI picker,
// Runner authorization, media/artifact storage, hashing or promotion of the
// `.partial` file, status drawing, HTTP auth, certificates, site/OS
// permissions and passkeys. A credential never becomes a `FileHandle`, an
// `ArtifactView`, a `StagedDownload` or a status line through this API.
#![allow(
    dead_code,
    reason = "the parent wires the CEF side; standalone tests exercise the lifecycle"
)]

use super::files::{
    ArtifactClaim, ArtifactView, ChooserAnswer, ChooserId, ChooserMode, ChooserOpen, ChooserOwner,
    ChooserReject, DownloadId, DownloadOpen, DownloadRefusal, DownloadReject, DownloadUpdate,
    DownloadView, FileHandle, FileOutcome, Files, Limits, TransferFailure,
};
use super::prompts::{CancelCause, DocumentId, PageId};
use std::collections::{BTreeMap, VecDeque};
use std::time::Instant;

/// CEF's `FileDialogMode`, reduced to what the adapter can decide.
/// `Save` and `OpenFolder` are never offered to the page: the parent cancels
/// them here, which also means no native save sheet can be raised.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NativeChooserMode {
    Open,
    OpenMultiple,
    Save,
    OpenFolder,
}

impl NativeChooserMode {
    fn upload(self) -> Option<ChooserMode> {
        match self {
            Self::Open => Some(ChooserMode::Files),
            Self::OpenMultiple => Some(ChooserMode::FilesMultiple),
            Self::Save | Self::OpenFolder => None,
        }
    }
}

/// The result of taking a callback into `LiveFiles`. The CEF handler returns
/// 1 when it receives this. A person's ordinary native picker returns 0
/// without entering `LiveFiles`, and an agent is never sent to 0.
#[must_use]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileDialogAction {
    /// CEF must return 1. The callback was stored or already settled.
    Handled,
    /// The app offer was created and its callback stored under this exact
    /// identity. The host records it before the app can supply a descriptor.
    Admitted(ChooserId),
}

/// The parent's wrapper around one `cef::FileDialogCallback`.
///
/// `accept` is called only after `files::Files` has revalidated the page,
/// document, deadline and caps. The wrapper maps each opaque id to a path the
/// app itself staged for this exact chooser, then calls
/// `FileDialogCallback::cont` once. It must never take a path from the
/// renderer, from `default_file_path`, or from a `FileHandle` name. If even
/// one handle has no app-owned staging path, it returns `false` without
/// touching the callback; the adapter then calls `cancel`.
pub trait ChooserReply {
    fn accept(&self, id: ChooserId, files: &[FileHandle]) -> bool;
    fn cancel(&self);
}

/// The parent's wrapper around one `cef::BeforeDownloadCallback`. The path in
/// `StagedDownload` is the app's private `.partial` destination; the wrapper
/// calls `cont(Some(CefString::from(destination.as_str())), 0)`.
pub trait BeforeDownloadReply {
    fn continue_to(&self, destination: &StagedDownload);
}

/// The parent's wrapper around one `cef::DownloadItemCallback`. `cancel` is
/// called for timeout, page close, renderer exit, a missing destination and a
/// transfer the adapter has to stop. It is not called for a terminal update
/// that CEF already reported complete, interrupted or cancelled.
pub trait DownloadControl {
    fn cancel(&self);
}

/// The app-owned side of downloads. These methods are called on the UI thread
/// while the adapter holds its page state.
pub trait DownloadHost {
    /// Return a private-media path ending in `.partial`, generated by the app.
    /// Do not use the renderer's suggested name as a path component. `None`
    /// means no writable private destination exists; the adapter cancels the
    /// download and publishes one `Cancelled` status.
    fn stage_download(&self, id: DownloadId, view: &DownloadView) -> Option<StagedDownload>;

    /// Verify a completed `.partial` before the one status is published. Do
    /// not publish or promote here. The host should refuse a symlink or
    /// non-regular file, a size different from `artifact.bytes()`, or a path
    /// outside private media, and must remove the `.partial` on `Err`. The
    /// error becomes the single `Failed` status; the adapter never publishes
    /// a completion the host refused.
    fn verify_completed(&self, artifact: &ArtifactView) -> Result<(), TransferFailure>;

    /// The one terminal status for a download. The adapter calls this at most
    /// once per CEF item id. On `Completed` the artifact has been claimed and
    /// verified; promote the `.partial` now. On `Failed`, `Cancelled` or
    /// `Dropped`, remove that item's `.partial` and any `evicted` private
    /// files.
    fn publish(&self, terminal: DownloadTerminal);
}

/// A destination only the parent can make. The string is opaque to the core;
/// it is not parsed, joined, opened or read here.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct StagedDownload(String);

impl StagedDownload {
    /// Parent-only. The caller must pass a path beneath the app's private
    /// media directory, ending in `.partial`, with a name generated from the
    /// app's own id. A renderer string is never valid here.
    pub(super) fn new(path: impl Into<String>) -> Self {
        Self(path.into())
    }

    pub(super) fn as_str(&self) -> &str {
        &self.0
    }
}

/// A terminal download state, used both for the host's one status publish and
/// the caller's immediate return value.
#[must_use]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DownloadTerminal {
    Completed {
        artifact: ArtifactView,
        /// Older artifacts the caller's artifact cap removed. The parent
        /// should delete their private files; their ids are no longer
        /// claimable.
        evicted: Vec<DownloadId>,
    },
    Failed {
        id: DownloadId,
        failure: TransferFailure,
    },
    Cancelled {
        id: DownloadId,
        reason: StopReason,
    },
    /// CEF finished, but the cap kept no artifact. Do not offer it.
    Dropped {
        id: DownloadId,
    },
}

/// Why a chooser or download stopped before a person's answer or a complete
/// transfer. This is richer than `CancelCause` because the native callback
/// needs to know whether a destination was missing or the renderer vanished.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopReason {
    User,
    Navigation,
    PageClosed,
    Expired,
    RendererExit,
    MissingDestination,
}

impl StopReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::User => "dismissed",
            Self::Navigation => "the page navigated",
            Self::PageClosed => "the page closed",
            Self::Expired => "it expired",
            Self::RendererExit => "the page's renderer exited",
            Self::MissingDestination => "there was no private place to save it",
        }
    }
}

impl From<CancelCause> for StopReason {
    fn from(cause: CancelCause) -> Self {
        match cause {
            CancelCause::User => Self::User,
            CancelCause::Navigation => Self::Navigation,
            CancelCause::PageClosed => Self::PageClosed,
            CancelCause::Expired => Self::Expired,
            CancelCause::Interrupted => Self::RendererExit,
        }
    }
}

/// The snapshot the parent takes from `DownloadItem` inside
/// `on_download_updated`. It contains no URL, suggested path, MIME or header.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DownloadSnapshot {
    pub received: u64,
    pub total: Option<u64>,
    pub state: DownloadState,
}

impl DownloadSnapshot {
    pub const fn in_progress(received: u64, total: Option<u64>) -> Self {
        Self {
            received,
            total,
            state: DownloadState::InProgress,
        }
    }

    pub const fn complete(received: u64, total: Option<u64>) -> Self {
        Self {
            received,
            total,
            state: DownloadState::Complete,
        }
    }

    pub const fn interrupted(received: u64, failure: TransferFailure) -> Self {
        Self {
            received,
            total: None,
            state: DownloadState::Interrupted(failure),
        }
    }

    pub const fn canceled(received: u64) -> Self {
        Self {
            received,
            total: None,
            state: DownloadState::Canceled,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadState {
    InProgress,
    Complete,
    Interrupted(TransferFailure),
    /// `DownloadItem::is_canceled()`.
    Canceled,
}

impl DownloadState {
    pub const fn is_terminal(self) -> bool {
        !matches!(self, Self::InProgress)
    }
}

/// What `on_before_download` should do. `Proceed` means the callback was
/// already executed with the app-owned path; the parent still returns 1.
#[must_use]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum BeforeDownloadAction {
    Proceed {
        id: DownloadId,
        /// An update CEF sent before `on_before_download`, replayed once.
        early: Option<DownloadTick>,
    },
    Cancelled {
        id: DownloadId,
        reason: StopReason,
    },
    /// No item id was ever assigned because the page was already closed.
    PageClosed,
    Refused(DownloadRefusal),
    /// CEF reused an item id that already belongs to this page. The new
    /// callback is dropped, not executed.
    Duplicate,
}

/// What `on_download_updated` should do. `Early` means the update arrived
/// before `on_before_download` and is parked for one replay.
#[must_use]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DownloadTick {
    Progress(DownloadView),
    Terminal(DownloadTerminal),
    Early,
    /// A terminal update for an item already finished, or a callback whose
    /// item the adapter no longer owns.
    Late,
}

/// The adapter's answer to a person's chooser turn.
#[must_use]
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum LiveChooserAnswer {
    Accepted {
        id: ChooserId,
        files: Vec<FileHandle>,
        dropped: usize,
    },
    Cancelled {
        id: ChooserId,
        cause: CancelCause,
    },
    /// State refused before a callback was touched. Limits keep the chooser
    /// open, so the person may choose again.
    Rejected(ChooserReject),
    /// The callback could not stage one of the files. It has been cancelled.
    Unstaged {
        id: ChooserId,
    },
    /// State accepted, but the adapter had no callback. This is an internal
    /// desync, not a normal refusal; the parent should log a static line.
    CallbackMissing {
        id: ChooserId,
    },
}

struct LiveDownload {
    id: DownloadId,
    control: Option<Box<dyn DownloadControl + Send>>,
}

struct EarlyUpdate {
    snapshot: DownloadSnapshot,
    control: Option<Box<dyn DownloadControl + Send>>,
    at: Instant,
}

/// One page's native file callbacks around one `files::Files`. Construct it
/// with the same `PageId`/`DocumentId` the page's wire offer uses, and route
/// every native and wire chooser/download decision through this object so a
/// second answer cannot reach a stale callback.
pub struct LiveFiles<H: DownloadHost> {
    files: Files,
    host: H,
    choosers: Vec<(ChooserId, Box<dyn ChooserReply + Send>)>,
    downloads: BTreeMap<u32, LiveDownload>,
    early: BTreeMap<u32, EarlyUpdate>,
    finished: VecDeque<u32>,
}

impl<H: DownloadHost> LiveFiles<H> {
    pub fn new(page: PageId, document: DocumentId, limits: Limits, host: H) -> Self {
        Self::from_files(Files::new(page, document, limits), host)
    }

    pub fn from_files(files: Files, host: H) -> Self {
        Self {
            files,
            host,
            choosers: Vec::new(),
            downloads: BTreeMap::new(),
            early: BTreeMap::new(),
            finished: VecDeque::new(),
        }
    }

    pub fn files(&self) -> &Files {
        &self.files
    }

    pub fn page(&self) -> PageId {
        self.files.page()
    }

    pub fn document(&self) -> DocumentId {
        self.files.document()
    }

    pub fn limits(&self) -> Limits {
        self.files.limits()
    }

    pub fn is_closed(&self) -> bool {
        self.files.is_closed()
    }

    /// How many CEF chooser callbacks are still held. The parent can use it
    /// for a bounded debug assertion, not as a global registry.
    pub fn held_choosers(&self) -> usize {
        self.choosers.len()
    }

    /// How many live download items have a stored control callback.
    pub fn held_downloads(&self) -> usize {
        self.downloads.len()
    }

    /// Mirrors `DialogHandler::on_file_dialog` for a person or an unbrokered
    /// caller. The parent has already decided `owner` from its native
    /// input/agent lane; the page cannot choose it. The callback is stored or
    /// settled before this returns; the CEF handler returns 1 for
    /// `FileDialogAction::Handled` and `FileDialogAction::Admitted(id)`.
    pub fn on_file_dialog(
        &mut self,
        mode: NativeChooserMode,
        owner: ChooserOwner,
        origin: Option<&str>,
        accept: &str,
        now: Instant,
        callback: Box<dyn ChooserReply + Send>,
    ) -> FileDialogAction {
        self.on_file_dialog_with(mode, owner, origin, accept, now, callback, false)
    }

    /// The only agent-origin entry. The CEF handler calls it after it consumed
    /// the short-lived operation capability and rechecked its document. No
    /// descriptor grant exists yet; this mints the new offer identity that a
    /// later one-use grant must name.
    pub fn on_brokered_file_dialog(
        &mut self,
        mode: NativeChooserMode,
        owner: ChooserOwner,
        origin: Option<&str>,
        accept: &str,
        now: Instant,
        callback: Box<dyn ChooserReply + Send>,
    ) -> FileDialogAction {
        self.on_file_dialog_with(mode, owner, origin, accept, now, callback, true)
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "one private helper preserves the exact CEF callback arguments plus the explicit broker flag"
    )]
    fn on_file_dialog_with(
        &mut self,
        mode: NativeChooserMode,
        owner: ChooserOwner,
        origin: Option<&str>,
        accept: &str,
        now: Instant,
        callback: Box<dyn ChooserReply + Send>,
        brokered: bool,
    ) -> FileDialogAction {
        let Some(upload) = mode.upload() else {
            // Save and folder dialogs are not uploads and must not reach a
            // native sheet. `cancel()` also tells the page its picker closed.
            callback.cancel();
            return FileDialogAction::Handled;
        };
        let opened = if brokered {
            self.files
                .open_brokered_chooser(owner, upload, origin, accept, now)
        } else {
            self.files.open_chooser(owner, upload, origin, accept, now)
        };
        match opened {
            ChooserOpen::Refused(_) => {
                callback.cancel();
                FileDialogAction::Handled
            }
            ChooserOpen::Opened { view, replaced } => {
                // T3/Orca: a newer offer replaces the older one. Cancel the
                // replaced callback before the new offer becomes answerable.
                for old in replaced {
                    self.cancel_chooser_callback(old);
                }
                // Defensive: an id can only repeat if the state was reset
                // underneath the adapter. Settle the old callback rather
                // than dropping it.
                self.cancel_chooser_callback(view.id);
                self.choosers.push((view.id, callback));
                FileDialogAction::Admitted(view.id)
            }
        }
    }

    /// Answers the live chooser. Revalidates through `files::Files` first;
    /// only an accepted, still-current id reaches `ChooserReply::accept`.
    pub fn answer_chooser(
        &mut self,
        id: ChooserId,
        files: Vec<FileHandle>,
        now: Instant,
    ) -> LiveChooserAnswer {
        match self.files.answer_chooser(id, files, now) {
            ChooserAnswer::Accepted { id, files, dropped } => {
                let Some(callback) = self.take_chooser(id) else {
                    return LiveChooserAnswer::CallbackMissing { id };
                };
                if callback.accept(id, &files) {
                    LiveChooserAnswer::Accepted { id, files, dropped }
                } else {
                    // The wrapper staged nothing. Settle the same callback
                    // once as a cancel; do not leave CEF waiting.
                    callback.cancel();
                    LiveChooserAnswer::Unstaged { id }
                }
            }
            ChooserAnswer::Cancelled { id, cause } => {
                self.cancel_chooser_callback(id);
                LiveChooserAnswer::Cancelled { id, cause }
            }
            ChooserAnswer::Rejected(reject) => {
                match reject {
                    // Expiry/unknown can still have a held callback; close,
                    // navigation and a double answer should already have
                    // removed it. Settle whatever remains.
                    ChooserReject::Expired
                    | ChooserReject::PageClosed
                    | ChooserReject::StaleDocument
                    | ChooserReject::WrongPage
                    | ChooserReject::Unknown
                    | ChooserReject::AlreadyAnswered => {
                        self.cancel_chooser_callback(id);
                    }
                    // The chooser stays pending under a cap refusal, so the
                    // callback stays held for the person's next selection.
                    ChooserReject::TooManyFiles
                    | ChooserReject::FileTooLarge
                    | ChooserReject::TotalTooLarge => {}
                }
                LiveChooserAnswer::Rejected(reject)
            }
        }
    }

    /// Open one app-owned offer with no CEF callback. The exact-node route
    /// uses this after it has resolved a live remote object; the person's
    /// picker and the one-use grants are the same `Files`/host path as a
    /// brokered CEF offer.
    pub fn open_exact_chooser(
        &mut self,
        mode: NativeChooserMode,
        origin: Option<&str>,
        accept: &str,
        now: Instant,
    ) -> Option<ChooserOpen> {
        let upload = mode.upload()?;
        Some(
            self.files
                .open_brokered_chooser(ChooserOwner::Agent, upload, origin, accept, now),
        )
    }

    /// Answer an exact app-owned offer. There is no CEF callback to settle;
    /// `Files` still checks page, document, deadline, owner and caps.
    pub fn answer_exact_chooser(
        &mut self,
        id: ChooserId,
        files: Vec<FileHandle>,
        now: Instant,
    ) -> LiveChooserAnswer {
        match self.files.answer_chooser(id, files, now) {
            ChooserAnswer::Accepted { id, files, dropped } => {
                LiveChooserAnswer::Accepted { id, files, dropped }
            }
            ChooserAnswer::Cancelled { id, cause } => LiveChooserAnswer::Cancelled { id, cause },
            ChooserAnswer::Rejected(reject) => LiveChooserAnswer::Rejected(reject),
        }
    }

    /// Explicit UI cancel. Returns true when this page had a pending chooser
    /// for `id`; its callback, if present, was cancelled exactly once.
    pub fn cancel_chooser(&mut self, id: ChooserId, cause: CancelCause) -> bool {
        let had_state = self.files.cancel_chooser(id, cause).is_some();
        let had_callback = self.take_chooser(id).is_some_and(|callback| {
            callback.cancel();
            true
        });
        had_state || had_callback
    }

    /// Explicit UI cancel for a live download. The stored control is
    /// cancelled, the state closes the item once, and the host gets one
    /// terminal status. `None` means this page had no live item with that id.
    pub fn cancel_download(
        &mut self,
        id: DownloadId,
        reason: StopReason,
    ) -> Option<DownloadTerminal> {
        let item = self
            .downloads
            .iter()
            .find_map(|(item, live)| (live.id == id).then_some(*item))?;
        let live = self.downloads.remove(&item)?;
        if let Some(control) = live.control {
            control.cancel();
        }
        self.remember_finished(item);
        let cause = match reason {
            StopReason::User => CancelCause::User,
            StopReason::Navigation => CancelCause::Navigation,
            StopReason::PageClosed => CancelCause::PageClosed,
            StopReason::Expired => CancelCause::Expired,
            StopReason::RendererExit | StopReason::MissingDestination => CancelCause::Interrupted,
        };
        match self.files.cancel_download(id, cause) {
            DownloadUpdate::Cancelled { id, .. } => {
                let terminal = DownloadTerminal::Cancelled { id, reason };
                self.host.publish(terminal.clone());
                Some(terminal)
            }
            DownloadUpdate::Rejected(_) => None,
            _ => {
                let terminal = DownloadTerminal::Cancelled { id, reason };
                self.host.publish(terminal.clone());
                Some(terminal)
            }
        }
    }

    /// A main-frame cross-document commit. The `Files` document advances and
    /// every held chooser callback is cancelled; downloads stay page-scoped,
    /// matching T3's downloads and CEF's download item lifetime.
    pub fn document_changed(&mut self) -> usize {
        let outcomes = self.files.document_changed();
        let mut cancelled = 0;
        for outcome in outcomes {
            if let FileOutcome::ChooserCancelled { id, .. } = outcome {
                self.cancel_chooser_callback(id);
                cancelled += 1;
            }
        }
        cancelled
    }

    /// Removes expired choosers and downloads. Each held callback/control is
    /// settled once and each download gets one terminal status.
    pub fn expire(&mut self, now: Instant) -> Vec<DownloadTerminal> {
        let outcomes = self.files.expire(now);
        let mut terminals = Vec::new();
        for outcome in outcomes {
            match outcome {
                FileOutcome::ChooserCancelled { id, .. } => {
                    self.cancel_chooser_callback(id);
                }
                FileOutcome::DownloadCancelled { id, cause } => {
                    let item = self
                        .downloads
                        .iter()
                        .find_map(|(item, live)| (live.id == id).then_some(*item));
                    if let Some(item) = item {
                        if let Some(live) = self.downloads.remove(&item) {
                            if let Some(control) = live.control {
                                control.cancel();
                            }
                        }
                        self.remember_finished(item);
                        let terminal = DownloadTerminal::Cancelled {
                            id,
                            reason: StopReason::from(cause),
                        };
                        self.host.publish(terminal.clone());
                        terminals.push(terminal);
                    }
                }
            }
        }
        // An update parked before `on_before_download` has no `DownloadId`
        // yet. Past its deadline it can only be dropped, and its control
        // cancelled so CEF does not keep trying.
        let ttl = self.files.limits().download_ttl;
        let mut kept = BTreeMap::new();
        for (item, early) in std::mem::take(&mut self.early) {
            if now.saturating_duration_since(early.at) >= ttl {
                if let Some(control) = early.control {
                    control.cancel();
                }
            } else {
                kept.insert(item, early);
            }
        }
        self.early = kept;
        terminals
    }

    /// The page is gone. All chooser callbacks and download controls are
    /// settled once; every live download gets one final status. Calling it a
    /// second time does nothing.
    pub fn page_closed(&mut self) -> Vec<DownloadTerminal> {
        self.close(StopReason::PageClosed)
    }

    /// The renderer process went away while the page object may still exist.
    /// CEF will not call back for these items, so settle everything now.
    pub fn renderer_gone(&mut self) -> Vec<DownloadTerminal> {
        self.close(StopReason::RendererExit)
    }

    /// Mirrors `DownloadHandler::on_before_download`. `expected` is the item's
    /// reported total when positive; the parent maps 0/negative to `None`.
    pub fn on_before_download<B: BeforeDownloadReply>(
        &mut self,
        item_id: u32,
        suggested_name: &str,
        expected: Option<u64>,
        now: Instant,
        callback: B,
    ) -> BeforeDownloadAction {
        if self.files.is_closed() {
            self.drop_early(item_id);
            return BeforeDownloadAction::PageClosed;
        }
        if self.finished.contains(&item_id) || self.downloads.contains_key(&item_id) {
            self.drop_early(item_id);
            return BeforeDownloadAction::Duplicate;
        }
        match self.files.start_download(suggested_name, expected, now) {
            DownloadOpen::Started(view) => match self.host.stage_download(view.id, &view) {
                Some(destination) => {
                    callback.continue_to(&destination);
                    self.downloads.insert(
                        item_id,
                        LiveDownload {
                            id: view.id,
                            control: None,
                        },
                    );
                    // CEF may call `on_download_updated` before
                    // `on_before_download`. Replay the latest parked update
                    // once, now that the item has a `DownloadId`.
                    let early = if let Some(early) = self.early.remove(&item_id) {
                        if now.saturating_duration_since(early.at)
                            >= self.files.limits().download_ttl
                        {
                            if let Some(control) = early.control {
                                control.cancel();
                            }
                            None
                        } else if early.snapshot.state.is_terminal() {
                            let live = self.downloads.remove(&item_id);
                            let control = early.control;
                            live.map(|live| {
                                self.finish(item_id, live.id, early.snapshot, control, now)
                            })
                        } else {
                            if let Some(live) = self.downloads.get_mut(&item_id) {
                                live.control = early.control;
                            }
                            Some(self.progress(item_id, view.id, early.snapshot, now))
                        }
                    } else {
                        None
                    };
                    BeforeDownloadAction::Proceed { id: view.id, early }
                }
                None => {
                    // No private destination: do not let CEF proceed with a
                    // default path. Dropping the callback cancels the item.
                    self.files
                        .cancel_download(view.id, CancelCause::Interrupted);
                    self.drop_early(item_id);
                    self.remember_finished(item_id);
                    let terminal = DownloadTerminal::Cancelled {
                        id: view.id,
                        reason: StopReason::MissingDestination,
                    };
                    self.host.publish(terminal);
                    BeforeDownloadAction::Cancelled {
                        id: view.id,
                        reason: StopReason::MissingDestination,
                    }
                }
            },
            DownloadOpen::Refused(refusal) => {
                self.drop_early(item_id);
                self.remember_finished(item_id);
                BeforeDownloadAction::Refused(refusal)
            }
        }
    }

    /// Mirrors `DownloadHandler::on_download_updated`. The parent reads the
    /// item inside that call and passes the snapshot; no `DownloadItem` is
    /// retained here.
    pub fn on_download_updated<C: DownloadControl + Send + 'static>(
        &mut self,
        item_id: u32,
        snapshot: DownloadSnapshot,
        now: Instant,
        control: C,
    ) -> DownloadTick {
        if self.files.is_closed() {
            if let Some(live) = self.downloads.remove(&item_id) {
                if let Some(stored) = live.control {
                    stored.cancel();
                }
                // A terminal close already settled this item; do not touch
                // the new CEF callback or publish a second status.
            } else {
                control.cancel();
            }
            self.drop_early(item_id);
            self.remember_finished(item_id);
            return DownloadTick::Late;
        }
        if self.finished.contains(&item_id) {
            return DownloadTick::Late;
        }
        if let Some(live) = self.downloads.remove(&item_id) {
            if snapshot.state.is_terminal() {
                return self.finish(item_id, live.id, snapshot, Some(Box::new(control)), now);
            }
            self.downloads.insert(
                item_id,
                LiveDownload {
                    id: live.id,
                    control: Some(Box::new(control)),
                },
            );
            return self.progress(item_id, live.id, snapshot, now);
        }
        // Park it; `on_before_download` replays the latest value once.
        let cap = self.files.limits().max_pending_downloads;
        if cap == 0 {
            control.cancel();
            return DownloadTick::Late;
        }
        if let Some(old) = self.early.insert(
            item_id,
            EarlyUpdate {
                snapshot,
                control: Some(Box::new(control)),
                at: now,
            },
        ) {
            if let Some(old_control) = old.control {
                old_control.cancel();
            }
        }
        while self.early.len() > cap {
            let Some(oldest) = self.early.keys().next().copied() else {
                break;
            };
            if let Some(old) = self.early.remove(&oldest) {
                if let Some(old_control) = old.control {
                    old_control.cancel();
                }
            }
        }
        DownloadTick::Early
    }

    fn progress(
        &mut self,
        item_id: u32,
        id: DownloadId,
        snapshot: DownloadSnapshot,
        now: Instant,
    ) -> DownloadTick {
        match self
            .files
            .progress_download(id, snapshot.received, snapshot.total, now)
        {
            DownloadUpdate::Progress(view) => DownloadTick::Progress(view),
            DownloadUpdate::Failed { id, failure } => {
                self.stop_control(item_id);
                self.remember_finished(item_id);
                let terminal = DownloadTerminal::Failed { id, failure };
                self.host.publish(terminal.clone());
                DownloadTick::Terminal(terminal)
            }
            DownloadUpdate::Cancelled { id, cause } => {
                self.stop_control(item_id);
                self.remember_finished(item_id);
                let terminal = DownloadTerminal::Cancelled {
                    id,
                    reason: StopReason::from(cause),
                };
                self.host.publish(terminal.clone());
                DownloadTick::Terminal(terminal)
            }
            DownloadUpdate::Rejected(reject) => {
                self.stop_control(item_id);
                if matches!(reject, DownloadReject::AlreadyFinished) {
                    self.remember_finished(item_id);
                }
                DownloadTick::Late
            }
            // `progress_download` never completes; the item reports complete
            // through `complete_download` in `finish`.
            DownloadUpdate::Completed { .. } => DownloadTick::Late,
        }
    }

    fn finish(
        &mut self,
        item_id: u32,
        id: DownloadId,
        snapshot: DownloadSnapshot,
        mut control: Option<Box<dyn DownloadControl + Send>>,
        now: Instant,
    ) -> DownloadTick {
        let terminal = match snapshot.state {
            DownloadState::Complete => {
                match self.files.complete_download(id, snapshot.received, now) {
                    DownloadUpdate::Completed { evicted, .. } => {
                        // Claim once. The host is the only remaining owner
                        // of the private `.partial` bytes.
                        match self.files.claim_artifact(id) {
                            ArtifactClaim::Claimed(claimed) => {
                                match self.host.verify_completed(&claimed) {
                                    Ok(()) => DownloadTerminal::Completed {
                                        artifact: claimed,
                                        evicted,
                                    },
                                    // The host owns the `.partial`; a refused
                                    // file becomes the one failure status.
                                    Err(failure) => DownloadTerminal::Failed { id, failure },
                                }
                            }
                            ArtifactClaim::Gone | ArtifactClaim::WrongPage => {
                                DownloadTerminal::Dropped { id }
                            }
                        }
                    }
                    DownloadUpdate::Failed { id, failure } => {
                        cancel_control(&mut control);
                        DownloadTerminal::Failed { id, failure }
                    }
                    DownloadUpdate::Cancelled { id, cause } => {
                        cancel_control(&mut control);
                        DownloadTerminal::Cancelled {
                            id,
                            reason: StopReason::from(cause),
                        }
                    }
                    DownloadUpdate::Rejected(_) => {
                        cancel_control(&mut control);
                        self.remember_finished(item_id);
                        return DownloadTick::Late;
                    }
                    // `complete_download` never returns `Progress`.
                    DownloadUpdate::Progress(_) => {
                        cancel_control(&mut control);
                        DownloadTerminal::Dropped { id }
                    }
                }
            }
            DownloadState::Interrupted(failure) => match self.files.fail_download(id, failure) {
                DownloadUpdate::Failed { id, failure } => DownloadTerminal::Failed { id, failure },
                DownloadUpdate::Rejected(_) => {
                    self.remember_finished(item_id);
                    return DownloadTick::Late;
                }
                _ => DownloadTerminal::Failed { id, failure },
            },
            DownloadState::Canceled => match self.files.cancel_download(id, CancelCause::User) {
                DownloadUpdate::Cancelled { id, cause } => DownloadTerminal::Cancelled {
                    id,
                    reason: StopReason::from(cause),
                },
                DownloadUpdate::Rejected(_) => {
                    self.remember_finished(item_id);
                    return DownloadTick::Late;
                }
                _ => DownloadTerminal::Cancelled {
                    id,
                    reason: StopReason::User,
                },
            },
            DownloadState::InProgress => {
                // Not a terminal path.
                return self.progress(item_id, id, snapshot, now);
            }
        };
        self.remember_finished(item_id);
        self.host.publish(terminal.clone());
        DownloadTick::Terminal(terminal)
    }

    fn close(&mut self, reason: StopReason) -> Vec<DownloadTerminal> {
        let _ = self.files.page_closed();
        let mut terminals = Vec::new();
        for (item, live) in std::mem::take(&mut self.downloads) {
            if let Some(control) = live.control {
                control.cancel();
            }
            let terminal = DownloadTerminal::Cancelled {
                id: live.id,
                reason,
            };
            self.host.publish(terminal.clone());
            terminals.push(terminal);
            self.remember_finished(item);
        }
        for (_, callback) in std::mem::take(&mut self.choosers) {
            callback.cancel();
        }
        for (_, early) in std::mem::take(&mut self.early) {
            if let Some(control) = early.control {
                control.cancel();
            }
        }
        terminals
    }

    fn take_chooser(&mut self, id: ChooserId) -> Option<Box<dyn ChooserReply + Send>> {
        self.choosers
            .iter()
            .position(|(open, _)| *open == id)
            .map(|index| self.choosers.remove(index).1)
    }

    fn cancel_chooser_callback(&mut self, id: ChooserId) {
        if let Some(callback) = self.take_chooser(id) {
            callback.cancel();
        }
    }

    fn stop_control(&mut self, item_id: u32) {
        if let Some(live) = self.downloads.remove(&item_id) {
            if let Some(control) = live.control {
                control.cancel();
            }
        }
    }

    fn drop_early(&mut self, item_id: u32) {
        if let Some(early) = self.early.remove(&item_id) {
            if let Some(control) = early.control {
                control.cancel();
            }
        }
    }

    fn remember_finished(&mut self, item_id: u32) {
        // Item ids must outlive the state's duplicate-answer memory: a
        // second terminal update for the same CEF item must never be parked
        // or reach a callback. One id is enough even when the caller asks for
        // no chooser/download duplicate memory.
        let cap = self.files.limits().max_finished_memory.max(1);
        if self.finished.contains(&item_id) {
            return;
        }
        self.finished.push_back(item_id);
        while self.finished.len() > cap {
            self.finished.pop_front();
        }
    }
}

impl<H: DownloadHost> Drop for LiveFiles<H> {
    fn drop(&mut self) {
        // A page destroyed without `on_before_close` still has to release
        // CEF's callback objects; otherwise the page waits forever.
        for (_, callback) in self.choosers.drain(..) {
            callback.cancel();
        }
        for (_, live) in std::mem::take(&mut self.downloads) {
            if let Some(control) = live.control {
                control.cancel();
            }
        }
        for (_, early) in std::mem::take(&mut self.early) {
            if let Some(control) = early.control {
                control.cancel();
            }
        }
    }
}

fn cancel_control(control: &mut Option<Box<dyn DownloadControl + Send>>) {
    if let Some(control) = control.take() {
        control.cancel();
    }
}

#[cfg(test)]
mod tests {
    use super::super::files::{ChooserView, FilePending};
    use super::*;
    use std::sync::{Arc, Mutex};

    #[derive(Clone, Debug, PartialEq, Eq)]
    enum Event {
        ChooserAccepted { id: ChooserId, file_ids: Vec<u64> },
        ChooserCancelled,
        DownloadContinued { path: String },
        DownloadCancelled { id: DownloadId },
        Published(DownloadTerminal),
    }

    #[derive(Clone)]
    struct Fake {
        events: Arc<Mutex<Vec<Event>>>,
        stage_downloads: bool,
        reject_completion: Option<TransferFailure>,
    }

    impl Fake {
        fn new(stage_downloads: bool) -> Self {
            Self {
                events: Arc::new(Mutex::new(Vec::new())),
                stage_downloads,
                reject_completion: None,
            }
        }

        fn push(&self, event: Event) {
            self.events
                .lock()
                .expect("the test event log is not poisoned")
                .push(event);
        }

        fn events(&self) -> Vec<Event> {
            self.events
                .lock()
                .expect("the test event log is not poisoned")
                .clone()
        }
    }

    impl DownloadHost for Fake {
        fn stage_download(&self, id: DownloadId, _view: &DownloadView) -> Option<StagedDownload> {
            self.stage_downloads
                .then(|| StagedDownload::new(format!("private/media/{}.partial", id.serial())))
        }

        fn verify_completed(&self, _artifact: &ArtifactView) -> Result<(), TransferFailure> {
            match self.reject_completion {
                Some(failure) => Err(failure),
                None => Ok(()),
            }
        }

        fn publish(&self, terminal: DownloadTerminal) {
            self.push(Event::Published(terminal));
        }
    }

    struct FakeChooser {
        fake: Fake,
        can_stage: bool,
    }

    impl ChooserReply for FakeChooser {
        fn accept(&self, id: ChooserId, files: &[FileHandle]) -> bool {
            if !self.can_stage {
                return false;
            }
            self.fake.push(Event::ChooserAccepted {
                id,
                file_ids: files.iter().map(FileHandle::id).collect(),
            });
            true
        }

        fn cancel(&self) {
            self.fake.push(Event::ChooserCancelled);
        }
    }

    struct FakeBefore {
        fake: Fake,
    }

    impl BeforeDownloadReply for FakeBefore {
        fn continue_to(&self, destination: &StagedDownload) {
            self.fake.push(Event::DownloadContinued {
                path: destination.as_str().to_owned(),
            });
        }
    }

    struct FakeControl {
        fake: Fake,
        id: DownloadId,
    }

    impl DownloadControl for FakeControl {
        fn cancel(&self) {
            self.fake.push(Event::DownloadCancelled { id: self.id });
        }
    }

    struct NoopControl;

    impl DownloadControl for NoopControl {
        fn cancel(&self) {}
    }

    fn limits() -> Limits {
        Limits {
            max_pending_choosers: 1,
            max_files: 2,
            max_file_name_chars: 40,
            max_file_bytes: 16,
            max_total_file_bytes: 32,
            max_mime_chars: 20,
            max_accept_chars: 20,
            max_origin_chars: 64,
            chooser_ttl: std::time::Duration::from_secs(30),
            max_pending_downloads: 2,
            max_download_name_chars: 40,
            max_download_bytes: 16,
            download_ttl: std::time::Duration::from_secs(60),
            max_artifacts: 2,
            max_artifact_total_bytes: 1_000_000,
            max_finished_memory: 4,
        }
    }

    fn live(stage_downloads: bool) -> (LiveFiles<Fake>, Fake) {
        let fake = Fake::new(stage_downloads);
        let live = LiveFiles::new(PageId::new(1), DocumentId::new(1), limits(), fake.clone());
        (live, fake)
    }

    fn file(id: u64) -> FileHandle {
        FileHandle::new(id, &format!("file-{id}.txt"), 1, Some("text/plain"))
    }

    fn chooser(fake: &Fake, can_stage: bool) -> Box<dyn ChooserReply + Send> {
        Box::new(FakeChooser {
            fake: fake.clone(),
            can_stage,
        })
    }

    fn open(live: &mut LiveFiles<Fake>, fake: &Fake) -> ChooserView {
        let _ = live.on_file_dialog(
            NativeChooserMode::Open,
            ChooserOwner::Person,
            Some("https://example.com/a?q=secret"),
            ".txt",
            Instant::now(),
            chooser(fake, true),
        );
        live.files()
            .chooser()
            .expect("the chooser is open after a person's request")
    }

    fn start(live: &mut LiveFiles<Fake>, fake: &Fake, item: u32) -> DownloadView {
        let id = match live.on_before_download(
            item,
            "report.csv",
            Some(4),
            Instant::now(),
            FakeBefore { fake: fake.clone() },
        ) {
            BeforeDownloadAction::Proceed { id, early } => {
                assert!(early.is_none());
                id
            }
            other => panic!("expected a started download, got {other:?}"),
        };
        let view = download_view(live).expect("the download is pending");
        assert_eq!(view.id, id);
        view
    }

    fn download_view(live: &LiveFiles<Fake>) -> Option<DownloadView> {
        live.files()
            .pending()
            .into_iter()
            .find_map(|pending| match pending {
                FilePending::Download(view) => Some(view),
                FilePending::Chooser(_) => None,
            })
    }

    #[test]
    fn a_persons_ordinary_chooser_still_opens_and_cancels() {
        let (mut live, fake) = live(true);
        let view = open(&mut live, &fake);
        assert_eq!(live.held_choosers(), 1);
        assert!(live.cancel_chooser(view.id, CancelCause::User));
        assert_eq!(fake.events(), vec![Event::ChooserCancelled]);
        assert_eq!(live.held_choosers(), 0);
    }

    #[test]
    fn a_brokered_agent_offer_is_stored_and_answerable() {
        let (mut live, fake) = live(true);
        let _ = live.on_brokered_file_dialog(
            NativeChooserMode::Open,
            ChooserOwner::Agent,
            None,
            "",
            Instant::now(),
            chooser(&fake, true),
        );
        let view = live.files().chooser().expect("the brokered offer is open");
        assert!(matches!(
            live.answer_chooser(view.id, vec![file(1)], Instant::now()),
            LiveChooserAnswer::Accepted { .. }
        ));
        assert_eq!(
            fake.events().last(),
            Some(&Event::ChooserAccepted {
                id: view.id,
                file_ids: vec![1],
            })
        );
    }

    #[test]
    fn an_agent_or_save_dialog_is_cancelled_without_a_sheet() {
        let (mut live, fake) = live(true);
        let _ = live.on_file_dialog(
            NativeChooserMode::Open,
            ChooserOwner::Agent,
            None,
            "",
            Instant::now(),
            chooser(&fake, true),
        );
        assert!(live.files().chooser().is_none());
        let _ = live.on_file_dialog(
            NativeChooserMode::Save,
            ChooserOwner::Person,
            None,
            "",
            Instant::now(),
            chooser(&fake, true),
        );
        let _ = live.on_file_dialog(
            NativeChooserMode::OpenFolder,
            ChooserOwner::Person,
            None,
            "",
            Instant::now(),
            chooser(&fake, true),
        );
        assert_eq!(fake.events(), vec![Event::ChooserCancelled; 3]);
        assert_eq!(live.held_choosers(), 0);
    }

    #[test]
    fn a_newer_chooser_cancels_the_older_callback_first() {
        let (mut live, fake) = live(true);
        let first = open(&mut live, &fake);
        let second = open(&mut live, &fake);
        assert_ne!(first.id, second.id);
        assert_eq!(fake.events(), vec![Event::ChooserCancelled]);
        assert_eq!(
            live.answer_chooser(second.id, vec![file(7), file(8)], Instant::now()),
            LiveChooserAnswer::Accepted {
                id: second.id,
                files: vec![file(7)],
                dropped: 1,
            }
        );
        assert_eq!(
            fake.events().last(),
            Some(&Event::ChooserAccepted {
                id: second.id,
                file_ids: vec![7],
            })
        );
    }

    #[test]
    fn a_cap_rejection_keeps_the_callback_for_another_selection() {
        let (mut live, fake) = live(true);
        let view = live.on_file_dialog(
            NativeChooserMode::OpenMultiple,
            ChooserOwner::Person,
            None,
            "",
            Instant::now(),
            chooser(&fake, true),
        );
        let view = match view {
            FileDialogAction::Admitted(id) => {
                let view = live.files().chooser().unwrap();
                assert_eq!(view.id, id);
                view
            }
            FileDialogAction::Handled => panic!("the person's chooser should be open"),
        };
        assert_eq!(
            live.answer_chooser(view.id, vec![file(1), file(2), file(3)], Instant::now()),
            LiveChooserAnswer::Rejected(ChooserReject::TooManyFiles)
        );
        assert_eq!(live.held_choosers(), 1);
        assert!(fake.events().is_empty());
        assert!(matches!(
            live.answer_chooser(view.id, vec![file(1)], Instant::now()),
            LiveChooserAnswer::Accepted { .. }
        ));
    }

    #[test]
    fn a_stale_document_cancels_but_never_accepts() {
        let (mut live, fake) = live(true);
        let view = open(&mut live, &fake);
        assert_eq!(live.document_changed(), 1);
        assert_eq!(fake.events(), vec![Event::ChooserCancelled]);
        assert_eq!(
            live.answer_chooser(view.id, vec![file(1)], Instant::now()),
            LiveChooserAnswer::Rejected(ChooserReject::StaleDocument)
        );
        assert_eq!(fake.events(), vec![Event::ChooserCancelled]);
    }

    #[test]
    fn a_missing_app_staging_path_cancels_the_chooser() {
        let (mut live, fake) = live(true);
        let view = live.on_file_dialog(
            NativeChooserMode::Open,
            ChooserOwner::Person,
            None,
            "",
            Instant::now(),
            chooser(&fake, false),
        );
        let FileDialogAction::Admitted(id) = view else {
            panic!("the person's chooser should be open");
        };
        assert_eq!(
            live.answer_chooser(id, vec![file(1)], Instant::now()),
            LiveChooserAnswer::Unstaged { id }
        );
        assert_eq!(fake.events(), vec![Event::ChooserCancelled]);
    }

    #[test]
    fn expiry_cancels_once_and_a_late_answer_does_not_reach_the_callback() {
        let (mut live, fake) = live(true);
        let view = open(&mut live, &fake);
        let now = Instant::now();
        assert!(live
            .expire(now + std::time::Duration::from_secs(31))
            .is_empty());
        assert_eq!(fake.events(), vec![Event::ChooserCancelled]);
        assert_eq!(
            live.answer_chooser(view.id, vec![file(1)], now),
            LiveChooserAnswer::Rejected(ChooserReject::AlreadyAnswered)
        );
        assert_eq!(fake.events(), vec![Event::ChooserCancelled]);
    }

    #[test]
    fn a_completed_download_publishes_once_with_a_private_partial() {
        let (mut live, fake) = live(true);
        let view = start(&mut live, &fake, 7);
        assert_eq!(
            fake.events()[0],
            Event::DownloadContinued {
                path: format!("private/media/{}.partial", view.id.serial()),
            }
        );
        let tick = live.on_download_updated(
            7,
            DownloadSnapshot::complete(4, Some(4)),
            Instant::now(),
            FakeControl {
                fake: fake.clone(),
                id: view.id,
            },
        );
        let DownloadTick::Terminal(DownloadTerminal::Completed { artifact, evicted }) = tick else {
            panic!("expected completion");
        };
        assert_eq!(artifact.id(), view.id);
        assert_eq!(artifact.bytes(), 4);
        assert!(evicted.is_empty());
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| matches!(event, Event::Published(_)))
                .count(),
            1
        );
        assert_eq!(
            live.on_download_updated(
                7,
                DownloadSnapshot::complete(4, Some(4)),
                Instant::now(),
                FakeControl {
                    fake: fake.clone(),
                    id: view.id,
                },
            ),
            DownloadTick::Late
        );
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| matches!(event, Event::Published(_)))
                .count(),
            1
        );
    }

    #[test]
    fn a_host_that_refuses_the_partial_publishes_one_failure() {
        let fake = Fake {
            reject_completion: Some(TransferFailure::Disk),
            ..Fake::new(true)
        };
        let mut live = LiveFiles::new(PageId::new(1), DocumentId::new(1), limits(), fake.clone());
        let view = start(&mut live, &fake, 14);
        assert_eq!(
            live.on_download_updated(
                14,
                DownloadSnapshot::complete(4, Some(4)),
                Instant::now(),
                FakeControl {
                    fake: fake.clone(),
                    id: view.id,
                },
            ),
            DownloadTick::Terminal(DownloadTerminal::Failed {
                id: view.id,
                failure: TransferFailure::Disk,
            })
        );
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| matches!(event, Event::Published(_)))
                .count(),
            1
        );
        assert!(!fake
            .events()
            .iter()
            .any(|event| matches!(event, Event::Published(DownloadTerminal::Completed { .. }))));
    }

    #[test]
    fn a_missing_destination_cancels_before_cont_and_publishes_once() {
        let (mut live, fake) = live(false);
        let action = live.on_before_download(
            9,
            "report.csv",
            Some(4),
            Instant::now(),
            FakeBefore { fake: fake.clone() },
        );
        let BeforeDownloadAction::Cancelled { id, reason } = action else {
            panic!("expected a missing-destination cancel");
        };
        assert_eq!(reason, StopReason::MissingDestination);
        assert!(!fake
            .events()
            .iter()
            .any(|event| matches!(event, Event::DownloadContinued { .. })));
        assert_eq!(
            fake.events(),
            vec![Event::Published(DownloadTerminal::Cancelled {
                id,
                reason: StopReason::MissingDestination,
            })]
        );
        assert_eq!(live.held_downloads(), 0);
    }

    #[test]
    fn an_interruption_publishes_one_failure_and_does_not_cancel_it() {
        let (mut live, fake) = live(true);
        let view = start(&mut live, &fake, 3);
        assert!(matches!(
            live.on_download_updated(
                3,
                DownloadSnapshot::in_progress(2, Some(4)),
                Instant::now(),
                FakeControl {
                    fake: fake.clone(),
                    id: view.id,
                },
            ),
            DownloadTick::Progress(progress) if progress.received_bytes == 2
        ));
        let tick = live.on_download_updated(
            3,
            DownloadSnapshot::interrupted(2, TransferFailure::Network),
            Instant::now(),
            FakeControl {
                fake: fake.clone(),
                id: view.id,
            },
        );
        assert_eq!(
            tick,
            DownloadTick::Terminal(DownloadTerminal::Failed {
                id: view.id,
                failure: TransferFailure::Network,
            })
        );
        assert!(!fake
            .events()
            .iter()
            .any(|event| matches!(event, Event::DownloadCancelled { .. })));
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| matches!(event, Event::Published(_)))
                .count(),
            1
        );
    }

    #[test]
    fn expiry_cancels_the_stored_control_and_publishes_once() {
        let (mut live, fake) = live(true);
        let view = start(&mut live, &fake, 4);
        let _ = live.on_download_updated(
            4,
            DownloadSnapshot::in_progress(1, Some(4)),
            Instant::now(),
            FakeControl {
                fake: fake.clone(),
                id: view.id,
            },
        );
        let terminals = live.expire(Instant::now() + std::time::Duration::from_secs(61));
        assert_eq!(
            terminals,
            vec![DownloadTerminal::Cancelled {
                id: view.id,
                reason: StopReason::Expired,
            }]
        );
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| matches!(event, Event::DownloadCancelled { .. }))
                .count(),
            1
        );
        assert_eq!(
            live.on_download_updated(
                4,
                DownloadSnapshot::in_progress(2, Some(4)),
                Instant::now(),
                FakeControl {
                    fake: fake.clone(),
                    id: view.id,
                },
            ),
            DownloadTick::Late
        );
    }

    #[test]
    fn close_cancels_every_callback_once_and_is_idempotent() {
        let (mut live, fake) = live(true);
        let view = open(&mut live, &fake);
        let download = start(&mut live, &fake, 5);
        let _ = live.on_download_updated(
            5,
            DownloadSnapshot::in_progress(1, Some(4)),
            Instant::now(),
            FakeControl {
                fake: fake.clone(),
                id: download.id,
            },
        );
        let terminals = live.page_closed();
        assert_eq!(
            terminals,
            vec![DownloadTerminal::Cancelled {
                id: download.id,
                reason: StopReason::PageClosed,
            }]
        );
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| **event == Event::ChooserCancelled)
                .count(),
            1
        );
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| matches!(event, Event::DownloadCancelled { .. }))
                .count(),
            1
        );
        assert!(live.page_closed().is_empty());
        assert_eq!(live.held_choosers(), 0);
        assert_eq!(live.held_downloads(), 0);
        let _ = view;
    }

    #[test]
    fn renderer_exit_publishes_a_renderer_reason() {
        let (mut live, fake) = live(true);
        let view = start(&mut live, &fake, 6);
        let _ = live.on_download_updated(
            6,
            DownloadSnapshot::in_progress(1, Some(4)),
            Instant::now(),
            FakeControl {
                fake: fake.clone(),
                id: view.id,
            },
        );
        assert_eq!(
            live.renderer_gone(),
            vec![DownloadTerminal::Cancelled {
                id: view.id,
                reason: StopReason::RendererExit,
            }]
        );
    }

    #[test]
    fn drop_without_close_still_cancels_held_callbacks() {
        let fake = Fake::new(true);
        let mut live = LiveFiles::new(PageId::new(1), DocumentId::new(1), limits(), fake.clone());
        open(&mut live, &fake);
        let view = start(&mut live, &fake, 8);
        let _ = live.on_download_updated(
            8,
            DownloadSnapshot::in_progress(1, Some(4)),
            Instant::now(),
            FakeControl {
                fake: fake.clone(),
                id: view.id,
            },
        );
        drop(live);
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| **event == Event::ChooserCancelled)
                .count(),
            1
        );
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| matches!(event, Event::DownloadCancelled { .. }))
                .count(),
            1
        );
        assert!(!fake
            .events()
            .iter()
            .any(|event| matches!(event, Event::Published(_))));
    }

    #[test]
    fn an_early_complete_update_is_replayed_once() {
        let (mut live, fake) = live(true);
        assert_eq!(
            live.on_download_updated(
                11,
                DownloadSnapshot::complete(4, Some(4)),
                Instant::now(),
                NoopControl,
            ),
            DownloadTick::Early
        );
        let action = live.on_before_download(
            11,
            "report.csv",
            Some(4),
            Instant::now(),
            FakeBefore { fake: fake.clone() },
        );
        let BeforeDownloadAction::Proceed { id, early } = action else {
            panic!("expected proceed");
        };
        assert_eq!(
            fake.events()[0],
            Event::DownloadContinued {
                path: format!("private/media/{}.partial", id.serial()),
            }
        );
        assert!(matches!(
            early,
            Some(DownloadTick::Terminal(DownloadTerminal::Completed { .. }))
        ));
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| matches!(event, Event::Published(_)))
                .count(),
            1
        );
    }

    #[test]
    fn a_user_cancel_cancels_the_control_and_publishes_once() {
        let (mut live, fake) = live(true);
        let view = start(&mut live, &fake, 12);
        let _ = live.on_download_updated(
            12,
            DownloadSnapshot::in_progress(1, Some(4)),
            Instant::now(),
            FakeControl {
                fake: fake.clone(),
                id: view.id,
            },
        );
        assert_eq!(
            live.cancel_download(view.id, StopReason::User),
            Some(DownloadTerminal::Cancelled {
                id: view.id,
                reason: StopReason::User,
            })
        );
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| matches!(event, Event::DownloadCancelled { .. }))
                .count(),
            1
        );
        assert_eq!(
            fake.events()
                .iter()
                .filter(|event| matches!(event, Event::Published(_)))
                .count(),
            1
        );
        assert_eq!(live.cancel_download(view.id, StopReason::User), None);
    }

    #[test]
    fn the_adapter_has_no_filesystem_process_or_network_api() {
        let source = include_str!("live_files.rs");
        let code = source
            .split("#[cfg(test)]")
            .next()
            .expect("the file has a production section");
        for forbidden in [
            "std::fs",
            "std::path",
            "std::process",
            "std::env",
            "std::net",
            "PathBuf",
            "Command::",
        ] {
            assert!(
                !code.contains(forbidden),
                "the native adapter must not use {forbidden}"
            );
        }
    }
}

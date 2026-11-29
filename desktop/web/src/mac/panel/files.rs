// A page asks to read files, or offers a download, and the app decides what
// crosses the boundary.
//
// This is the state behind CEF's `DialogHandler::on_file_dialog` and
// `DownloadHandler`, not an OS dialog or a file system:
//
// - A chooser request has an id made of the page, the document and a serial.
//   CEF gives no document with `on_file_dialog`, so the parent passes the
//   document it has committed. A navigation, another page, a closed page or
//   a deadline rejects an answer before the callback is touched. A request is
//   answered once.
// - `ChooserOwner::Agent` is refused here. The parent maps the refusal to
//   `FileDialogCallback::cancel()` and never returns 0 (which would let
//   Chromium put the native picker over the app). `ChooserOwner::Person` is
//   the same state used after an explicit handoff, so the person still
//   chooses; the page never gets to set the owner.
// - A file is a `FileHandle`: an opaque caller id, a bounded display name,
//   a size and a MIME type. There is no path, no arbitrary path access and
//   no file read here. The caller stages the file and maps the id. A name
//   that looks like a path is reduced to its last component and never used
//   as one.
// - A download is page-scoped. It survives a same-page navigation, as T3's
//   server downloads do; a page close, a deadline or an explicit cancel
//   stops it. Completion yields an `ArtifactView` (id, name, bytes) and a
//   one-time `claim_artifact`, never a path. The caller owns the artifact
//   store and the actual save destination.
// - Nothing here stores or returns a credential, a profile name, a URL
//   path/query, or an owner/thread id. Refusals and failures are static
//   words, so an error line cannot leak a path or auth.
//
// Source of behaviour, read at the pinned commits:
// - T3 Code `apps/server/src/preview/ServerBrowser.ts` (46c0db9):
//   `offerFileChooser`, `isFileChooserCurrent`, `answerFileChooser`,
//   `saveDownload`, `openDownload`; tests in `ServerBrowser.test.ts`:
//   "a page's file picker goes to the controller...", "overlapping file
//   pickers keep the newer offer answerable", "a file picker closes at main
//   or iframe document commit...", "a page download is saved...", "a
//   rejected download releases the original...", and "a restarted server
//   removes the previous run's downloads...". T3 is MIT, (c) 2026 T3 Tools
//   Inc.; see `desktop/gpui/src/browser_direct/T3-LICENSE` and
//   `docs/third-party/t3-code-MIT.txt`.
// - Orca `src/main/browser/cdp/input/guest-file-chooser.ts`,
//   `guest-file-chooser.test.ts`,
//   `guest-lifecycle/prompts/browser-file-chooser-viewers.ts` and its test,
//   and `browser-download-copy-offers.ts` (1d0435c): a chooser id and frame,
//   only the viewer whose input opened it may answer, a cancelled picker
//   gets a `cancel` event, and a finished download is offered once with a
//   size cap. Orca is MIT, (c) 2026 Lovecast Inc.; see
//   `desktop/gpui/src/browser_direct/ORCA-LICENSE`.
//
// Not this module's job: the native picker, Runner authorization, media
// import, artifact storage, download progress drawing, or the CEF callback
// lifetime. The parent owns those and must cancel the matching CEF callback
// for every refusal/cancellation. SEC-02..05 and the OS keychain are outside
// this module.
// The parent-facing event/accessor surface is wired from PanelPage; this
// module is also compiled and tested on its own, where not every accessor
// has a caller yet. Keep the reason visible rather than a bare allow.
#![allow(
    dead_code,
    reason = "the parent wires the CEF side; standalone tests exercise the state"
)]
use super::prompts::{origin_only, CancelCause, DocumentId, PageId};
use std::collections::VecDeque;
use std::fmt;
use std::time::{Duration, Instant};

/// Which page asked to read files. CEF's dialog has no frame id here; the
/// parent passes the main-frame document it has committed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ChooserId {
    page: PageId,
    document: DocumentId,
    serial: u64,
}

impl ChooserId {
    pub const fn page(self) -> PageId {
        self.page
    }

    pub const fn document(self) -> DocumentId {
        self.document
    }

    pub const fn serial(self) -> u64 {
        self.serial
    }
}

/// A page download. The document is the one that started it; navigation
/// does not change it, so a transfer can finish after a same-page route
/// change. The page and serial still keep it from another tab.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct DownloadId {
    page: PageId,
    document: DocumentId,
    serial: u64,
}

impl DownloadId {
    pub const fn page(self) -> PageId {
        self.page
    }

    pub const fn document(self) -> DocumentId {
        self.document
    }

    pub const fn serial(self) -> u64 {
        self.serial
    }
}

/// CEF's `FileDialogMode`, reduced to the two the panel may use for upload.
/// Save and folder modes are not uploads this state can approve; the parent
/// cancels them rather than exposing a save path or a directory.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChooserMode {
    Files,
    FilesMultiple,
}

impl ChooserMode {
    pub const fn multiple(self) -> bool {
        matches!(self, Self::FilesMultiple)
    }
}

/// Who caused the chooser. The page cannot set this; the parent decides
/// from its native input/agent state.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ChooserOwner {
    /// A person's click, or control explicitly handed back to the person.
    Person,
    /// A tool, remote driver or auto-answer. The ordinary `open_chooser`
    /// refuses it; only `open_brokered_chooser`, after the CEF adapter
    /// consumed one typed operation capability, may create its app offer. No
    /// descriptor grant exists at this point, and an agent is never sent to
    /// the OS picker.
    Agent,
}

/// The exact identity of one upload grant: the dialog's page, document and
/// serial (`ChooserId`), the caller lane that opened it, and the opaque file
/// handle. The parent maps this key to an app-owned staging path. A grant for
/// another page, document, owner or dialog cannot resolve.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct FileGrantKey {
    chooser: ChooserId,
    owner: ChooserOwner,
    file: u64,
}

impl FileGrantKey {
    pub const fn new(chooser: ChooserId, owner: ChooserOwner, file: u64) -> Self {
        Self {
            chooser,
            owner,
            file,
        }
    }

    pub const fn chooser(self) -> ChooserId {
        self.chooser
    }

    pub const fn page(self) -> PageId {
        self.chooser.page()
    }

    pub const fn document(self) -> DocumentId {
        self.chooser.document()
    }

    pub const fn owner(self) -> ChooserOwner {
        self.owner
    }

    pub const fn file(self) -> u64 {
        self.file
    }
}

/// A caller-authorized file. `id` is the caller's opaque token (not a
/// path); the name is display only and is reduced to its last component.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FileHandle {
    id: u64,
    name: String,
    bytes: u64,
    mime: Option<String>,
}

impl FileHandle {
    /// The caller vouches that this id names a file the person or the app
    /// already approved. Constructing one does no I/O and reads no path.
    pub fn new(id: u64, name: &str, bytes: u64, mime: Option<&str>) -> Self {
        Self {
            id,
            name: display_name(name, 255),
            bytes,
            mime: mime.map(|mime| single_line(mime.split(';').next().unwrap_or(""), 128)),
        }
    }

    pub const fn id(&self) -> u64 {
        self.id
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub const fn bytes(&self) -> u64 {
        self.bytes
    }

    pub fn mime(&self) -> Option<&str> {
        self.mime.as_deref()
    }

    fn rebounded(&self, name_chars: usize, mime_chars: usize) -> Self {
        Self {
            id: self.id,
            name: display_name(&self.name, name_chars),
            bytes: self.bytes,
            mime: self
                .mime
                .as_deref()
                .map(|mime| single_line(mime, mime_chars)),
        }
    }
}

/// What the caller allows. A restricted panel can pass smaller values; the
/// module never reads or transfers past them.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_pending_choosers: usize,
    pub max_files: usize,
    pub max_file_name_chars: usize,
    pub max_file_bytes: u64,
    pub max_total_file_bytes: u64,
    pub max_mime_chars: usize,
    pub max_accept_chars: usize,
    pub max_origin_chars: usize,
    pub chooser_ttl: Duration,
    pub max_pending_downloads: usize,
    pub max_download_name_chars: usize,
    pub max_download_bytes: u64,
    pub download_ttl: Duration,
    pub max_artifacts: usize,
    /// Total bytes of completed artifacts kept before the oldest are evicted.
    pub max_artifact_total_bytes: u64,
    /// How many recent chooser/download ids are remembered so a duplicate
    /// terminal call says `AlreadyAnswered`/`AlreadyFinished`.
    pub max_finished_memory: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            // CEF normally has one native picker; a second offer replaces it.
            max_pending_choosers: 1,
            max_files: 32,
            max_file_name_chars: 255,
            max_file_bytes: 1024 * 1024 * 1024,
            max_total_file_bytes: 2 * 1024 * 1024 * 1024,
            max_mime_chars: 128,
            max_accept_chars: 1024,
            max_origin_chars: 2048,
            chooser_ttl: Duration::from_secs(120),
            max_pending_downloads: 8,
            max_download_name_chars: 255,
            max_download_bytes: 1024 * 1024 * 1024,
            download_ttl: Duration::from_secs(600),
            max_artifacts: 64,
            max_artifact_total_bytes: 4 * 1024 * 1024 * 1024,
            max_finished_memory: 16,
        }
    }
}

/// What the app offers for a chooser. `accept` is the page's filter hint,
/// bounded and display-only; it is never used to open a path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ChooserView {
    pub id: ChooserId,
    pub multiple: bool,
    pub accept: String,
    pub origin: Option<String>,
    pub deadline: Instant,
}

impl ChooserView {
    pub fn remaining(&self, now: Instant) -> Duration {
        self.deadline.saturating_duration_since(now)
    }
}

/// Why a chooser was not created. The parent must finish the CEF callback:
/// `AgentOperation` and `TooManyPending` are `FileDialogCallback::cancel()`,
/// never return 0 for an agent. A brokered agent uses `open_brokered_chooser`
/// instead and never reaches this refusal.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChooserRefusal {
    PageClosed,
    AgentOperation,
    TooManyPending,
}

impl ChooserRefusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PageClosed => "the page closed",
            Self::AgentOperation => "an unbrokered agent operation may not open a file picker",
            Self::TooManyPending => "too many file pickers are waiting",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChooserOpen {
    Opened {
        view: ChooserView,
        /// Older offers replaced by this one. The parent cancels each CEF
        /// callback; their ids are already stale.
        replaced: Vec<ChooserId>,
    },
    Refused(ChooserRefusal),
}

/// A refused chooser answer. No path or file name is carried.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChooserReject {
    PageClosed,
    WrongPage,
    StaleDocument,
    Unknown,
    AlreadyAnswered,
    Expired,
    TooManyFiles,
    FileTooLarge,
    TotalTooLarge,
}

impl ChooserReject {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PageClosed => "the page closed",
            Self::WrongPage => "the request belongs to another page",
            Self::StaleDocument => "the page changed since the request",
            Self::Unknown => "that file picker is not open",
            Self::AlreadyAnswered => "that file picker was already answered",
            Self::Expired => "the file picker expired",
            Self::TooManyFiles => "too many files were chosen",
            Self::FileTooLarge => "a chosen file is over the size limit",
            Self::TotalTooLarge => "the chosen files are over the total size limit",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ChooserAnswer {
    Accepted {
        id: ChooserId,
        files: Vec<FileHandle>,
        /// Files the single-file picker could not take. T3's
        /// `answerFileChooser` keeps the first for a single chooser; the
        /// count says what was dropped instead of pretending it took all.
        dropped: usize,
    },
    /// The person closed the picker, or the caller cancelled it. `User` for
    /// an empty selection.
    Cancelled {
        id: ChooserId,
        cause: CancelCause,
    },
    Rejected(ChooserReject),
}

/// The download's name is the page's suggested file name, reduced to one
/// display component. It is not a destination path.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DownloadView {
    pub id: DownloadId,
    pub name: String,
    pub expected_bytes: Option<u64>,
    pub received_bytes: u64,
    pub deadline: Instant,
}

impl DownloadView {
    pub fn remaining(&self, now: Instant) -> Duration {
        self.deadline.saturating_duration_since(now)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadRefusal {
    PageClosed,
    TooMany,
    TooLarge,
}

impl DownloadRefusal {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PageClosed => "the page closed",
            Self::TooMany => "too many downloads are waiting",
            Self::TooLarge => "the download is over the size limit",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DownloadOpen {
    Started(DownloadView),
    Refused(DownloadRefusal),
}

/// A completed transfer this module staged. It has no path: the caller's
/// artifact store maps the id and owns where the bytes go.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ArtifactView {
    id: DownloadId,
    name: String,
    bytes: u64,
}

impl ArtifactView {
    pub const fn id(&self) -> DownloadId {
        self.id
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub const fn bytes(&self) -> u64 {
        self.bytes
    }
}

/// A failure the caller reports. The variants are static, so no path or
/// response body can enter a log or a tool result through here.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransferFailure {
    Network,
    Disk,
    TooLarge,
    Unsupported,
    Interrupted,
}

impl TransferFailure {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Network => "the download could not reach its source",
            Self::Disk => "the download could not be saved",
            Self::TooLarge => "the download is over the size limit",
            Self::Unsupported => "the download is not a supported file",
            Self::Interrupted => "the download was interrupted",
        }
    }
}

impl fmt::Display for TransferFailure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadReject {
    PageClosed,
    WrongPage,
    Unknown,
    AlreadyFinished,
}

impl DownloadReject {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::PageClosed => "the page closed",
            Self::WrongPage => "the download belongs to another page",
            Self::Unknown => "that download is not pending",
            Self::AlreadyFinished => "that download already finished",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DownloadUpdate {
    Progress(DownloadView),
    Completed {
        artifact: ArtifactView,
        /// Older artifacts removed by the caller's cap. If `artifact.id` is
        /// in this list, the cap kept none: report it, do not claim it.
        evicted: Vec<DownloadId>,
    },
    Failed {
        id: DownloadId,
        failure: TransferFailure,
    },
    Cancelled {
        id: DownloadId,
        cause: CancelCause,
    },
    Rejected(DownloadReject),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ArtifactClaim {
    Claimed(ArtifactView),
    /// Already claimed, evicted, or never here.
    Gone,
    WrongPage,
}

/// A pending request for the parent's UI/timer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FilePending {
    Chooser(ChooserView),
    Download(DownloadView),
}

/// A request that went away without an answer. The parent cancels its CEF
/// callback (the chooser's `cancel()`, or the download item's `cancel`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum FileOutcome {
    ChooserCancelled { id: ChooserId, cause: CancelCause },
    DownloadCancelled { id: DownloadId, cause: CancelCause },
}

struct PendingChooser {
    view: ChooserView,
    deadline: Instant,
}

struct PendingDownload {
    view: DownloadView,
    deadline: Instant,
}

struct Artifact {
    view: ArtifactView,
}

/// One page's chooser and download lifecycle. The parent owns it next to
/// that page's CEF browser; it is not a global registry.
pub struct Files {
    page: PageId,
    document: DocumentId,
    limits: Limits,
    next_chooser: u64,
    next_download: u64,
    choosers: Vec<PendingChooser>,
    downloads: Vec<PendingDownload>,
    artifacts: VecDeque<Artifact>,
    artifact_bytes: u64,
    answered_choosers: VecDeque<ChooserId>,
    finished_downloads: VecDeque<DownloadId>,
    closed: bool,
}

impl Files {
    pub fn new(page: PageId, document: DocumentId, limits: Limits) -> Self {
        Self {
            page,
            document,
            limits,
            next_chooser: 1,
            next_download: 1,
            choosers: Vec::new(),
            downloads: Vec::new(),
            artifacts: VecDeque::new(),
            artifact_bytes: 0,
            answered_choosers: VecDeque::new(),
            finished_downloads: VecDeque::new(),
            closed: false,
        }
    }

    pub fn page(&self) -> PageId {
        self.page
    }

    pub fn document(&self) -> DocumentId {
        self.document
    }

    pub fn limits(&self) -> Limits {
        self.limits
    }

    pub fn is_closed(&self) -> bool {
        self.closed
    }

    pub fn pending(&self) -> Vec<FilePending> {
        let mut pending = Vec::with_capacity(self.choosers.len() + self.downloads.len());
        pending.extend(
            self.choosers
                .iter()
                .map(|chooser| FilePending::Chooser(chooser.view.clone())),
        );
        pending.extend(
            self.downloads
                .iter()
                .map(|download| FilePending::Download(download.view.clone())),
        );
        pending
    }

    pub fn chooser(&self) -> Option<ChooserView> {
        self.choosers.first().map(|chooser| chooser.view.clone())
    }

    /// Mirrors `DialogHandler::on_file_dialog` for a person or an unbrokered
    /// caller. The parent has already decided `owner` from native input/agent
    /// state and kept the callback. A newer chooser replaces an older one
    /// (T3's `offerFileChooser`), and `replaced` tells the parent which
    /// callbacks to cancel.
    pub fn open_chooser(
        &mut self,
        owner: ChooserOwner,
        mode: ChooserMode,
        origin: Option<&str>,
        accept: &str,
        now: Instant,
    ) -> ChooserOpen {
        self.open_chooser_with(owner, mode, origin, accept, now, false)
    }

    /// The only path that may create an agent-origin offer. It is called by
    /// `LiveFiles` after the CEF adapter consumed the short-lived operation
    /// capability and rechecked its document. The new offer identity is what
    /// a later one-use descriptor grant must name. The CEF handler keeps the
    /// callback and never returns `0` for this owner, so no OS picker is
    /// raised.
    pub(crate) fn open_brokered_chooser(
        &mut self,
        owner: ChooserOwner,
        mode: ChooserMode,
        origin: Option<&str>,
        accept: &str,
        now: Instant,
    ) -> ChooserOpen {
        self.open_chooser_with(owner, mode, origin, accept, now, true)
    }

    fn open_chooser_with(
        &mut self,
        owner: ChooserOwner,
        mode: ChooserMode,
        origin: Option<&str>,
        accept: &str,
        now: Instant,
        brokered: bool,
    ) -> ChooserOpen {
        if self.closed {
            return ChooserOpen::Refused(ChooserRefusal::PageClosed);
        }
        if owner == ChooserOwner::Agent && !brokered {
            // Never let an ordinary tool click raise the OS picker over the app.
            return ChooserOpen::Refused(ChooserRefusal::AgentOperation);
        }
        let mut replaced = Vec::new();
        while self.choosers.len() >= self.limits.max_pending_choosers {
            if self.choosers.is_empty() {
                return ChooserOpen::Refused(ChooserRefusal::TooManyPending);
            }
            let old = self.choosers.remove(0);
            self.remember_chooser(old.view.id);
            replaced.push(old.view.id);
        }
        let serial = self.next_chooser;
        self.next_chooser = self.next_chooser.wrapping_add(1);
        let id = ChooserId {
            page: self.page,
            document: self.document,
            serial,
        };
        let view = ChooserView {
            id,
            multiple: mode.multiple(),
            accept: single_line(accept, self.limits.max_accept_chars),
            // A partial origin could name a different host, so an origin
            // that does not fit is omitted rather than truncated.
            origin: origin
                .and_then(origin_only)
                .filter(|origin| origin.chars().count() <= self.limits.max_origin_chars),
            deadline: now + self.limits.chooser_ttl,
        };
        self.choosers.push(PendingChooser {
            view: view.clone(),
            deadline: view.deadline,
        });
        ChooserOpen::Opened { view, replaced }
    }

    /// Answers a chooser. Empty `files` is the person closing it, not an
    /// error. For a single-file chooser the first file is kept and the rest
    /// reported as `dropped`, matching T3's `answerFileChooser`.
    pub fn answer_chooser(
        &mut self,
        id: ChooserId,
        files: Vec<FileHandle>,
        now: Instant,
    ) -> ChooserAnswer {
        if self.closed {
            return ChooserAnswer::Rejected(ChooserReject::PageClosed);
        }
        if id.page != self.page {
            return ChooserAnswer::Rejected(ChooserReject::WrongPage);
        }
        if id.document != self.document {
            return ChooserAnswer::Rejected(ChooserReject::StaleDocument);
        }
        let Some(index) = self
            .choosers
            .iter()
            .position(|chooser| chooser.view.id == id)
        else {
            return ChooserAnswer::Rejected(if self.answered_choosers.contains(&id) {
                ChooserReject::AlreadyAnswered
            } else {
                ChooserReject::Unknown
            });
        };
        if now >= self.choosers[index].deadline {
            self.choosers.remove(index);
            self.remember_chooser(id);
            return ChooserAnswer::Rejected(ChooserReject::Expired);
        }
        if files.is_empty() {
            self.choosers.remove(index);
            self.remember_chooser(id);
            return ChooserAnswer::Cancelled {
                id,
                cause: CancelCause::User,
            };
        }

        let multiple = self.choosers[index].view.multiple;
        let offered = files.len();
        let files: Vec<FileHandle> = if multiple {
            if offered > self.limits.max_files {
                return ChooserAnswer::Rejected(ChooserReject::TooManyFiles);
            }
            files
        } else {
            files.into_iter().take(1).collect()
        };
        let dropped = offered.saturating_sub(files.len());
        let mut total = 0u64;
        for file in &files {
            if file.bytes > self.limits.max_file_bytes {
                return ChooserAnswer::Rejected(ChooserReject::FileTooLarge);
            }
            let Some(next) = total.checked_add(file.bytes) else {
                return ChooserAnswer::Rejected(ChooserReject::TotalTooLarge);
            };
            total = next;
        }
        if total > self.limits.max_total_file_bytes {
            return ChooserAnswer::Rejected(ChooserReject::TotalTooLarge);
        }
        let files: Vec<_> = files
            .into_iter()
            .map(|file| file.rebounded(self.limits.max_file_name_chars, self.limits.max_mime_chars))
            .collect();
        self.choosers.remove(index);
        self.remember_chooser(id);
        ChooserAnswer::Accepted { id, files, dropped }
    }

    pub fn cancel_chooser(&mut self, id: ChooserId, cause: CancelCause) -> Option<FileOutcome> {
        let index = self
            .choosers
            .iter()
            .position(|chooser| chooser.view.id == id)?;
        let chooser = self.choosers.remove(index);
        self.remember_chooser(id);
        Some(FileOutcome::ChooserCancelled {
            id: chooser.view.id,
            cause,
        })
    }

    /// Mirrors `DownloadHandler::on_before_download`. The caller supplies
    /// the destination to CEF separately; this state only starts the
    /// bounded transfer. `expected` is the item's total when known.
    pub fn start_download(
        &mut self,
        name: &str,
        expected: Option<u64>,
        now: Instant,
    ) -> DownloadOpen {
        if self.closed {
            return DownloadOpen::Refused(DownloadRefusal::PageClosed);
        }
        if self.downloads.len() >= self.limits.max_pending_downloads {
            return DownloadOpen::Refused(DownloadRefusal::TooMany);
        }
        if expected.is_some_and(|bytes| bytes > self.limits.max_download_bytes) {
            return DownloadOpen::Refused(DownloadRefusal::TooLarge);
        }
        let serial = self.next_download;
        self.next_download = self.next_download.wrapping_add(1);
        let id = DownloadId {
            page: self.page,
            document: self.document,
            serial,
        };
        let view = DownloadView {
            id,
            name: display_name(name, self.limits.max_download_name_chars),
            expected_bytes: expected,
            received_bytes: 0,
            deadline: now + self.limits.download_ttl,
        };
        self.downloads.push(PendingDownload {
            view: view.clone(),
            deadline: view.deadline,
        });
        DownloadOpen::Started(view)
    }

    /// Mirrors `DownloadHandler::on_download_updated` while in progress.
    /// A transfer is page-scoped: a new document does not invalidate its
    /// id, and each progress restarts its deadline.
    pub fn progress_download(
        &mut self,
        id: DownloadId,
        received: u64,
        total: Option<u64>,
        now: Instant,
    ) -> DownloadUpdate {
        if self.closed {
            return DownloadUpdate::Rejected(DownloadReject::PageClosed);
        }
        if id.page != self.page {
            return DownloadUpdate::Rejected(DownloadReject::WrongPage);
        }
        let Some(index) = self
            .downloads
            .iter()
            .position(|download| download.view.id == id)
        else {
            return DownloadUpdate::Rejected(if self.finished_downloads.contains(&id) {
                DownloadReject::AlreadyFinished
            } else {
                DownloadReject::Unknown
            });
        };
        if now >= self.downloads[index].deadline {
            self.downloads.remove(index);
            self.remember_download(id);
            return DownloadUpdate::Cancelled {
                id,
                cause: CancelCause::Expired,
            };
        }
        if received > self.limits.max_download_bytes
            || total.is_some_and(|bytes| bytes > self.limits.max_download_bytes)
        {
            self.downloads.remove(index);
            self.remember_download(id);
            return DownloadUpdate::Failed {
                id,
                failure: TransferFailure::TooLarge,
            };
        }
        let download = &mut self.downloads[index];
        download.view.received_bytes = received;
        // CEF reports 0 when the total is not known yet; keep the last
        // useful total rather than replacing it with "zero bytes".
        if let Some(total) = total.filter(|bytes| *bytes > 0) {
            download.view.expected_bytes = Some(total);
        }
        download.deadline = now + self.limits.download_ttl;
        download.view.deadline = download.deadline;
        DownloadUpdate::Progress(download.view.clone())
    }

    /// Mirrors `DownloadHandler::on_download_updated` when complete. The
    /// bytes are what CEF received; the artifact is one-time and pathless.
    pub fn complete_download(
        &mut self,
        id: DownloadId,
        bytes: u64,
        now: Instant,
    ) -> DownloadUpdate {
        if self.closed {
            return DownloadUpdate::Rejected(DownloadReject::PageClosed);
        }
        if id.page != self.page {
            return DownloadUpdate::Rejected(DownloadReject::WrongPage);
        }
        let Some(index) = self
            .downloads
            .iter()
            .position(|download| download.view.id == id)
        else {
            return DownloadUpdate::Rejected(if self.finished_downloads.contains(&id) {
                DownloadReject::AlreadyFinished
            } else {
                DownloadReject::Unknown
            });
        };
        if now >= self.downloads[index].deadline {
            self.downloads.remove(index);
            self.remember_download(id);
            return DownloadUpdate::Cancelled {
                id,
                cause: CancelCause::Expired,
            };
        }
        if bytes > self.limits.max_download_bytes {
            self.downloads.remove(index);
            self.remember_download(id);
            return DownloadUpdate::Failed {
                id,
                failure: TransferFailure::TooLarge,
            };
        }
        let download = self.downloads.remove(index);
        self.remember_download(id);
        let artifact = ArtifactView {
            id,
            name: download.view.name,
            bytes,
        };
        self.artifacts.push_back(Artifact {
            view: artifact.clone(),
        });
        self.artifact_bytes = self.artifact_bytes.saturating_add(bytes);
        let mut evicted = Vec::new();
        while self.artifacts.len() > self.limits.max_artifacts
            || self.artifact_bytes > self.limits.max_artifact_total_bytes
        {
            let Some(old) = self.artifacts.pop_front() else {
                break;
            };
            self.artifact_bytes = self.artifact_bytes.saturating_sub(old.view.bytes);
            evicted.push(old.view.id);
        }
        DownloadUpdate::Completed { artifact, evicted }
    }

    pub fn fail_download(&mut self, id: DownloadId, failure: TransferFailure) -> DownloadUpdate {
        if self.closed {
            return DownloadUpdate::Rejected(DownloadReject::PageClosed);
        }
        if id.page != self.page {
            return DownloadUpdate::Rejected(DownloadReject::WrongPage);
        }
        let Some(index) = self
            .downloads
            .iter()
            .position(|download| download.view.id == id)
        else {
            return DownloadUpdate::Rejected(if self.finished_downloads.contains(&id) {
                DownloadReject::AlreadyFinished
            } else {
                DownloadReject::Unknown
            });
        };
        self.downloads.remove(index);
        self.remember_download(id);
        DownloadUpdate::Failed { id, failure }
    }

    pub fn cancel_download(&mut self, id: DownloadId, cause: CancelCause) -> DownloadUpdate {
        if self.closed {
            return DownloadUpdate::Rejected(DownloadReject::PageClosed);
        }
        if id.page != self.page {
            return DownloadUpdate::Rejected(DownloadReject::WrongPage);
        }
        let Some(index) = self
            .downloads
            .iter()
            .position(|download| download.view.id == id)
        else {
            return DownloadUpdate::Rejected(if self.finished_downloads.contains(&id) {
                DownloadReject::AlreadyFinished
            } else {
                DownloadReject::Unknown
            });
        };
        self.downloads.remove(index);
        self.remember_download(id);
        DownloadUpdate::Cancelled { id, cause }
    }

    /// Takes a completed artifact once. The parent passes the bytes/name to
    /// its artifact store; this module never knows a path.
    pub fn claim_artifact(&mut self, id: DownloadId) -> ArtifactClaim {
        if id.page != self.page {
            return ArtifactClaim::WrongPage;
        }
        let Some(index) = self
            .artifacts
            .iter()
            .position(|artifact| artifact.view.id == id)
        else {
            return ArtifactClaim::Gone;
        };
        let Some(artifact) = self.artifacts.remove(index) else {
            return ArtifactClaim::Gone;
        };
        self.artifact_bytes = self.artifact_bytes.saturating_sub(artifact.view.bytes);
        ArtifactClaim::Claimed(artifact.view)
    }

    pub fn artifacts(&self) -> Vec<ArtifactView> {
        self.artifacts
            .iter()
            .map(|artifact| artifact.view.clone())
            .collect()
    }

    /// For a page that is going away: take what the parent still wants to
    /// save before dropping this state.
    pub fn take_artifacts(&mut self) -> Vec<ArtifactView> {
        self.artifact_bytes = 0;
        self.artifacts
            .drain(..)
            .map(|artifact| artifact.view)
            .collect()
    }

    /// A new main-frame document committed. CEF's `on_file_dialog` has no
    /// document, so the parent calls this from its commit path; a chooser
    /// from the old document cannot then receive files. Downloads stay
    /// page-scoped, as T3's `page.on("download")` saves them independently
    /// of the navigation that started them.
    pub fn document_changed(&mut self) -> Vec<FileOutcome> {
        if self.closed {
            return Vec::new();
        }
        self.document = DocumentId::new(self.document.get().wrapping_add(1));
        self.cancel_choosers(CancelCause::Navigation)
    }

    /// The page is gone. Pending choosers and downloads are cancelled;
    /// completed artifacts stay claimable until the parent drops the state.
    pub fn page_closed(&mut self) -> Vec<FileOutcome> {
        if self.closed {
            return Vec::new();
        }
        self.closed = true;
        let mut outcomes = self.cancel_choosers(CancelCause::PageClosed);
        let downloads = std::mem::take(&mut self.downloads);
        for download in downloads {
            self.remember_download(download.view.id);
            outcomes.push(FileOutcome::DownloadCancelled {
                id: download.view.id,
                cause: CancelCause::PageClosed,
            });
        }
        outcomes
    }

    /// Removes choosers and downloads past their deadline. The parent
    /// cancels the matching CEF callbacks/items.
    pub fn expire(&mut self, now: Instant) -> Vec<FileOutcome> {
        let mut outcomes = Vec::new();
        let choosers = std::mem::take(&mut self.choosers);
        for chooser in choosers {
            if now >= chooser.deadline {
                self.remember_chooser(chooser.view.id);
                outcomes.push(FileOutcome::ChooserCancelled {
                    id: chooser.view.id,
                    cause: CancelCause::Expired,
                });
            } else {
                self.choosers.push(chooser);
            }
        }
        let downloads = std::mem::take(&mut self.downloads);
        for download in downloads {
            if now >= download.deadline {
                self.remember_download(download.view.id);
                outcomes.push(FileOutcome::DownloadCancelled {
                    id: download.view.id,
                    cause: CancelCause::Expired,
                });
            } else {
                self.downloads.push(download);
            }
        }
        outcomes
    }

    fn cancel_choosers(&mut self, cause: CancelCause) -> Vec<FileOutcome> {
        let choosers = std::mem::take(&mut self.choosers);
        let mut outcomes = Vec::with_capacity(choosers.len());
        for chooser in choosers {
            self.remember_chooser(chooser.view.id);
            outcomes.push(FileOutcome::ChooserCancelled {
                id: chooser.view.id,
                cause,
            });
        }
        outcomes
    }

    fn remember_chooser(&mut self, id: ChooserId) {
        if self.limits.max_finished_memory == 0 {
            return;
        }
        self.answered_choosers.push_back(id);
        while self.answered_choosers.len() > self.limits.max_finished_memory {
            self.answered_choosers.pop_front();
        }
    }

    fn remember_download(&mut self, id: DownloadId) {
        if self.limits.max_finished_memory == 0 {
            return;
        }
        self.finished_downloads.push_back(id);
        while self.finished_downloads.len() > self.limits.max_finished_memory {
            self.finished_downloads.pop_front();
        }
    }
}

fn single_line(text: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for (taken, ch) in text.chars().enumerate() {
        if taken >= max_chars {
            break;
        }
        out.push(if ch.is_control() { ' ' } else { ch });
    }
    out.trim().to_owned()
}

/// A page's suggested name reduced to one display component. The caller
/// still maps an opaque id, so this is never joined to a directory.
fn display_name(raw: &str, max_chars: usize) -> String {
    let max_chars = max_chars.max(1);
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let name = single_line(base, max_chars);
    if name.is_empty() || name == "." || name == ".." {
        "download".to_owned()
    } else {
        name
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn limits() -> Limits {
        Limits {
            max_pending_choosers: 1,
            max_files: 4,
            max_file_name_chars: 40,
            max_file_bytes: 16,
            max_total_file_bytes: 32,
            max_mime_chars: 20,
            max_accept_chars: 20,
            max_origin_chars: 64,
            chooser_ttl: Duration::from_secs(30),
            max_pending_downloads: 2,
            max_download_name_chars: 40,
            max_download_bytes: 16,
            download_ttl: Duration::from_secs(60),
            max_artifacts: 2,
            max_artifact_total_bytes: 1_000_000,
            max_finished_memory: 4,
        }
    }

    fn page() -> Files {
        Files::new(PageId::new(1), DocumentId::new(1), limits())
    }

    fn opened(outcome: ChooserOpen) -> ChooserView {
        match outcome {
            ChooserOpen::Opened { view, .. } => view,
            other => panic!("expected an open chooser, got {other:?}"),
        }
    }

    fn started(outcome: DownloadOpen) -> DownloadView {
        match outcome {
            DownloadOpen::Started(view) => view,
            other => panic!("expected a started download, got {other:?}"),
        }
    }

    fn file(id: u64, name: &str, bytes: u64) -> FileHandle {
        FileHandle::new(id, name, bytes, Some("text/plain; charset=utf-8"))
    }

    #[test]
    fn a_multiple_chooser_takes_the_chosen_files_once() {
        let now = Instant::now();
        let mut files = page();
        let view = opened(files.open_chooser(
            ChooserOwner::Person,
            ChooserMode::FilesMultiple,
            Some("https://user:pw@example.com/a?token=x"),
            ".csv",
            now,
        ));
        assert!(view.multiple);
        assert_eq!(view.accept, ".csv");
        assert_eq!(view.origin.as_deref(), Some("https://example.com"));
        let answer =
            files.answer_chooser(view.id, vec![file(1, "a.csv", 3), file(2, "b.csv", 4)], now);
        let ChooserAnswer::Accepted {
            files: taken,
            dropped,
            ..
        } = answer
        else {
            panic!("expected accepted");
        };
        assert_eq!(taken.len(), 2);
        assert_eq!(taken[0].name(), "a.csv");
        assert_eq!(taken[0].mime(), Some("text/plain"));
        assert_eq!(dropped, 0);
        assert_eq!(
            files.answer_chooser(view.id, vec![file(3, "c.csv", 1)], now),
            ChooserAnswer::Rejected(ChooserReject::AlreadyAnswered)
        );
    }

    #[test]
    fn a_single_chooser_keeps_the_first_and_reports_the_drop() {
        let now = Instant::now();
        let mut files = page();
        let view =
            opened(files.open_chooser(ChooserOwner::Person, ChooserMode::Files, None, "", now));
        let answer =
            files.answer_chooser(view.id, vec![file(1, "a.csv", 1), file(2, "b.csv", 1)], now);
        let ChooserAnswer::Accepted {
            files: taken,
            dropped,
            ..
        } = answer
        else {
            panic!("expected accepted");
        };
        assert_eq!(taken.len(), 1);
        assert_eq!(taken[0].name(), "a.csv");
        assert_eq!(dropped, 1);
    }

    #[test]
    fn an_agent_chooser_is_refused_and_a_handoff_still_chooses() {
        let now = Instant::now();
        let mut files = page();
        assert_eq!(
            files.open_chooser(ChooserOwner::Agent, ChooserMode::Files, None, "", now),
            ChooserOpen::Refused(ChooserRefusal::AgentOperation)
        );
        assert!(files.chooser().is_none());
        let view =
            opened(files.open_chooser(ChooserOwner::Person, ChooserMode::Files, None, "", now));
        assert!(matches!(
            files.answer_chooser(view.id, vec![file(1, "handoff.txt", 1)], now),
            ChooserAnswer::Accepted { .. }
        ));
    }

    #[test]
    fn a_brokered_agent_chooser_is_explicit_and_answerable() {
        let now = Instant::now();
        let mut files = page();
        let view = opened(files.open_brokered_chooser(
            ChooserOwner::Agent,
            ChooserMode::Files,
            None,
            ".txt",
            now,
        ));
        assert!(matches!(
            files.answer_chooser(view.id, vec![file(1, "agent.txt", 1)], now),
            ChooserAnswer::Accepted { .. }
        ));
    }

    #[test]
    fn a_newer_chooser_replaces_the_older_offer() {
        let now = Instant::now();
        let mut files = page();
        let first =
            opened(files.open_chooser(ChooserOwner::Person, ChooserMode::Files, None, "", now));
        let ChooserOpen::Opened {
            view: second,
            replaced,
        } = files.open_chooser(
            ChooserOwner::Person,
            ChooserMode::FilesMultiple,
            None,
            ".csv",
            now,
        )
        else {
            panic!("expected the newer chooser");
        };
        assert_eq!(replaced, vec![first.id]);
        assert_eq!(
            files.answer_chooser(first.id, vec![file(1, "old.txt", 1)], now),
            ChooserAnswer::Rejected(ChooserReject::AlreadyAnswered)
        );
        assert!(matches!(
            files.answer_chooser(second.id, vec![file(2, "new.csv", 1)], now),
            ChooserAnswer::Accepted { .. }
        ));
    }

    #[test]
    fn a_chooser_from_another_page_or_document_is_refused() {
        let now = Instant::now();
        let mut first = Files::new(PageId::new(1), DocumentId::new(1), limits());
        let view =
            opened(first.open_chooser(ChooserOwner::Person, ChooserMode::Files, None, "", now));
        let mut second = Files::new(PageId::new(2), DocumentId::new(1), limits());
        assert_eq!(
            second.answer_chooser(view.id, vec![file(1, "a.txt", 1)], now),
            ChooserAnswer::Rejected(ChooserReject::WrongPage)
        );
        let mut restarted = Files::new(PageId::new(1), DocumentId::new(2), limits());
        assert_eq!(
            restarted.answer_chooser(view.id, vec![file(1, "a.txt", 1)], now),
            ChooserAnswer::Rejected(ChooserReject::StaleDocument)
        );
    }

    #[test]
    fn navigation_closes_the_chooser_but_not_the_download() {
        let now = Instant::now();
        let mut files = page();
        let chooser =
            opened(files.open_chooser(ChooserOwner::Person, ChooserMode::Files, None, "", now));
        let download = started(files.start_download("report.csv", Some(4), now));
        let outcomes = files.document_changed();
        assert_eq!(
            outcomes,
            vec![FileOutcome::ChooserCancelled {
                id: chooser.id,
                cause: CancelCause::Navigation,
            }]
        );
        assert_eq!(
            files.answer_chooser(chooser.id, vec![file(1, "a.txt", 1)], now),
            ChooserAnswer::Rejected(ChooserReject::StaleDocument)
        );
        assert!(matches!(
            files.complete_download(download.id, 4, now),
            DownloadUpdate::Completed { artifact, .. } if artifact.name() == "report.csv"
        ));
    }

    #[test]
    fn expiry_removes_both_kinds_before_a_late_answer() {
        let now = Instant::now();
        let mut files = page();
        let chooser =
            opened(files.open_chooser(ChooserOwner::Person, ChooserMode::Files, None, "", now));
        let download = started(files.start_download("report.csv", Some(1), now));
        let outcomes = files.expire(now + Duration::from_secs(60));
        assert_eq!(
            outcomes,
            vec![
                FileOutcome::ChooserCancelled {
                    id: chooser.id,
                    cause: CancelCause::Expired,
                },
                FileOutcome::DownloadCancelled {
                    id: download.id,
                    cause: CancelCause::Expired,
                },
            ]
        );
        assert_eq!(
            files.answer_chooser(chooser.id, vec![file(1, "a.txt", 1)], now),
            ChooserAnswer::Rejected(ChooserReject::AlreadyAnswered)
        );
        assert_eq!(
            files.cancel_download(download.id, CancelCause::Expired),
            DownloadUpdate::Rejected(DownloadReject::AlreadyFinished)
        );
    }

    #[test]
    fn closing_cancels_both_and_refuses_new_work() {
        let now = Instant::now();
        let mut files = page();
        let chooser =
            opened(files.open_chooser(ChooserOwner::Person, ChooserMode::Files, None, "", now));
        let download = started(files.start_download("a.bin", None, now));
        let outcomes = files.page_closed();
        assert_eq!(outcomes.len(), 2);
        assert!(outcomes.contains(&FileOutcome::ChooserCancelled {
            id: chooser.id,
            cause: CancelCause::PageClosed,
        }));
        assert!(outcomes.contains(&FileOutcome::DownloadCancelled {
            id: download.id,
            cause: CancelCause::PageClosed,
        }));
        assert_eq!(
            files.open_chooser(ChooserOwner::Person, ChooserMode::Files, None, "", now),
            ChooserOpen::Refused(ChooserRefusal::PageClosed)
        );
        assert_eq!(
            files.start_download("b.bin", None, now),
            DownloadOpen::Refused(DownloadRefusal::PageClosed)
        );
    }

    #[test]
    fn file_caps_refuse_without_consuming_the_chooser() {
        let now = Instant::now();
        let mut files = page();
        let view = opened(files.open_chooser(
            ChooserOwner::Person,
            ChooserMode::FilesMultiple,
            None,
            "",
            now,
        ));
        assert_eq!(
            files.answer_chooser(
                view.id,
                vec![
                    file(1, "a", 1),
                    file(2, "b", 1),
                    file(3, "c", 1),
                    file(4, "d", 1),
                    file(5, "e", 1)
                ],
                now,
            ),
            ChooserAnswer::Rejected(ChooserReject::TooManyFiles)
        );
        assert_eq!(
            files.answer_chooser(view.id, vec![file(1, "big", 17)], now),
            ChooserAnswer::Rejected(ChooserReject::FileTooLarge)
        );
        assert_eq!(
            files.answer_chooser(view.id, vec![file(1, "a", 16), file(2, "b", 17)], now,),
            ChooserAnswer::Rejected(ChooserReject::FileTooLarge)
        );
        assert_eq!(
            files.answer_chooser(
                view.id,
                vec![file(1, "a", 16), file(2, "b", 16), file(3, "c", 1)],
                now,
            ),
            ChooserAnswer::Rejected(ChooserReject::TotalTooLarge)
        );
        assert!(matches!(
            files.answer_chooser(view.id, vec![file(1, "a", 16), file(2, "b", 16)], now,),
            ChooserAnswer::Accepted { .. }
        ));
    }

    #[test]
    fn download_progress_and_completion_are_one_terminal_state() {
        let now = Instant::now();
        let mut files = page();
        assert_eq!(
            files.start_download("huge.bin", Some(17), now),
            DownloadOpen::Refused(DownloadRefusal::TooLarge)
        );
        let view = started(files.start_download("report.csv", Some(4), now));
        assert!(matches!(
            files.progress_download(view.id, 2, Some(4), now),
            DownloadUpdate::Progress(progress) if progress.received_bytes == 2
        ));
        let DownloadUpdate::Completed { artifact, evicted } =
            files.complete_download(view.id, 4, now)
        else {
            panic!("expected completion");
        };
        assert_eq!(artifact.name(), "report.csv");
        assert_eq!(artifact.bytes(), 4);
        assert!(evicted.is_empty());
        assert_eq!(
            files.claim_artifact(view.id),
            ArtifactClaim::Claimed(artifact)
        );
        assert_eq!(files.claim_artifact(view.id), ArtifactClaim::Gone);
        assert_eq!(
            files.complete_download(view.id, 4, now),
            DownloadUpdate::Rejected(DownloadReject::AlreadyFinished)
        );
    }

    #[test]
    fn a_download_over_the_cap_fails_once_and_is_not_claimable() {
        let now = Instant::now();
        let mut files = page();
        let view = started(files.start_download("report.csv", Some(4), now));
        assert_eq!(
            files.progress_download(view.id, 17, Some(17), now),
            DownloadUpdate::Failed {
                id: view.id,
                failure: TransferFailure::TooLarge,
            }
        );
        assert_eq!(
            files.fail_download(view.id, TransferFailure::Network),
            DownloadUpdate::Rejected(DownloadReject::AlreadyFinished)
        );
        assert_eq!(files.claim_artifact(view.id), ArtifactClaim::Gone);
    }

    #[test]
    fn artifacts_are_evicted_by_the_callers_cap() {
        let now = Instant::now();
        let mut files = page();
        let first = started(files.start_download("one.bin", Some(1), now));
        let second = started(files.start_download("two.bin", Some(1), now));
        let DownloadUpdate::Completed { evicted, .. } = files.complete_download(first.id, 1, now)
        else {
            panic!("expected first completion");
        };
        assert!(evicted.is_empty());
        let DownloadUpdate::Completed { evicted, .. } = files.complete_download(second.id, 1, now)
        else {
            panic!("expected second completion");
        };
        // max_artifacts is 2, so both stay. A third evicts the first.
        assert!(evicted.is_empty());
        let third = started(files.start_download("three.bin", Some(1), now));
        let DownloadUpdate::Completed { evicted, .. } = files.complete_download(third.id, 1, now)
        else {
            panic!("expected third completion");
        };
        assert_eq!(evicted, vec![first.id]);
        assert_eq!(files.claim_artifact(first.id), ArtifactClaim::Gone);
        assert!(matches!(
            files.claim_artifact(second.id),
            ArtifactClaim::Claimed(_)
        ));
    }

    #[test]
    fn a_total_artifact_cap_evicts_the_oldest_too() {
        let now = Instant::now();
        let mut files = Files::new(
            PageId::new(1),
            DocumentId::new(1),
            Limits {
                max_artifact_total_bytes: 3,
                ..limits()
            },
        );
        let first = started(files.start_download("one.bin", Some(2), now));
        let second = started(files.start_download("two.bin", Some(2), now));
        assert!(matches!(
            files.complete_download(first.id, 2, now),
            DownloadUpdate::Completed { evicted, .. } if evicted.is_empty()
        ));
        let DownloadUpdate::Completed { evicted, .. } = files.complete_download(second.id, 2, now)
        else {
            panic!("expected completion");
        };
        assert_eq!(evicted, vec![first.id]);
        assert_eq!(files.claim_artifact(first.id), ArtifactClaim::Gone);
        assert!(matches!(
            files.claim_artifact(second.id),
            ArtifactClaim::Claimed(_)
        ));
    }

    #[test]
    fn pages_and_restarts_do_not_revive_an_artifact() {
        let now = Instant::now();
        let mut first = Files::new(PageId::new(1), DocumentId::new(1), limits());
        let view = started(first.start_download("a.bin", Some(1), now));
        first.complete_download(view.id, 1, now);
        let mut second = Files::new(PageId::new(2), DocumentId::new(1), limits());
        assert_eq!(second.claim_artifact(view.id), ArtifactClaim::WrongPage);
        let mut restarted = Files::new(PageId::new(1), DocumentId::new(2), limits());
        assert_eq!(restarted.claim_artifact(view.id), ArtifactClaim::Gone);
    }

    #[test]
    fn a_completed_artifact_survives_close_until_it_is_taken() {
        let now = Instant::now();
        let mut files = page();
        let view = started(files.start_download("keep.bin", Some(1), now));
        files.complete_download(view.id, 1, now);
        files.page_closed();
        assert!(matches!(
            files.claim_artifact(view.id),
            ArtifactClaim::Claimed(_)
        ));
        let other = started(
            Files::new(PageId::new(1), DocumentId::new(1), limits()).start_download(
                "other.bin",
                Some(1),
                now,
            ),
        );
        assert_eq!(other.name, "other.bin");
        assert!(files.take_artifacts().is_empty());
    }

    #[test]
    fn names_accept_and_origins_are_sanitized_and_bounded() {
        let now = Instant::now();
        let mut files = page();
        let handle = FileHandle::new(
            9,
            "C:\\Users\\me\\..\\secret.txt",
            1,
            Some("text/plain; charset=utf-8"),
        );
        assert_eq!(handle.name(), "secret.txt");
        assert_eq!(handle.mime(), Some("text/plain"));
        let view = opened(files.open_chooser(
            ChooserOwner::Person,
            ChooserMode::Files,
            Some("https://alice:pw@example.com/a/b?q=secret#frag"),
            ".csv\n<script>",
            now,
        ));
        assert_eq!(view.origin.as_deref(), Some("https://example.com"));
        assert!(!view.accept.contains('\n'));
        assert_eq!(view.accept, ".csv <script>");
    }

    #[test]
    fn an_empty_selection_cancels_and_does_not_consume_a_file() {
        let now = Instant::now();
        let mut files = page();
        let view =
            opened(files.open_chooser(ChooserOwner::Person, ChooserMode::Files, None, "", now));
        assert_eq!(
            files.answer_chooser(view.id, vec![], now),
            ChooserAnswer::Cancelled {
                id: view.id,
                cause: CancelCause::User,
            }
        );
        assert_eq!(
            files.answer_chooser(view.id, vec![file(1, "a.txt", 1)], now),
            ChooserAnswer::Rejected(ChooserReject::AlreadyAnswered)
        );
    }

    #[test]
    fn download_progress_after_a_document_change_still_finishes() {
        let now = Instant::now();
        let mut files = page();
        let view = started(files.start_download("long.bin", Some(4), now));
        files.document_changed();
        assert!(matches!(
            files.progress_download(view.id, 4, Some(4), now),
            DownloadUpdate::Progress(_)
        ));
        assert!(matches!(
            files.complete_download(view.id, 4, now),
            DownloadUpdate::Completed { .. }
        ));
    }
}

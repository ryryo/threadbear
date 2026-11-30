// W06's app-owned host for an embedded Browser page's file picker and
// downloads. This is the GPUI half; `desktop/web` already owns the CEF
// callback lifetime and the page/document/serial state. The parent supplies
// this host only through `PanelPage::open_with_file_host`, and only for its
// own Browser page.
//
// Ownership contract:
//
// - One host is bound to one exact conversation, tab, Browser request and
//   page, with a deadline. It is not a global registry and cannot answer for
//   another page even when a document or chooser serial repeats.
// - CEF enters `on_file_dialog` before any chooser serial exists, so an
//   upload starts with a short-lived capability armed by a typed, parent-owned
//   Browser operation. `take_agent_file_offer` consumes it before `Files`
//   mints the offer; no descriptor, path or selection is involved. The exact
//   offer identity, including its document, is recorded when CEF creates it,
//   and only that identity can then receive a one-use descriptor grant
//   (page, document, chooser serial, caller lane and opaque handle) mapped to
//   an already-open `std::fs::File` the app's user chose. The host never
//   accepts a path, never opens a path, and never joins the display name.
//   `private_file::snapshot` copies from the held descriptor into the app's
//   private media root only after that grant, and the grant is removed on
//   first use.
// - A download first gets an exact permit from `approve_download` (after the
//   app's existing scheme/origin/link gate). `allow_download` only consumes an
//   exact URL-and-method permit for this page; a URL alone is never enough.
//   CEF's `can_download` has no future `DownloadItem` id or byte total, so the
//   permit is settled there and bound to the actual id/document/total at
//   `download_partial`; a duplicate same-URL activation is refused while its
//   item is live. The completed file must still be that inode, of the
//   expected byte count, before `verify_download` succeeds. `publish_download`
//   finalizes it once, no-replace, under a name the host minted; failure and
//   cancellation remove only the exact inode this host created.
// - An app-owned transfer that did not arrive through CEF's download callbacks
//   uses the same private folders and finished records through
//   `register_owned_download`: it checks the staged inode, length and active
//   MIME again, then finalizes it no-replace.
//
// Nothing here draws UI, selects files, opens a path, reads a credential,
// clipboard, package or arbitrary protected file, or returns a path through
// the Browser tool/API. `upload_path` and `download_partial` return paths only
// because CEF's native callbacks take one; the Browser result surfaces use
// `DownloadView`, `TransferFailure`, `PublishOutcome` and `FinishedView`, none
// of which carry a path or handle. Human native file selection is untouched:
// the offer capability is agent-only, and the person's chooser never consults
// this host.
//
// This module is Mac-only because `threadbear_web` exports the seam only
// there. It reuses `private_file` for every filesystem primitive and keeps no
// second store.
#![cfg(target_os = "macos")]
#![allow(
    dead_code,
    reason = "the parent wires the host into web_panels.rs; its own tests exercise every refusal"
)]

use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};
use threadbear_core::private_file::{self, FileStamp};
use threadbear_web::{
    ArtifactView, ChooserId, ChooserOwner, DocumentId, DownloadId, DownloadTerminal, DownloadView,
    FileAttachmentHost, FileGrantKey, FileHandle, Limits, NativeChooserMode, OwnedDownloadArtifact,
    PageId, TransferFailure,
};

/// The largest amount of text any identifier copied into this host may hold.
const MAX_ID_CHARS: usize = 256;
/// The largest URL or request method CEF hands to `allow_download`.
const MAX_URL_CHARS: usize = 4096;
const MAX_METHOD_CHARS: usize = 32;
/// Pending grants and consumed-but-not-started permits, independent of the
/// page's own `Limits`, so a confused caller cannot grow these without bound.
const MAX_PENDING_GRANTS: usize = 64;
/// CEF calls `can_download` then `on_before_download`; only one permit may be
/// waiting for that callback. A second would have no URL to bind it at the
/// later callback, so it is refused rather than guessed.
const MAX_READY_DOWNLOADS: usize = 1;
/// How long a consumed permit waits for `download_partial`. CEF calls
/// `allow_download` and `on_before_download` back to back; this only bounds a
/// broken caller.
const DOWNLOAD_PENDING: Duration = Duration::from_secs(30);
/// Final names for app-owned transfers are minted process-wide, not per host.
/// A caller may keep one host per request; two hosts under the same media
/// root must never choose the same final path or the same visible job number.
static NEXT_OWNED_FILE: AtomicU64 = AtomicU64::new(1);

fn next_owned_file() -> u64 {
    NEXT_OWNED_FILE.fetch_add(1, Ordering::Relaxed).max(1)
}

/// Why a host call acted on nothing. The words are static and never include a
/// path, URL, display name or handle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    WrongPage,
    WrongDocument,
    WrongLane,
    UnknownRequest,
    Expired,
    NotRegular,
    Changed,
    TooLarge,
    TooMany,
    NotApproved,
    UnknownJob,
    WrongVersion,
    AlreadyFinished,
    Unsupported,
    Unavailable,
}

impl Refusal {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::WrongPage => "the file request belongs to another page",
            Self::WrongDocument => "the page changed since the file request",
            Self::WrongLane => "the file request did not come from the approved lane",
            Self::UnknownRequest => "the file request is not open",
            Self::Expired => "the file permission expired",
            Self::NotRegular => "only an ordinary opened file may be used",
            Self::Changed => "the file changed since it was approved",
            Self::TooLarge => "the file is over the size limit",
            Self::TooMany => "too many files are waiting",
            Self::NotApproved => "no approved download matches that request",
            Self::UnknownJob => "that download is not pending",
            Self::WrongVersion => "that download is not this version",
            Self::AlreadyFinished => "that download already finished",
            Self::Unsupported => "the download is not a supported file",
            Self::Unavailable => "the private media store is unavailable",
        }
    }
}

impl std::fmt::Display for Refusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Who one host belongs to. None of these strings is turned into a path; the
/// page is the identity CEF's own `PageId`/`DocumentId` use.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Owner {
    conversation: String,
    tab: String,
    request: String,
    page: PageId,
    deadline: Instant,
    origin: Option<String>,
}

impl Owner {
    pub(crate) fn new(
        conversation: &str,
        tab: &str,
        request: &str,
        page: PageId,
        deadline: Instant,
    ) -> Result<Self, Refusal> {
        Ok(Self {
            conversation: bounded_text(conversation, MAX_ID_CHARS)
                .ok_or(Refusal::UnknownRequest)?,
            tab: bounded_text(tab, MAX_ID_CHARS).ok_or(Refusal::UnknownRequest)?,
            request: bounded_text(request, MAX_ID_CHARS).ok_or(Refusal::UnknownRequest)?,
            page,
            deadline,
            origin: None,
        })
    }

    /// The app-known origin for the chooser. This is never derived from a
    /// URL; absent unless the parent supplies one it already trusts.
    pub(crate) fn with_origin(mut self, origin: Option<&str>) -> Self {
        self.origin = origin.and_then(|origin| bounded_text(origin, 2048));
        self
    }

    pub(crate) fn conversation(&self) -> &str {
        &self.conversation
    }

    pub(crate) fn tab(&self) -> &str {
        &self.tab
    }

    pub(crate) fn request(&self) -> &str {
        &self.request
    }

    pub(crate) const fn page(&self) -> PageId {
        self.page
    }

    fn current(&self, now: Instant) -> bool {
        now < self.deadline
    }
}

/// The exact page/document/chooser-serial identity, kept apart from CEF's
/// private `ChooserId` so the host's own tests can exercise a real state
/// machine without a second constructor in the web crate.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct ChooserKey {
    page: PageId,
    document: DocumentId,
    serial: u64,
}

impl ChooserKey {
    fn from_chooser(chooser: ChooserId) -> Self {
        Self {
            page: chooser.page(),
            document: chooser.document(),
            serial: chooser.serial(),
        }
    }
}

/// A one-use upload grant, derived from `FileGrantKey` at the seam. Owner is
/// kept so the host can insist on the agent lane even after a key is stored.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct GrantKey {
    chooser: ChooserKey,
    owner: ChooserOwner,
    file: u64,
}

impl GrantKey {
    fn from_file_grant(grant: FileGrantKey) -> Self {
        Self {
            chooser: ChooserKey::from_chooser(grant.chooser()),
            owner: grant.owner(),
            file: grant.file(),
        }
    }
}

/// A download's page/document/serial identity, kept apart from CEF's private
/// `DownloadId` for the same reason as `ChooserKey`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
struct DownloadKey {
    page: PageId,
    document: DocumentId,
    serial: u64,
}

impl DownloadKey {
    fn from_download(id: DownloadId) -> Self {
        Self {
            page: id.page(),
            document: id.document(),
            serial: id.serial(),
        }
    }
}

/// One already-opened file the app's user approved for this exact chooser.
pub(crate) struct InputRequest {
    chooser: ChooserKey,
    document: DocumentId,
    handle: FileHandle,
    opened: File,
    deadline: Instant,
}

impl InputRequest {
    /// `opened` must be the app's own descriptor from the person's native
    /// selection. No path is accepted.
    pub(crate) fn new(
        chooser: ChooserId,
        document: DocumentId,
        handle: FileHandle,
        opened: File,
        deadline: Instant,
    ) -> Self {
        Self {
            chooser: ChooserKey::from_chooser(chooser),
            document,
            handle,
            opened,
            deadline,
        }
    }

    #[cfg(test)]
    fn from_parts(
        page: PageId,
        document: DocumentId,
        serial: u64,
        handle: FileHandle,
        opened: File,
        deadline: Instant,
    ) -> Self {
        Self {
            chooser: ChooserKey {
                page,
                document,
                serial,
            },
            document,
            handle,
            opened,
            deadline,
        }
    }
}

/// One download the app approved after its existing gate. The URL and method
/// are matched exactly at `allow_download`; neither alone is enough.
pub(crate) struct DownloadRequest {
    document: DocumentId,
    url: String,
    method: Option<String>,
    expected_bytes: Option<u64>,
    deadline: Instant,
}

impl DownloadRequest {
    pub(crate) fn new(
        document: DocumentId,
        url: &str,
        method: Option<&str>,
        expected_bytes: Option<u64>,
        deadline: Instant,
    ) -> Result<Self, Refusal> {
        Ok(Self {
            document,
            url: bounded_text(url, MAX_URL_CHARS).ok_or(Refusal::NotApproved)?,
            method: match method {
                Some(method) => {
                    Some(bounded_text(method, MAX_METHOD_CHARS).ok_or(Refusal::NotApproved)?)
                }
                None => None,
            },
            expected_bytes,
            deadline,
        })
    }
}

/// The app's opaque receipt for one approved download. `job` and `version`
/// are recognised only by the host that minted them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct DownloadTicket {
    job: u64,
    version: u64,
}

impl DownloadTicket {
    pub(crate) const fn new(job: u64, version: u64) -> Self {
        Self { job, version }
    }

    pub(crate) const fn job(self) -> u64 {
        self.job
    }

    pub(crate) const fn version(self) -> u64 {
        self.version
    }
}

/// What a terminal call did. It never carries a path.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PublishOutcome {
    Published,
    Removed,
    Refused,
}

/// A pathless view of one finished download, safe for the app to show or
/// serialize. The bytes and final path stay in the host's own record.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct FinishedView {
    /// The opaque job number this host minted, never a path or handle.
    pub job: u64,
    pub name: String,
    pub bytes: u64,
}

/// The app-internal receipt for a finished download. The path accessor is
/// crate-only and must never be put on a Browser tool result or the wire.
pub(crate) struct FinishedDownload {
    view: FinishedView,
    path: PathBuf,
    stamp: FileStamp,
    ticket: DownloadTicket,
}

impl FinishedDownload {
    pub(crate) fn view(&self) -> FinishedView {
        self.view.clone()
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    pub(crate) fn stamp(&self) -> FileStamp {
        self.stamp
    }

    pub(crate) fn ticket(&self) -> DownloadTicket {
        self.ticket
    }
}

struct InputGrant {
    handle: FileHandle,
    opened: Option<File>,
    stamp: FileStamp,
    deadline: Instant,
}

struct PendingOffer {
    document: DocumentId,
    mode: NativeChooserMode,
    deadline: Instant,
}

struct ApprovedDownload {
    ticket: DownloadTicket,
    document: DocumentId,
    url: String,
    method: Option<String>,
    expected: Option<u64>,
    deadline: Instant,
}

struct ConsumedDownload {
    ticket: DownloadTicket,
    document: DocumentId,
    url: String,
    expected: Option<u64>,
    consumed_at: Instant,
}

#[derive(Clone)]
struct DownloadJob {
    ticket: DownloadTicket,
    document: DocumentId,
    expected: Option<u64>,
    bytes: u64,
    name: String,
    url: String,
    path: PathBuf,
    stamp: FileStamp,
    deadline: Instant,
    verified: bool,
    cleaned: bool,
}

struct Published {
    view: FinishedView,
    ticket: DownloadTicket,
    path: PathBuf,
    stamp: FileStamp,
}

#[derive(Default)]
struct State {
    inputs: HashMap<GrantKey, InputGrant>,
    staged_by_chooser: HashMap<ChooserKey, Vec<PathBuf>>,
    /// The one capability an app-owned Browser operation armed. It is
    /// consumed before CEF mints an offer, so no grant is needed yet.
    offer: Option<PendingOffer>,
    /// Offers this host admitted, by exact page/document/serial. A descriptor
    /// grant must name one of these.
    admitted: HashMap<ChooserKey, Instant>,
    approvals: VecDeque<ApprovedDownload>,
    ready: VecDeque<ConsumedDownload>,
    jobs: HashMap<DownloadKey, DownloadJob>,
    published: HashMap<DownloadKey, Published>,
    finished: VecDeque<DownloadKey>,
    /// One live activation per exact URL, so a repeated can_download cannot
    /// turn two permits or the same URL into overlapping items.
    active_urls: HashMap<String, Instant>,
    closed: bool,
    next_job: u64,
    next_version: u64,
    next_mint: u64,
}

impl State {
    fn is_finished(&self, key: DownloadKey) -> bool {
        self.finished.contains(&key)
    }

    fn remember_finished(&mut self, key: DownloadKey, cap: usize) {
        if self.is_finished(key) {
            return;
        }
        self.finished.push_back(key);
        while self.finished.len() > cap.max(1) {
            self.finished.pop_front();
        }
    }

    fn purge(&mut self, now: Instant) {
        if self
            .offer
            .as_ref()
            .is_some_and(|offer| now >= offer.deadline)
        {
            self.offer = None;
        }
        self.admitted.retain(|_, deadline| now < *deadline);
        self.inputs.retain(|_, grant| now < grant.deadline);
        self.approvals.retain(|approval| now < approval.deadline);
        self.ready
            .retain(|ready| now.saturating_duration_since(ready.consumed_at) < DOWNLOAD_PENDING);
        self.active_urls.retain(|_, deadline| now < *deadline);
    }

    /// Removes the partial only while the path still names the file this job
    /// made. Called at most once per job (`cleaned`), so a second terminal
    /// cannot delete a replacement.
    fn cleanup(&mut self, key: DownloadKey) {
        let Some(job) = self.jobs.get_mut(&key) else {
            return;
        };
        if job.cleaned {
            return;
        }
        let _ = private_file::remove_if_same(&job.path, job.stamp);
        job.cleaned = true;
    }

    fn discard_staged(&mut self, chooser: ChooserKey) {
        if let Some(dirs) = self.staged_by_chooser.remove(&chooser) {
            for dir in dirs {
                let _ = std::fs::remove_dir_all(dir);
            }
        }
    }

    /// Cancels every permission tied to one chooser. Staged copies already
    /// handed to CEF are removed only by the caller's explicit cancellation,
    /// never by an ordinary answer.
    fn drop_chooser(&mut self, chooser: ChooserKey, staged: bool) {
        self.admitted.remove(&chooser);
        self.inputs.retain(|key, _| key.chooser != chooser);
        if staged {
            self.discard_staged(chooser);
        }
    }

    fn drop_pending_permissions(&mut self, now: Instant, document: Option<DocumentId>) {
        self.purge(now);
        self.offer = None;
        self.admitted
            .retain(|key, _| document.is_none_or(|document| key.document == document));
        self.inputs
            .retain(|key, _| document.is_none_or(|document| key.chooser.document == document));
        self.approvals
            .retain(|approval| document.is_none_or(|document| approval.document == document));
        self.ready
            .retain(|ready| document.is_none_or(|document| ready.document == document));
        if document.is_none() {
            let choosers: Vec<_> = self.staged_by_chooser.keys().copied().collect();
            for chooser in choosers {
                self.discard_staged(chooser);
            }
            self.active_urls.clear();
        } else {
            let live: HashSet<String> = self.jobs.values().map(|job| job.url.clone()).collect();
            self.active_urls.retain(|url, _| live.contains(url));
        }
    }

    fn forget(&mut self, key: DownloadKey, cap: usize) {
        self.jobs.remove(&key);
        self.remember_finished(key, cap);
    }
}

enum TerminalKind {
    Completed {
        bytes: u64,
        evicted: Vec<DownloadKey>,
    },
    Failed,
    Cancelled,
    Dropped,
}

/// The page's app-owned host. One instance per Browser page/request.
pub(crate) struct BrowserFileHost {
    owner: Owner,
    limits: Limits,
    uploads: PathBuf,
    partials: PathBuf,
    downloads: PathBuf,
    state: Mutex<State>,
}

impl BrowserFileHost {
    /// `root` must be an absolute, existing app-owned folder this user owns
    /// and others cannot write to. All partials, upload snapshots and final
    /// downloads are made beneath it, each in a folder of this user's own.
    pub(crate) fn new(root: &Path, owner: Owner, limits: Limits) -> std::io::Result<Self> {
        if !root.is_absolute() || root.as_os_str().is_empty() {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "the private media root must be absolute",
            ));
        }
        private_file::dir(root)?;
        private_file::private_dir(root)?;
        let base = root.join("browser-file-host");
        private_file::dir(&base)?;
        private_file::private_dir(&base)?;
        let uploads = base.join("uploads");
        let partials = base.join("partials");
        let downloads = base.join("downloads");
        for folder in [&uploads, &partials, &downloads] {
            private_file::dir(folder)?;
            private_file::private_dir(folder)?;
        }
        Ok(Self {
            owner,
            limits,
            uploads,
            partials,
            downloads,
            state: Mutex::new(State::default()),
        })
    }

    pub(crate) fn owner(&self) -> &Owner {
        &self.owner
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Arms the short-lived capability a typed, parent-owned Browser operation
    /// consumes before CEF's file dialog. It carries only an expected document
    /// and mode; it cannot select a file, show a picker or copy anything. A
    /// second arm replaces the first, so only one offer can be made.
    #[cfg(test)]
    fn arm_agent_file_offer(
        &self,
        document: DocumentId,
        mode: NativeChooserMode,
        deadline: Instant,
    ) -> Result<(), Refusal> {
        if !matches!(
            mode,
            NativeChooserMode::Open | NativeChooserMode::OpenMultiple
        ) {
            return Err(Refusal::NotApproved);
        }
        let now = Instant::now();
        if !self.owner.current(now) || now >= deadline {
            return Err(Refusal::Expired);
        }
        let mut state = self.lock();
        if state.closed {
            return Err(Refusal::Unavailable);
        }
        state.purge(now);
        // A new typed operation supersedes any earlier offer. No descriptor
        // grant, copied upload or admitted identity from it survives.
        let old: Vec<_> = state.admitted.keys().copied().collect();
        for chooser in old {
            state.drop_chooser(chooser, true);
        }
        state.offer = Some(PendingOffer {
            document,
            mode,
            deadline,
        });
        Ok(())
    }

    /// Drops an armed capability when the typed operation could not send its
    /// native click. It never touches an already admitted offer or a grant.
    #[cfg(test)]
    fn disarm_agent_file_offer(&self) {
        self.lock().offer = None;
    }

    /// Consumes the armed capability. `None` means no offer may be admitted;
    /// the caller cancels CEF's callback rather than showing a picker.
    fn take_offer_key(&self, mode: NativeChooserMode) -> Option<DocumentId> {
        if !matches!(
            mode,
            NativeChooserMode::Open | NativeChooserMode::OpenMultiple
        ) {
            return None;
        }
        let now = Instant::now();
        if !self.owner.current(now) {
            return None;
        }
        let mut state = self.lock();
        if state.closed {
            return None;
        }
        state.purge(now);
        let offer = state.offer.take()?;
        (offer.mode == mode && now < offer.deadline).then_some(offer.document)
    }

    /// Records the exact offer `Files` minted after consuming the capability.
    /// Only this identity can accept a descriptor grant.
    fn note_offer_key(&self, chooser: ChooserKey) {
        if chooser.page != self.owner.page {
            return;
        }
        let now = Instant::now();
        let mut state = self.lock();
        if state.closed {
            return;
        }
        state.purge(now);
        let deadline = now.checked_add(self.limits.chooser_ttl).unwrap_or(now);
        // Exactly the newest admitted offer identity is a permission.
        state.admitted.clear();
        state.admitted.insert(chooser, deadline);
    }

    fn answer_offer_key(&self, chooser: ChooserKey) {
        // The answer settles the identity, but the descriptor grants the app
        // supplied for this chooser must survive until `upload_path` copies
        // them. They remain one-use and are removed then.
        self.lock().admitted.remove(&chooser);
    }

    pub(crate) fn agent_file_offer_answered(&self, chooser: ChooserId) {
        if chooser.page() != self.owner.page {
            return;
        }
        self.answer_offer_key(ChooserKey::from_chooser(chooser));
    }

    pub(crate) fn agent_file_offer_cancelled(&self, chooser: ChooserId) {
        if chooser.page() != self.owner.page {
            return;
        }
        let mut state = self.lock();
        state.drop_chooser(ChooserKey::from_chooser(chooser), true);
    }

    /// A real main-frame document commit removes every pending capability,
    /// admitted offer and descriptor grant from the old document.
    pub(crate) fn document_changed(&self, document: DocumentId) {
        let now = Instant::now();
        self.lock().drop_pending_permissions(now, Some(document));
    }

    /// The page or renderer is gone. No pending file permission survives.
    pub(crate) fn close(&self) {
        let now = Instant::now();
        let mut state = self.lock();
        state.closed = true;
        state.drop_pending_permissions(now, None);
    }

    /// Records one user-approved descriptor for the exact offer. A path is
    /// never accepted; the descriptor is the whole supply.
    pub(crate) fn approve_input(&self, request: InputRequest) -> Result<(), Refusal> {
        let now = Instant::now();
        if !self.owner.current(now) || now >= request.deadline {
            return Err(Refusal::Expired);
        }
        if request.chooser.page != self.owner.page {
            return Err(Refusal::WrongPage);
        }
        if request.chooser.document != request.document {
            return Err(Refusal::WrongDocument);
        }
        if request.handle.bytes() > self.limits.max_file_bytes {
            return Err(Refusal::TooLarge);
        }
        let stamp = FileStamp::of(&request.opened).map_err(|_| Refusal::NotRegular)?;
        if stamp.len() != request.handle.bytes() {
            return Err(Refusal::Changed);
        }
        let key = GrantKey {
            chooser: request.chooser,
            owner: ChooserOwner::Agent,
            file: request.handle.id(),
        };
        let mut state = self.lock();
        if state.closed {
            return Err(Refusal::Unavailable);
        }
        state.purge(now);
        let Some(admitted_deadline) = state.admitted.get(&request.chooser).copied() else {
            return Err(Refusal::UnknownRequest);
        };
        if now >= admitted_deadline {
            state.admitted.remove(&request.chooser);
            return Err(Refusal::Expired);
        }
        if state.inputs.contains_key(&key) {
            return Err(Refusal::TooMany);
        }
        if state.inputs.len() >= MAX_PENDING_GRANTS {
            return Err(Refusal::TooMany);
        }
        let pending_bytes = state.inputs.values().fold(0u64, |total, grant| {
            total.saturating_add(grant.handle.bytes())
        });
        if pending_bytes.saturating_add(request.handle.bytes()) > self.limits.max_total_file_bytes {
            return Err(Refusal::TooLarge);
        }
        state.inputs.insert(
            key,
            InputGrant {
                handle: request.handle,
                opened: Some(request.opened),
                stamp,
                deadline: request.deadline,
            },
        );
        Ok(())
    }

    /// The app cancels a brokered chooser: the snapshots already made for it
    /// are this host's alone and go now. Never called after CEF accepted the
    /// list.
    pub(crate) fn discard_chooser(&self, chooser: ChooserId) {
        if chooser.page() != self.owner.page {
            return;
        }
        self.lock()
            .drop_chooser(ChooserKey::from_chooser(chooser), true);
    }

    fn discard_chooser_key(&self, chooser: ChooserKey) {
        if chooser.page == self.owner.page {
            self.lock().drop_chooser(chooser, true);
        }
    }

    /// Approves one exact download after the app's existing gate. The returned
    /// ticket is opaque; `withdraw_download` can take it back before it is
    /// consumed.
    pub(crate) fn approve_download(
        &self,
        request: DownloadRequest,
    ) -> Result<DownloadTicket, Refusal> {
        let now = Instant::now();
        if !self.owner.current(now) || now >= request.deadline {
            return Err(Refusal::Expired);
        }
        if request
            .expected_bytes
            .is_some_and(|bytes| bytes == 0 || bytes > self.limits.max_download_bytes)
        {
            return Err(Refusal::TooLarge);
        }
        let mut state = self.lock();
        if state.closed {
            return Err(Refusal::Unavailable);
        }
        state.purge(now);
        if self.limits.max_pending_downloads == 0
            || state.approvals.len() >= self.limits.max_pending_downloads
        {
            return Err(Refusal::TooMany);
        }
        state.next_job = state.next_job.wrapping_add(1).max(1);
        state.next_version = state.next_version.wrapping_add(1).max(1);
        let ticket = DownloadTicket::new(state.next_job, state.next_version);
        state.approvals.push_back(ApprovedDownload {
            ticket,
            document: request.document,
            url: request.url,
            method: request.method,
            expected: request.expected_bytes,
            deadline: request.deadline,
        });
        Ok(ticket)
    }

    /// Withdraws a permit that has not become a download. An unknown job or a
    /// different version is refused, so a stale approval cannot be reused.
    pub(crate) fn withdraw_download(&self, ticket: DownloadTicket) -> Result<(), Refusal> {
        let mut state = self.lock();
        if let Some(at) = state
            .approvals
            .iter()
            .position(|approval| approval.ticket.job == ticket.job)
        {
            if state.approvals[at].ticket.version != ticket.version {
                return Err(Refusal::WrongVersion);
            }
            state.approvals.remove(at);
            state.ready.retain(|ready| ready.ticket != ticket);
            return Ok(());
        }
        // A permit already consumed by `allow_download` but not yet turned
        // into a download can still be withdrawn by the same job and version.
        let Some(at) = state
            .ready
            .iter()
            .position(|ready| ready.ticket.job == ticket.job)
        else {
            return Err(Refusal::UnknownJob);
        };
        if state.ready[at].ticket.version != ticket.version {
            return Err(Refusal::WrongVersion);
        }
        state.ready.remove(at);
        Ok(())
    }

    /// Terminal verification and publication, pathless so the parent and its
    /// tests can see the refusal without a path. `publish_download` calls it.
    pub(crate) fn publish(&self, terminal: &DownloadTerminal) -> PublishOutcome {
        let (id, kind) = terminal_parts(terminal);
        self.publish_key(DownloadKey::from_download(id), kind)
    }

    fn publish_key(&self, key: DownloadKey, terminal: TerminalKind) -> PublishOutcome {
        if key.page != self.owner.page {
            return PublishOutcome::Refused;
        }
        let now = Instant::now();
        let mut state = self.lock();
        if state.closed {
            return PublishOutcome::Refused;
        }
        let Some(job) = state.jobs.get(&key).cloned() else {
            return PublishOutcome::Refused;
        };
        if job.document != key.document {
            return PublishOutcome::Refused;
        }
        if state.is_finished(key) {
            return PublishOutcome::Refused;
        }
        state.active_urls.remove(&job.url);
        if now >= job.deadline {
            state.cleanup(key);
            state.forget(key, self.limits.max_finished_memory);
            return PublishOutcome::Refused;
        }
        match terminal {
            TerminalKind::Completed { bytes, evicted } => {
                if !job.verified
                    || bytes != job.bytes
                    || job.expected.is_some_and(|expected| expected != bytes)
                    || bytes > self.limits.max_download_bytes
                    || evicted.contains(&key)
                {
                    state.cleanup(key);
                    state.forget(key, self.limits.max_finished_memory);
                    return PublishOutcome::Refused;
                }
                // The same inode and the same bytes as `verify` accepted,
                // checked again before the final name exists.
                let Ok(opened) = private_file::open_private(&job.path) else {
                    state.cleanup(key);
                    state.forget(key, self.limits.max_finished_memory);
                    return PublishOutcome::Refused;
                };
                let Ok(now_stamp) = FileStamp::of(&opened) else {
                    state.cleanup(key);
                    state.forget(key, self.limits.max_finished_memory);
                    return PublishOutcome::Refused;
                };
                if !now_stamp.same_file(&job.stamp)
                    || now_stamp.len() != job.bytes
                    || now_stamp.len() > self.limits.max_download_bytes
                {
                    state.cleanup(key);
                    state.forget(key, self.limits.max_finished_memory);
                    return PublishOutcome::Refused;
                }
                let seq = next_mint(&mut state);
                let final_path = self.downloads.join(format!(
                    "{:x}-{:x}-{seq:x}.download",
                    job.ticket.job, job.ticket.version
                ));
                if private_file::finalize_no_replace(&job.path, &final_path).is_err() {
                    state.cleanup(key);
                    state.forget(key, self.limits.max_finished_memory);
                    return PublishOutcome::Refused;
                }
                let final_stamp = match FileStamp::of_path(&final_path) {
                    Ok(stamp)
                        if stamp.same_file(&job.stamp)
                            && stamp.len() == job.bytes
                            && stamp.len() <= self.limits.max_download_bytes =>
                    {
                        stamp
                    }
                    _ => {
                        let _ = private_file::remove_if_same(&final_path, now_stamp);
                        state.forget(key, self.limits.max_finished_memory);
                        return PublishOutcome::Refused;
                    }
                };
                state.jobs.remove(&key);
                state.published.insert(
                    key,
                    Published {
                        view: FinishedView {
                            job: job.ticket.job,
                            name: job.name.clone(),
                            bytes: job.bytes,
                        },
                        ticket: job.ticket,
                        path: final_path,
                        stamp: final_stamp,
                    },
                );
                state.remember_finished(key, self.limits.max_finished_memory);
                for old in evicted {
                    if let Some(published) = state.published.remove(&old) {
                        let _ = private_file::remove_if_same(&published.path, published.stamp);
                    }
                }
                PublishOutcome::Published
            }
            TerminalKind::Failed | TerminalKind::Cancelled | TerminalKind::Dropped => {
                state.cleanup(key);
                state.forget(key, self.limits.max_finished_memory);
                PublishOutcome::Removed
            }
        }
    }

    /// Registers one completed app-owned transfer in this same private
    /// store, under the same downloads folder and finished records as a CEF
    /// download. The adapter already required an attachment disposition, a
    /// non-active MIME, an exact known length and a 0600 staging file; this
    /// method checks that it is still that same inode and length, then
    /// finalizes it no-replace before it becomes visible.
    pub(crate) fn register_owned_download(
        &self,
        artifact: OwnedDownloadArtifact,
    ) -> Result<FinishedView, Refusal> {
        if artifact.page() != self.owner.page {
            return Err(Refusal::WrongPage);
        }
        if artifact.has_active_content() {
            return Err(Refusal::Unsupported);
        }
        let bytes = artifact.bytes();
        if bytes == 0 || bytes > self.limits.max_download_bytes {
            return Err(Refusal::TooLarge);
        }
        let name = bounded_text(artifact.name(), self.limits.max_download_name_chars)
            .unwrap_or_else(|| "download".to_owned());
        let Some((from, stamp)) = artifact.file() else {
            return Err(Refusal::Unavailable);
        };
        let now = Instant::now();
        let mut state = self.lock();
        if state.closed || !self.owner.current(now) {
            return Err(Refusal::Unavailable);
        }
        let Ok(opened) = private_file::open_private(from) else {
            return Err(Refusal::Unavailable);
        };
        let Ok(now_stamp) = FileStamp::of(&opened) else {
            return Err(Refusal::Unavailable);
        };
        if !now_stamp.same_file(&stamp) || now_stamp.len() != bytes {
            return Err(Refusal::Changed);
        }
        let ticket = DownloadTicket::new(next_owned_file(), 1);
        let seq = next_owned_file();
        let final_path = self.downloads.join(format!(
            "{:x}-{:x}-{seq:x}.download",
            ticket.job, ticket.version
        ));
        if private_file::finalize_no_replace(from, &final_path).is_err() {
            return Err(Refusal::Unavailable);
        }
        let final_stamp = match FileStamp::of_path(&final_path) {
            Ok(stamp) if stamp.same_file(&now_stamp) && stamp.len() == bytes => stamp,
            _ => {
                let _ = private_file::remove_if_same(&final_path, now_stamp);
                return Err(Refusal::Changed);
            }
        };
        let view = FinishedView {
            job: ticket.job,
            name,
            bytes,
        };
        let key = DownloadKey {
            page: artifact.page(),
            document: artifact.document(),
            serial: seq,
        };
        state.published.insert(
            key,
            Published {
                view: view.clone(),
                ticket,
                path: final_path,
                stamp: final_stamp,
            },
        );
        state.remember_finished(key, self.limits.max_finished_memory);
        Ok(view)
    }

    /// Takes exactly one finished record, leaving every other published item
    /// untouched. This is the one-item handoff for an explicit download save.
    pub(crate) fn take_finished_one(&self, job: u64) -> Option<FinishedDownload> {
        let mut state = self.lock();
        let key = state
            .published
            .iter()
            .find_map(|(key, record)| (record.view.job == job).then_some(*key))?;
        let published = state.published.remove(&key)?;
        Some(FinishedDownload {
            view: published.view,
            path: published.path,
            stamp: published.stamp,
            ticket: published.ticket,
        })
    }

    /// Takes the finished downloads the app has not collected. The records
    /// carry the only path; call `view` for anything that may be serialized.
    pub(crate) fn take_finished(&self) -> Vec<FinishedDownload> {
        let mut state = self.lock();
        let mut out = Vec::with_capacity(state.published.len());
        for (_, published) in state.published.drain() {
            out.push(FinishedDownload {
                view: published.view,
                path: published.path,
                stamp: published.stamp,
                ticket: published.ticket,
            });
        }
        out
    }

    fn upload(&self, key: GrantKey) -> Option<String> {
        if key.chooser.page != self.owner.page || key.owner != ChooserOwner::Agent {
            return None;
        }
        let now = Instant::now();
        if !self.owner.current(now) {
            return None;
        }
        let mut state = self.lock();
        if state.closed {
            return None;
        }
        state.purge(now);
        let grant = state.inputs.remove(&key)?;
        if now >= grant.deadline {
            return None;
        }
        let opened = grant.opened?;
        let Ok(stamp) = FileStamp::of(&opened) else {
            return None;
        };
        if !stamp.same_file(&grant.stamp)
            || stamp.len() != grant.handle.bytes()
            || stamp.len() > self.limits.max_file_bytes
        {
            return None;
        }
        let copied = private_file::snapshot(
            &opened,
            &self.uploads,
            grant.handle.name(),
            self.limits.max_file_bytes,
        )
        .ok()?;
        if !copied.starts_with(&self.uploads) {
            let _ = std::fs::remove_file(&copied);
            return None;
        }
        let Ok(checked) = FileStamp::of_path(&copied) else {
            let _ = std::fs::remove_file(&copied);
            return None;
        };
        if checked.len() != grant.handle.bytes() || checked.len() > self.limits.max_file_bytes {
            let _ = std::fs::remove_file(&copied);
            return None;
        }
        let folder = copied.parent()?.to_path_buf();
        let Some(path) = copied.to_str().map(str::to_owned) else {
            let _ = std::fs::remove_dir_all(&folder);
            return None;
        };
        state
            .staged_by_chooser
            .entry(key.chooser)
            .or_default()
            .push(folder);
        Some(path)
    }

    fn start_download(
        &self,
        key: DownloadKey,
        name: &str,
        expected: Option<u64>,
    ) -> Option<String> {
        if key.page != self.owner.page {
            return None;
        }
        let now = Instant::now();
        if !self.owner.current(now) {
            return None;
        }
        let mut state = self.lock();
        if state.closed || state.jobs.contains_key(&key) || state.is_finished(key) {
            return None;
        }
        if state.jobs.len() >= self.limits.max_pending_downloads.max(1) {
            return None;
        }
        let consumed = state.ready.pop_front()?;
        if consumed.document != key.document {
            state.active_urls.remove(&consumed.url);
            return None;
        }
        if expected.is_some_and(|bytes| bytes == 0 || bytes > self.limits.max_download_bytes) {
            state.active_urls.remove(&consumed.url);
            return None;
        }
        if consumed
            .expected
            .zip(expected)
            .is_some_and(|(approved, reported)| approved != reported)
        {
            state.active_urls.remove(&consumed.url);
            return None;
        }
        let expected = consumed.expected.or(expected);
        if expected.is_some_and(|bytes| bytes > self.limits.max_download_bytes) {
            state.active_urls.remove(&consumed.url);
            return None;
        }
        let seq = next_mint(&mut state);
        let path = self.partials.join(format!(
            "{:x}-{:x}-{seq:x}.partial",
            consumed.ticket.job, consumed.ticket.version
        ));
        let file = private_file::create_exclusive(&path).ok()?;
        let stamp = FileStamp::of(&file).ok()?;
        drop(file);
        let text = match path.to_str() {
            Some(text) => text.to_owned(),
            None => {
                let _ = private_file::remove_if_same(&path, stamp);
                return None;
            }
        };
        let deadline = now.checked_add(self.limits.download_ttl).unwrap_or(now);
        state.active_urls.insert(consumed.url.clone(), deadline);
        state.jobs.insert(
            key,
            DownloadJob {
                ticket: consumed.ticket,
                document: consumed.document,
                expected,
                bytes: 0,
                name: bounded_text(name, self.limits.max_download_name_chars)
                    .unwrap_or_else(|| "download".to_owned()),
                url: consumed.url,
                path,
                stamp,
                deadline,
                verified: false,
                cleaned: false,
            },
        );
        Some(text)
    }

    fn verify_key(&self, key: DownloadKey, bytes: u64) -> Result<(), Refusal> {
        if key.page != self.owner.page {
            return Err(Refusal::WrongPage);
        }
        let now = Instant::now();
        let mut state = self.lock();
        if state.closed {
            return Err(Refusal::Unavailable);
        }
        let Some(job) = state.jobs.get(&key).cloned() else {
            return Err(if state.is_finished(key) {
                Refusal::AlreadyFinished
            } else {
                Refusal::UnknownJob
            });
        };
        if job.document != key.document {
            return Err(Refusal::WrongDocument);
        }
        if now >= job.deadline {
            state.cleanup(key);
            return Err(Refusal::Expired);
        }
        if job.verified {
            return if job.bytes == bytes {
                Ok(())
            } else {
                Err(Refusal::Changed)
            };
        }
        if bytes > self.limits.max_download_bytes {
            state.cleanup(key);
            return Err(Refusal::TooLarge);
        }
        if job.expected.is_some_and(|expected| expected != bytes) {
            state.cleanup(key);
            return Err(Refusal::Changed);
        }
        let Ok(opened) = private_file::open_private(&job.path) else {
            state.cleanup(key);
            return Err(Refusal::Unavailable);
        };
        let Ok(stamp) = FileStamp::of(&opened) else {
            state.cleanup(key);
            return Err(Refusal::Unavailable);
        };
        if !stamp.same_file(&job.stamp) || stamp.len() != bytes {
            state.cleanup(key);
            return Err(Refusal::Changed);
        }
        if let Some(job) = state.jobs.get_mut(&key) {
            job.bytes = bytes;
            job.stamp = stamp;
            job.verified = true;
        }
        Ok(())
    }
}

/// Registers a completed app-owned transfer into this host's existing store.
/// The GPUI download session owns the host until its explicit save collects
/// exactly one finished record; the host owns the final path until then.
impl crate::browser_direct::download::Sink for BrowserFileHost {
    fn save(
        &self,
        artifact: OwnedDownloadArtifact,
    ) -> Result<crate::browser_direct::download::Saved, crate::browser_direct::download::Refusal>
    {
        let media_type = artifact.mime().to_owned();
        self.register_owned_download(artifact)
            .map(|view| crate::browser_direct::download::Saved {
                name: view.name,
                bytes: view.bytes,
                job: view.job,
                media_type,
            })
            .map_err(|_| crate::browser_direct::download::Refusal::Registration)
    }
}

fn terminal_parts(terminal: &DownloadTerminal) -> (DownloadId, TerminalKind) {
    match terminal {
        DownloadTerminal::Completed { artifact, evicted } => (
            artifact.id(),
            TerminalKind::Completed {
                bytes: artifact.bytes(),
                evicted: evicted
                    .iter()
                    .copied()
                    .map(DownloadKey::from_download)
                    .collect(),
            },
        ),
        DownloadTerminal::Failed { id, .. } => (*id, TerminalKind::Failed),
        DownloadTerminal::Cancelled { id, .. } => (*id, TerminalKind::Cancelled),
        DownloadTerminal::Dropped { id } => (*id, TerminalKind::Dropped),
    }
}

fn next_mint(state: &mut State) -> u64 {
    state.next_mint = state.next_mint.wrapping_add(1);
    state.next_mint
}

fn bounded_text(raw: &str, max_chars: usize) -> Option<String> {
    let text = raw.trim();
    if text.is_empty() || text.chars().count() > max_chars || text.chars().any(char::is_control) {
        return None;
    }
    Some(text.to_owned())
}

impl FileAttachmentHost for BrowserFileHost {
    fn limits(&self) -> Limits {
        self.limits
    }

    fn chooser_origin(&self, page: PageId) -> Option<String> {
        (page == self.owner.page)
            .then(|| self.owner.origin.clone())
            .flatten()
    }

    fn take_agent_file_offer(&self, page: PageId, mode: NativeChooserMode) -> Option<DocumentId> {
        (page == self.owner.page)
            .then(|| self.take_offer_key(mode))
            .flatten()
    }

    fn agent_file_offer_opened(&self, page: PageId, chooser: ChooserId) {
        if page == self.owner.page {
            self.note_offer_key(ChooserKey::from_chooser(chooser));
        }
    }

    fn agent_file_offer_answered(&self, page: PageId, chooser: ChooserId) {
        if page == self.owner.page {
            self.agent_file_offer_answered(chooser);
        }
    }

    fn agent_file_offer_cancelled(&self, page: PageId, chooser: ChooserId) {
        if page == self.owner.page {
            self.agent_file_offer_cancelled(chooser);
        }
    }

    fn agent_document_changed(&self, page: PageId, document: DocumentId) {
        if page == self.owner.page {
            self.document_changed(document);
        }
    }

    fn agent_host_closed(&self, page: PageId) {
        if page == self.owner.page {
            self.close();
        }
    }

    fn upload_path(&self, grant: FileGrantKey) -> Option<String> {
        self.upload(GrantKey::from_file_grant(grant))
    }

    fn allow_download(
        &self,
        page: PageId,
        url: Option<&str>,
        request_method: Option<&str>,
    ) -> bool {
        if page != self.owner.page {
            return false;
        }
        let now = Instant::now();
        if !self.owner.current(now) {
            return false;
        }
        let Some(url) = url.and_then(|url| bounded_text(url, MAX_URL_CHARS)) else {
            return false;
        };
        let method = match request_method {
            Some(method) => match bounded_text(method, MAX_METHOD_CHARS) {
                Some(method) => Some(method),
                None => return false,
            },
            None => None,
        };
        let mut state = self.lock();
        if state.closed {
            return false;
        }
        state.purge(now);
        if state.active_urls.contains_key(&url) {
            return false;
        }
        let Some(at) = state
            .approvals
            .iter()
            .position(|approval| approval.url == url && approval.method == method)
        else {
            return false;
        };
        let Some(approval) = state.approvals.remove(at) else {
            return false;
        };
        if state.ready.len() >= MAX_READY_DOWNLOADS {
            // No later callback property says which URL this would belong
            // to; refuse rather than guess or queue by arrival.
            return false;
        }
        state.active_urls.insert(
            url.clone(),
            now.checked_add(DOWNLOAD_PENDING).unwrap_or(now),
        );
        state.ready.push_back(ConsumedDownload {
            ticket: approval.ticket,
            document: approval.document,
            url,
            expected: approval.expected,
            consumed_at: now,
        });
        true
    }

    fn download_partial(&self, id: DownloadId, view: &DownloadView) -> Option<String> {
        self.start_download(
            DownloadKey::from_download(id),
            &view.name,
            view.expected_bytes,
        )
    }

    fn verify_download(&self, artifact: &ArtifactView) -> Result<(), TransferFailure> {
        self.verify_key(DownloadKey::from_download(artifact.id()), artifact.bytes())
            .map_err(|refusal| match refusal {
                Refusal::TooLarge => TransferFailure::TooLarge,
                Refusal::Unavailable => TransferFailure::Disk,
                _ => TransferFailure::Interrupted,
            })
    }

    fn publish_download(&self, terminal: &DownloadTerminal) {
        let _ = self.publish(terminal);
    }
}

#[allow(
    clippy::unwrap_used,
    clippy::expect_used,
    reason = "tests: a panic is the test's failure, with the line"
)]
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT: AtomicU64 = AtomicU64::new(1);

    struct Scratch {
        dir: PathBuf,
        _temp: tempfile::TempDir,
    }

    impl Scratch {
        fn new(name: &str) -> Self {
            let temp = tempfile::Builder::new()
                .prefix(&format!("tb-browser-file-host-{name}-"))
                .tempdir()
                .unwrap();
            let dir = temp.path().to_path_buf();
            Self { dir, _temp: temp }
        }

        fn path(&self) -> &Path {
            &self.dir
        }
    }

    fn limits() -> Limits {
        Limits {
            max_file_bytes: 32,
            max_total_file_bytes: 64,
            max_download_bytes: 32,
            max_pending_downloads: 4,
            max_finished_memory: 4,
            ..Limits::default()
        }
    }

    fn page() -> PageId {
        PageId::new(NEXT.fetch_add(1, Ordering::Relaxed))
    }

    fn owner(page: PageId) -> Owner {
        Owner::new(
            "thread-1",
            "tab-1",
            "request-1",
            page,
            Instant::now() + Duration::from_secs(60),
        )
        .unwrap()
    }

    fn host(root: &Path, page: PageId) -> BrowserFileHost {
        BrowserFileHost::new(root, owner(page), limits()).unwrap()
    }

    fn handle(id: u64, name: &str, bytes: u64) -> FileHandle {
        FileHandle::new(id, name, bytes, Some("text/plain"))
    }

    fn opened(root: &Path, name: &str, bytes: &[u8]) -> File {
        let path = root.join(name);
        std::fs::write(&path, bytes).unwrap();
        std::fs::File::open(path).unwrap()
    }

    fn chooser_key(page: PageId, document: u64, serial: u64) -> ChooserKey {
        ChooserKey {
            page,
            document: DocumentId::new(document),
            serial,
        }
    }

    fn grant_key(page: PageId, document: u64, serial: u64, file: u64) -> GrantKey {
        GrantKey {
            chooser: chooser_key(page, document, serial),
            owner: ChooserOwner::Agent,
            file,
        }
    }

    fn download_key(page: PageId, document: u64, serial: u64) -> DownloadKey {
        DownloadKey {
            page,
            document: DocumentId::new(document),
            serial,
        }
    }

    fn admit_offer(host: &BrowserFileHost, chooser: ChooserKey, mode: NativeChooserMode) {
        host.arm_agent_file_offer(
            chooser.document,
            mode,
            Instant::now() + Duration::from_secs(30),
        )
        .unwrap();
        assert_eq!(host.take_offer_key(mode), Some(chooser.document));
        host.note_offer_key(chooser);
    }

    fn approve_input(
        host: &BrowserFileHost,
        page: PageId,
        document: u64,
        serial: u64,
        file: FileHandle,
        opened: File,
    ) -> Result<(), Refusal> {
        admit_offer(
            host,
            chooser_key(page, document, serial),
            NativeChooserMode::Open,
        );
        host.approve_input(InputRequest::from_parts(
            page,
            DocumentId::new(document),
            serial,
            file,
            opened,
            Instant::now() + Duration::from_secs(30),
        ))
    }

    fn allow(host: &BrowserFileHost, page: PageId, url: &str) -> DownloadTicket {
        let ticket = host
            .approve_download(
                DownloadRequest::new(
                    DocumentId::new(1),
                    url,
                    Some("GET"),
                    Some(4),
                    Instant::now() + Duration::from_secs(30),
                )
                .unwrap(),
            )
            .unwrap();
        assert!(host.allow_download(page, Some(url), Some("GET")));
        ticket
    }

    fn completed(_key: DownloadKey, bytes: u64) -> TerminalKind {
        TerminalKind::Completed {
            bytes,
            evicted: Vec::new(),
        }
    }

    #[test]
    fn a_host_needs_an_absolute_private_root() {
        let scratch = Scratch::new("root");
        let page = page();
        assert!(BrowserFileHost::new(Path::new("relative"), owner(page), limits()).is_err());
        let shared = scratch.path().join("shared");
        std::fs::create_dir(&shared).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&shared, std::fs::Permissions::from_mode(0o777)).unwrap();
        }
        assert!(BrowserFileHost::new(&shared, owner(page), limits()).is_err());
        let private = scratch.path().join("private");
        std::fs::create_dir(&private).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(&private, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        let made = BrowserFileHost::new(&private, owner(page), limits()).unwrap();
        assert!(made.uploads.starts_with(&private));
        assert!(made.partials.starts_with(&private));
        assert!(made.downloads.starts_with(&private));
    }

    #[test]
    fn an_agent_offer_needs_an_armed_capability_not_a_descriptor_grant() {
        let scratch = Scratch::new("offer-capability");
        let page = page();
        let host = host(scratch.path(), page);
        let document = DocumentId::new(1);
        // CEF's first entry has no grant and no chooser serial yet.
        assert_eq!(
            host.take_agent_file_offer(page, NativeChooserMode::Open),
            None
        );
        assert_eq!(
            host.take_agent_file_offer(self::page(), NativeChooserMode::Open),
            None
        );
        host.arm_agent_file_offer(
            document,
            NativeChooserMode::Open,
            Instant::now() + Duration::from_secs(10),
        )
        .unwrap();
        // Another page cannot consume this page's capability.
        assert_eq!(
            host.take_agent_file_offer(self::page(), NativeChooserMode::Open),
            None
        );
        assert_eq!(
            host.take_agent_file_offer(page, NativeChooserMode::Open),
            Some(document)
        );
        // Exactly one offer.
        assert_eq!(
            host.take_agent_file_offer(page, NativeChooserMode::Open),
            None
        );
        host.arm_agent_file_offer(
            document,
            NativeChooserMode::OpenMultiple,
            Instant::now() + Duration::from_secs(10),
        )
        .unwrap();
        assert_eq!(
            host.take_agent_file_offer(page, NativeChooserMode::OpenMultiple),
            Some(document)
        );
        // An expired owner, or a save/folder mode, arms nothing.
        let expired = Owner::new(
            "thread-1",
            "tab-1",
            "request-1",
            page,
            Instant::now() - Duration::from_secs(1),
        )
        .unwrap();
        let closed = BrowserFileHost::new(scratch.path(), expired, limits()).unwrap();
        assert_eq!(
            closed.arm_agent_file_offer(
                document,
                NativeChooserMode::Open,
                Instant::now() + Duration::from_secs(10)
            ),
            Err(Refusal::Expired)
        );
        assert_eq!(
            host.arm_agent_file_offer(
                document,
                NativeChooserMode::Save,
                Instant::now() + Duration::from_secs(10)
            ),
            Err(Refusal::NotApproved)
        );
    }

    #[test]
    fn no_chooser_click_or_a_timeout_clears_the_armed_capability() {
        let scratch = Scratch::new("offer-no-click");
        let page = page();
        let host = host(scratch.path(), page);
        host.arm_agent_file_offer(
            DocumentId::new(1),
            NativeChooserMode::Open,
            Instant::now() + Duration::from_secs(10),
        )
        .unwrap();
        // The typed command's bounded wait found no chooser witness and
        // disarmed before any CEF offer existed.
        host.disarm_agent_file_offer();
        assert_eq!(
            host.take_agent_file_offer(page, NativeChooserMode::Open),
            None
        );
    }

    #[test]
    fn a_new_offer_replaces_the_stale_ui_identity() {
        let scratch = Scratch::new("offer-replaced");
        let page = page();
        let host = host(scratch.path(), page);
        let first = chooser_key(page, 1, 1);
        let second = chooser_key(page, 1, 2);
        admit_offer(&host, first, NativeChooserMode::Open);
        admit_offer(&host, second, NativeChooserMode::Open);
        let opened = opened(scratch.path(), "stale.bin", b"four");
        assert_eq!(
            host.approve_input(InputRequest::from_parts(
                page,
                first.document,
                first.serial,
                handle(1, "stale.bin", 4),
                opened,
                Instant::now() + Duration::from_secs(10),
            )),
            Err(Refusal::UnknownRequest)
        );
        assert!(host.upload(grant_key(page, 1, 1, 1)).is_none());
        // The newest identity is the only one which can be granted.
        let opened = self::opened(scratch.path(), "new.bin", b"four");
        assert_eq!(
            host.approve_input(InputRequest::from_parts(
                page,
                second.document,
                second.serial,
                handle(2, "new.bin", 4),
                opened,
                Instant::now() + Duration::from_secs(10),
            )),
            Ok(())
        );
        assert!(host.upload(grant_key(page, 1, 2, 2)).is_some());
    }

    #[test]
    fn a_wrong_document_or_expired_capability_cannot_admit_an_offer() {
        let scratch = Scratch::new("offer-document");
        let page = page();
        let host = host(scratch.path(), page);
        let chooser = chooser_key(page, 1, 1);
        host.arm_agent_file_offer(
            DocumentId::new(2),
            NativeChooserMode::Open,
            Instant::now() + Duration::from_secs(10),
        )
        .unwrap();
        // The adapter compares this with the page's current document and
        // cancels without noting an admitted offer.
        assert_eq!(
            host.take_agent_file_offer(page, NativeChooserMode::Open),
            Some(DocumentId::new(2))
        );
        let opened = opened(scratch.path(), "wrong-doc.bin", b"four");
        assert_eq!(
            host.approve_input(InputRequest::from_parts(
                page,
                chooser.document,
                chooser.serial,
                handle(1, "wrong-doc.bin", 4),
                opened,
                Instant::now() + Duration::from_secs(10),
            )),
            Err(Refusal::UnknownRequest)
        );
        // A capability that expires before CEF consumes it admits nothing.
        host.arm_agent_file_offer(
            chooser.document,
            NativeChooserMode::Open,
            Instant::now() + Duration::from_millis(5),
        )
        .unwrap();
        std::thread::sleep(Duration::from_millis(15));
        assert_eq!(
            host.take_agent_file_offer(page, NativeChooserMode::Open),
            None
        );
    }

    #[test]
    fn document_change_and_close_remove_pending_offer_permissions() {
        let scratch = Scratch::new("offer-lifecycle");
        let page = page();
        let host = host(scratch.path(), page);
        let chooser = chooser_key(page, 1, 1);
        admit_offer(&host, chooser, NativeChooserMode::Open);
        let opened = opened(scratch.path(), "pending.bin", b"four");
        assert_eq!(
            host.approve_input(InputRequest::from_parts(
                page,
                chooser.document,
                chooser.serial,
                handle(1, "pending.bin", 4),
                opened,
                Instant::now() + Duration::from_secs(10),
            )),
            Ok(())
        );
        host.document_changed(DocumentId::new(2));
        assert!(host.upload(grant_key(page, 1, 1, 1)).is_none());
        assert_eq!(
            host.take_agent_file_offer(page, NativeChooserMode::Open),
            None
        );

        let chooser = chooser_key(page, 2, 1);
        admit_offer(&host, chooser, NativeChooserMode::Open);
        let opened = self::opened(scratch.path(), "closed.bin", b"four");
        assert_eq!(
            host.approve_input(InputRequest::from_parts(
                page,
                chooser.document,
                chooser.serial,
                handle(2, "closed.bin", 4),
                opened,
                Instant::now() + Duration::from_secs(10),
            )),
            Ok(())
        );
        host.close();
        assert!(host.upload(grant_key(page, 2, 1, 2)).is_none());
        assert_eq!(
            host.arm_agent_file_offer(
                chooser.document,
                NativeChooserMode::Open,
                Instant::now() + Duration::from_secs(10)
            ),
            Err(Refusal::Unavailable)
        );
    }

    #[test]
    fn an_answered_offer_keeps_its_descriptor_grant_for_the_upload() {
        let scratch = Scratch::new("offer-answer");
        let page = page();
        let host = host(scratch.path(), page);
        let chooser = chooser_key(page, 1, 1);
        admit_offer(&host, chooser, NativeChooserMode::Open);
        let opened = self::opened(scratch.path(), "answered.bin", b"four");
        assert_eq!(
            host.approve_input(InputRequest::from_parts(
                page,
                chooser.document,
                chooser.serial,
                handle(1, "answered.bin", 4),
                opened,
                Instant::now() + Duration::from_secs(10),
            )),
            Ok(())
        );
        host.answer_offer_key(chooser);
        // A further descriptor for the settled identity is refused, but the
        // one supplied before the answer is still copied exactly once.
        assert_eq!(
            host.approve_input(InputRequest::from_parts(
                page,
                chooser.document,
                chooser.serial,
                handle(2, "late.bin", 4),
                self::opened(scratch.path(), "late.bin", b"four"),
                Instant::now() + Duration::from_secs(10),
            )),
            Err(Refusal::UnknownRequest)
        );
        assert!(host.upload(grant_key(page, 1, 1, 1)).is_some());
        assert!(host.upload(grant_key(page, 1, 1, 1)).is_none());
    }

    #[test]
    fn cancelling_an_offer_drops_its_admitted_identity_and_grant() {
        let scratch = Scratch::new("offer-cancel");
        let page = page();
        let host = host(scratch.path(), page);
        let chooser = chooser_key(page, 1, 1);
        admit_offer(&host, chooser, NativeChooserMode::Open);
        let opened = opened(scratch.path(), "cancel.bin", b"four");
        assert_eq!(
            host.approve_input(InputRequest::from_parts(
                page,
                chooser.document,
                chooser.serial,
                handle(1, "cancel.bin", 4),
                opened,
                Instant::now() + Duration::from_secs(10),
            )),
            Ok(())
        );
        host.discard_chooser_key(chooser);
        assert!(host.upload(grant_key(page, 1, 1, 1)).is_none());
        assert_eq!(
            host.approve_input(InputRequest::from_parts(
                page,
                chooser.document,
                chooser.serial,
                handle(2, "again.bin", 4),
                self::opened(scratch.path(), "again.bin", b"four"),
                Instant::now() + Duration::from_secs(10),
            )),
            Err(Refusal::UnknownRequest)
        );
    }

    #[test]
    fn an_upload_is_the_opened_files_bytes_and_only_once() {
        let scratch = Scratch::new("upload");
        let page = page();
        let host = host(scratch.path(), page);
        let path = scratch.path().join("original.bin");
        std::fs::write(&path, b"the checked bytes").unwrap();
        let opened = std::fs::File::open(&path).unwrap();
        approve_input(&host, page, 1, 9, handle(3, "original.bin", 17), opened).unwrap();
        // The name on disk is replaced after the descriptor was approved:
        // the snapshot still comes from the held descriptor.
        std::fs::rename(&path, scratch.path().join("aside.bin")).unwrap();
        std::fs::write(&path, b"different now").unwrap();
        let copied = host
            .upload(grant_key(page, 1, 9, 3))
            .expect("the approved descriptor is copied");
        assert!(Path::new(copied.as_str()).starts_with(&host.uploads));
        assert_eq!(std::fs::read(&copied).unwrap(), b"the checked bytes");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&copied).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode & 0o077, 0);
        }
        // One use, then a replay is refused.
        assert!(host.upload(grant_key(page, 1, 9, 3)).is_none());
        host.discard_chooser_key(chooser_key(page, 1, 9));
    }

    #[test]
    fn the_wrong_document_lane_or_page_is_refused() {
        let scratch = Scratch::new("input-refuse");
        let page = page();
        let host = host(scratch.path(), page);
        let opened = opened(scratch.path(), "one.bin", b"four");
        approve_input(&host, page, 1, 4, handle(1, "one.bin", 4), opened).unwrap();
        assert!(host.upload(grant_key(page, 2, 4, 1)).is_none());
        let person = GrantKey {
            owner: ChooserOwner::Person,
            ..grant_key(page, 1, 4, 1)
        };
        assert!(host.upload(person).is_none());
        let other = self::host(scratch.path(), self::page());
        assert!(other.upload(grant_key(page, 1, 4, 1)).is_none());
        // The exact key still works: a refused key doesn't consume it.
        assert!(host.upload(grant_key(page, 1, 4, 1)).is_some());
    }

    #[test]
    fn an_expired_or_oversized_input_is_never_granted() {
        let scratch = Scratch::new("input-expired");
        let page = page();
        let host = host(scratch.path(), page);
        let opened = opened(
            scratch.path(),
            "big.bin",
            b"012345678901234567890123456789012345",
        );
        let request = InputRequest::from_parts(
            page,
            DocumentId::new(1),
            1,
            handle(1, "big.bin", 36),
            opened,
            Instant::now() + Duration::from_secs(30),
        );
        assert_eq!(host.approve_input(request), Err(Refusal::TooLarge));
        let opened = self::opened(scratch.path(), "short.bin", b"four");
        let request = InputRequest::from_parts(
            page,
            DocumentId::new(1),
            2,
            handle(2, "short.bin", 4),
            opened,
            Instant::now() - Duration::from_secs(1),
        );
        assert_eq!(host.approve_input(request), Err(Refusal::Expired));
    }

    #[test]
    fn a_download_needs_an_exact_approved_url_and_method() {
        let scratch = Scratch::new("download-allow");
        let page = page();
        let host = host(scratch.path(), page);
        assert!(!host.allow_download(page, Some("https://example.test/a"), Some("GET")));
        let ticket = host
            .approve_download(
                DownloadRequest::new(
                    DocumentId::new(1),
                    "https://example.test/a",
                    Some("GET"),
                    Some(4),
                    Instant::now() + Duration::from_secs(30),
                )
                .unwrap(),
            )
            .unwrap();
        assert_eq!(ticket.job(), 1);
        assert_eq!(ticket.version(), 1);
        assert!(!host.allow_download(page, Some("https://example.test/other"), Some("GET")));
        assert!(!host.allow_download(page, Some("https://example.test/a"), Some("POST")));
        assert!(host.allow_download(page, Some("https://example.test/a"), Some("GET")));
        // The permit is one use; URL alone is never a standing permission.
        assert!(!host.allow_download(page, Some("https://example.test/a"), Some("GET")));
    }

    #[test]
    fn an_unknown_job_or_version_is_refused() {
        let scratch = Scratch::new("ticket");
        let page = page();
        let host = host(scratch.path(), page);
        let ticket = host
            .approve_download(
                DownloadRequest::new(
                    DocumentId::new(1),
                    "https://example.test/a",
                    Some("GET"),
                    Some(4),
                    Instant::now() + Duration::from_secs(30),
                )
                .unwrap(),
            )
            .unwrap();
        assert_eq!(
            host.withdraw_download(DownloadTicket::new(ticket.job(), ticket.version() + 1)),
            Err(Refusal::WrongVersion)
        );
        assert_eq!(
            host.withdraw_download(DownloadTicket::new(ticket.job() + 99, 1)),
            Err(Refusal::UnknownJob)
        );
        assert_eq!(host.withdraw_download(ticket), Ok(()));
        assert_eq!(host.withdraw_download(ticket), Err(Refusal::UnknownJob));
        assert!(!host.allow_download(page, Some("https://example.test/a"), Some("GET")));
    }

    #[test]
    fn a_same_url_cannot_activate_twice_before_its_item_ends() {
        let scratch = Scratch::new("download-duplicate");
        let page = page();
        let host = host(scratch.path(), page);
        let request = || {
            DownloadRequest::new(
                DocumentId::new(1),
                "https://example.test/one",
                Some("GET"),
                Some(4),
                Instant::now() + Duration::from_secs(30),
            )
            .unwrap()
        };
        let _first = host.approve_download(request()).unwrap();
        let _second = host.approve_download(request()).unwrap();
        assert!(host.allow_download(page, Some("https://example.test/one"), Some("GET")));
        // A second can_download for the same exact URL is refused while the
        // first activation is live, even though another permit exists.
        assert!(!host.allow_download(page, Some("https://example.test/one"), Some("GET")));
        let key = download_key(page, 1, 1);
        let partial = PathBuf::from(host.start_download(key, "one.bin", Some(4)).unwrap());
        std::fs::write(&partial, b"four").unwrap();
        // The same callback id cannot start a second partial.
        assert!(host.start_download(key, "one.bin", Some(4)).is_none());
        assert!(!host.allow_download(page, Some("https://example.test/one"), Some("GET")));
        // Terminal settlement releases the URL; the second permit can then
        // be activated by a genuinely later can_download.
        assert_eq!(
            host.publish_key(key, TerminalKind::Cancelled),
            PublishOutcome::Removed
        );
        assert!(host.allow_download(page, Some("https://example.test/one"), Some("GET")));
        assert!(!host.allow_download(page, Some("https://example.test/one"), Some("GET")));
    }

    #[test]
    fn a_download_is_privately_staged_checked_and_finalized_once() {
        let scratch = Scratch::new("download");
        let page = page();
        let host = host(scratch.path(), page);
        let _ticket = allow(&host, page, "https://example.test/file");
        let key = download_key(page, 1, 1);
        let partial = host
            .start_download(key, "page-name.bin", Some(4))
            .expect("a private partial");
        let partial = PathBuf::from(partial);
        assert!(partial.starts_with(&host.partials));
        assert!(partial.to_string_lossy().ends_with(".partial"));
        assert!(!partial.to_string_lossy().contains("page-name"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&partial).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        std::fs::write(&partial, b"four").unwrap();
        assert_eq!(host.verify_key(key, 4), Ok(()));
        assert_eq!(
            host.publish_key(key, completed(key, 4)),
            PublishOutcome::Published
        );
        assert!(!partial.exists());
        let finished = host.take_finished();
        assert_eq!(finished.len(), 1);
        assert_eq!(finished[0].view().name, "page-name.bin");
        assert_eq!(finished[0].view().bytes, 4);
        assert!(finished[0].path().starts_with(&host.downloads));
        assert_eq!(std::fs::read(finished[0].path()).unwrap(), b"four");
        assert!(host.take_finished().is_empty());
        // A second terminal for the same job is refused and changes nothing.
        assert_eq!(
            host.publish_key(key, completed(key, 4)),
            PublishOutcome::Refused
        );
    }

    #[test]
    fn an_unverified_download_is_never_published() {
        let scratch = Scratch::new("unverified");
        let page = page();
        let host = host(scratch.path(), page);
        let _ticket = allow(&host, page, "https://example.test/file");
        let key = download_key(page, 1, 1);
        let partial = PathBuf::from(host.start_download(key, "thing.bin", Some(4)).unwrap());
        std::fs::write(&partial, b"four").unwrap();
        assert_eq!(
            host.publish_key(key, completed(key, 4)),
            PublishOutcome::Refused
        );
        assert!(!partial.exists());
        assert_eq!(std::fs::read_dir(&host.downloads).unwrap().count(), 0);
        assert!(host.take_finished().is_empty());
    }

    #[test]
    fn a_wrong_expected_size_is_refused_and_the_partial_goes() {
        let scratch = Scratch::new("download-bytes");
        let page = page();
        let host = host(scratch.path(), page);
        let _ticket = allow(&host, page, "https://example.test/file");
        let key = download_key(page, 1, 1);
        let partial = PathBuf::from(host.start_download(key, "thing.bin", Some(4)).unwrap());
        std::fs::write(&partial, b"3").unwrap();
        assert_eq!(host.verify_key(key, 3), Err(Refusal::Changed));
        assert!(!partial.exists());
        assert_eq!(
            host.publish_key(key, TerminalKind::Failed),
            PublishOutcome::Removed
        );
        assert!(host.take_finished().is_empty());
    }

    #[test]
    fn a_download_over_the_limit_or_for_another_document_is_refused() {
        let scratch = Scratch::new("download-limits");
        let page = page();
        let host = host(scratch.path(), page);
        assert_eq!(
            host.approve_download(
                DownloadRequest::new(
                    DocumentId::new(1),
                    "https://example.test/file",
                    Some("GET"),
                    Some(33),
                    Instant::now() + Duration::from_secs(30),
                )
                .unwrap(),
            ),
            Err(Refusal::TooLarge)
        );
        let _ticket = allow(&host, page, "https://example.test/file");
        // The permit belongs to document 1; a same-page id for document 2 is
        // a refusal, not a start under the old approval.
        assert!(host
            .start_download(download_key(page, 2, 1), "thing.bin", Some(4))
            .is_none());
        let _ticket = allow(&host, page, "https://example.test/file");
        assert!(host
            .start_download(download_key(page, 1, 1), "thing.bin", Some(33))
            .is_none());
    }

    #[test]
    fn terminal_cleanup_removes_only_the_exact_inode_and_only_once() {
        let scratch = Scratch::new("cleanup");
        let page = page();
        let host = host(scratch.path(), page);
        let _ticket = allow(&host, page, "https://example.test/file");
        let key = download_key(page, 1, 1);
        let partial = PathBuf::from(host.start_download(key, "thing.bin", Some(4)).unwrap());
        std::fs::write(&partial, b"four").unwrap();
        // Swap in a different file before the terminal: the replacement is
        // not this job's and must survive.
        std::fs::rename(&partial, scratch.path().join("ours-aside")).unwrap();
        std::fs::write(&partial, b"fake").unwrap();
        assert_eq!(
            host.publish_key(key, TerminalKind::Cancelled),
            PublishOutcome::Removed
        );
        assert_eq!(std::fs::read(&partial).unwrap(), b"fake");
        assert_eq!(
            host.publish_key(key, TerminalKind::Cancelled),
            PublishOutcome::Refused
        );
        assert_eq!(std::fs::read(&partial).unwrap(), b"fake");
    }

    #[test]
    fn a_terminal_completion_must_match_the_verified_identity_and_never_replace() {
        let scratch = Scratch::new("complete-swap");
        let page = page();
        let host = host(scratch.path(), page);
        let _ticket = allow(&host, page, "https://example.test/file");
        let key = download_key(page, 1, 1);
        let partial = PathBuf::from(host.start_download(key, "thing.bin", Some(4)).unwrap());
        std::fs::write(&partial, b"four").unwrap();
        assert_eq!(host.verify_key(key, 4), Ok(()));
        // Verified, then the path is swapped for another file of the same
        // bytes: no final name is made and the replacement is left alone.
        std::fs::rename(&partial, scratch.path().join("verified-aside")).unwrap();
        std::fs::write(&partial, b"four").unwrap();
        assert_eq!(
            host.publish_key(key, completed(key, 4)),
            PublishOutcome::Refused
        );
        assert_eq!(std::fs::read_dir(&host.downloads).unwrap().count(), 0);
        assert_eq!(std::fs::read(&partial).unwrap(), b"four");
        assert!(host.take_finished().is_empty());
    }

    #[test]
    fn a_discarded_chooser_removes_only_its_own_staged_snapshots() {
        let scratch = Scratch::new("discard");
        let page = page();
        let host = host(scratch.path(), page);
        let opened = opened(scratch.path(), "one.bin", b"four");
        approve_input(&host, page, 1, 4, handle(1, "one.bin", 4), opened).unwrap();
        let copied = PathBuf::from(host.upload(grant_key(page, 1, 4, 1)).unwrap());
        assert!(copied.exists());
        host.discard_chooser_key(chooser_key(page, 1, 4));
        assert!(!copied.exists());
        assert!(host.uploads.exists());
    }
}

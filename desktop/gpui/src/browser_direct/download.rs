// FIL-02/C1, C3, C6, C7: one app-owned Browser transfer from a current public
// link reference, with a pure status and an explicit write-authorized save.
//
// This is the GPUI operation, not another download stack. The native transfer
// is `desktop/web/src/mac/panel/owned_download.rs`, the signed-passing adapter.
// This module decides whether that adapter may start, binds the receipt to one
// page/thread/document, and hands a completed file to the existing private
// store only when a separate save action asks.
//
// Contract:
//
// - C1 A caller names one fresh snapshot element reference, never a URL, path
//   or byte count. `resolve_link` asks the page's existing isolated world for
//   the absolute `href` of that exact, visible, actionable `<a>`/`<area>`, then
//   the native `RequestPlan` rechecks HTTP(S), same origin, no fragment, no
//   userinfo and no control characters against the live document. Production
//   does not accept a DOM or agent supplied size: the adapter takes the first
//   response's own `Content-Length`, within its app-owned cap, and refuses a
//   missing, mismatched, cached, non-attachment or active-MIME response.
// - C3 The resolved page, document, load generation and address must all still
//   be current before start and before save/cancel. The receipt table binds the
//   exact thread, tab, page and document; another tab, thread or document
//   cannot use the handle. The adapter binds the live main-frame identifier and
//   document URL again and is cancelled on ownership loss or expiry.
// - C6 The receipt is an opaque hexadecimal id. Start returns it; status, save
//   and cancel require that exact id on the same page. Status is pure: it does
//   not take, move, register, consume or change any permission. Save is the
//   only write that consumes the staged file, and it requires the exact receipt
//   and the exact opaque artifact id on the same owner/document.
// - C7 The adapter returns a completed `OwnedDownloadArtifact` only after its
//   response length, inode, 0600 mode, attachment disposition and non-active
//   MIME checks. Save finalizes it once in `BrowserFileHost`, the existing
//   private store, and returns only an opaque artifact id/name/bytes. No path,
//   stamp, URL, frame or header is returned, and nothing is opened externally.
//
// Runner coordination: the typed action names are `download` (start),
// `download_status` (pure read), `download_save` (explicit write with
// `save: true`) and `download_cancel`; the capability is `download`. The
// Runner-side schema/MCP patch is separate so the parallel save patch can add
// its own retention without either side overwriting the other.
#![cfg(target_os = "macos")]
#![allow(
    dead_code,
    reason = "the parent wires these typed actions into its Browser command dispatch; the policy is tested here"
)]

use super::{known_document, AsyncApp, Request, TabControl};
use crate::web_panels::browser_file_host::{BrowserFileHost, Owner};
use serde_json::{json, Value};
use std::cell::RefCell;
use std::collections::HashMap;
use std::hash::Hash;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use threadbear_core::folders::base64_encode;
use threadbear_core::private_file::{self, FileStamp};
use threadbear_web::{
    DocumentId, Limits, OwnedDownloadArtifact, OwnedDownloadId, OwnedDownloadRefusal,
    OwnedDownloadStatus, PageId, PanelPage, StopReason, TransferFailure,
};

/// One snapshot ref is bounded like the rest of the direct transport.
const MAX_REFERENCE_CHARS: usize = 80;
/// The existing Browser result/base64 ceiling for one saved file. Larger
/// native files are refused before any conversation attachment is written.
const MAX_DOWNLOAD_ARTIFACT_BYTES: u64 = 16 * 1024 * 1024;
/// Opaque artifact ids for saved downloads. They are not paths.
static NEXT_ARTIFACT: AtomicU64 = AtomicU64::new(1);

fn artifact_id() -> String {
    format!(
        "browser-dl-{:016x}",
        NEXT_ARTIFACT.fetch_add(1, Ordering::Relaxed).max(1)
    )
}

/// A reference to one element in the current snapshot. It is not a URL, path,
/// selector, node id or CEF handle.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct LinkRef(String);

impl LinkRef {
    pub(crate) fn parse(raw: &str) -> Result<Self, Refusal> {
        if raw.is_empty()
            || raw.chars().count() > MAX_REFERENCE_CHARS
            || raw.chars().any(|ch| ch.is_control() || ch.is_whitespace())
            || raw
                .chars()
                .any(|ch| matches!(ch, '/' | '\\' | '?' | '#' | '@'))
        {
            return Err(Refusal::BadReference);
        }
        Ok(Self(raw.to_owned()))
    }

    pub(crate) fn as_str(&self) -> &str {
        &self.0
    }
}

/// The exact live identity a link reference was resolved in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Current {
    page: PageId,
    document: DocumentId,
    loads: u32,
    address: String,
}

impl Current {
    pub(crate) fn read(page: &PanelPage) -> Option<Self> {
        Some(Self {
            page: page.file_page_id()?,
            document: page.file_document_id()?,
            loads: page.loads(),
            address: page.address(),
        })
    }
}

/// The page's own absolute link target, with the identity it was read in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ResolvedLink {
    pub(crate) href: String,
    pub(crate) page: PageId,
    pub(crate) document: DocumentId,
    pub(crate) loads: u32,
    pub(crate) address: String,
}

/// The exact page/thread/document a receipt belongs to.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Handle {
    thread: String,
    tab: String,
    page: PageId,
    document: DocumentId,
    loads: u32,
    address: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Belongs {
    Same,
    /// Another thread or tab: leave the receipt untouched.
    Foreign,
    /// The same page lost its document or load: cancel it.
    Lost,
}

impl Handle {
    fn classify(&self, thread: &str, tab: &str, current: &Current) -> Belongs {
        if self.thread != thread || self.tab != tab {
            Belongs::Foreign
        } else if self.page == current.page
            && self.document == current.document
            && self.loads == current.loads
            && self.address == current.address
        {
            Belongs::Same
        } else {
            Belongs::Lost
        }
    }
}

/// Why this operation refused. The words are static and carry no URL, path,
/// page, document, name or handle.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Refusal {
    BadReference,
    Stale,
    Expired,
    Duplicate,
    NotComplete,
    ArtifactMismatch,
    Native(OwnedDownloadRefusal),
    Registration,
    Unknown,
}

impl Refusal {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::BadReference => "The download reference is malformed or stale.",
            Self::Stale => "The Browser page changed before the download could start.",
            Self::Expired => "The download expired before it could be saved.",
            Self::Duplicate => "This Browser page already has an owned download.",
            Self::NotComplete => "The download has not completed.",
            Self::ArtifactMismatch => "That artifact does not belong to this download.",
            Self::Native(refusal) => refusal.as_str(),
            Self::Registration => "The private download store refused the file.",
            Self::Unknown => "That Browser download is not pending.",
        }
    }
}

/// The pathless result of one save in the app's private store.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Saved {
    pub(crate) name: String,
    pub(crate) bytes: u64,
    pub(crate) job: u64,
    pub(crate) media_type: String,
}

pub(crate) trait Sink {
    fn save(&self, artifact: OwnedDownloadArtifact) -> Result<Saved, Refusal>;
}

impl Sink for Arc<dyn Sink> {
    fn save(&self, artifact: OwnedDownloadArtifact) -> Result<Saved, Refusal> {
        (**self).save(artifact)
    }
}

pub(crate) struct FnSink<F>(pub(crate) F);

impl<F> Sink for FnSink<F>
where
    F: Fn(OwnedDownloadArtifact) -> Result<Saved, Refusal>,
{
    fn save(&self, artifact: OwnedDownloadArtifact) -> Result<Saved, Refusal> {
        (self.0)(artifact)
    }
}

/// The native adapter seam. Production is `PageBackend`; tests use a fake.
pub(crate) trait Backend<I: Copy + Eq + Hash> {
    fn start(
        &self,
        link: &ResolvedLink,
        root: &Path,
        deadline: Instant,
    ) -> Result<I, OwnedDownloadRefusal>;

    fn status(&self, id: I) -> OwnedDownloadStatus;

    fn save(&self, id: I) -> Option<OwnedDownloadArtifact>;

    fn cancel(&self, id: I, reason: StopReason) -> bool;
}

pub(crate) struct PageBackend {
    pub(crate) page: Rc<PanelPage>,
}

impl Backend<OwnedDownloadId> for PageBackend {
    fn start(
        &self,
        link: &ResolvedLink,
        root: &Path,
        deadline: Instant,
    ) -> Result<OwnedDownloadId, OwnedDownloadRefusal> {
        self.page
            .owned_download_start(&link.href, link.page, link.document, root, deadline)
    }

    fn status(&self, id: OwnedDownloadId) -> OwnedDownloadStatus {
        self.page.owned_download_status(id)
    }

    fn save(&self, id: OwnedDownloadId) -> Option<OwnedDownloadArtifact> {
        self.page.owned_download_save(id)
    }

    fn cancel(&self, id: OwnedDownloadId, reason: StopReason) -> bool {
        self.page.owned_download_cancel(id, reason)
    }
}

struct Active {
    page: PageId,
    document: DocumentId,
    href: String,
    deadline: Instant,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Outcome<I> {
    Active,
    Completed {
        id: I,
        name: String,
        bytes: u64,
        saved: Saved,
    },
    Failed {
        id: I,
        failure: TransferFailure,
    },
    Cancelled {
        id: I,
        reason: StopReason,
    },
    Unknown,
}

/// One operation's live transfers, keyed only by the opaque id the native
/// adapter minted. `peek` is pure; only `save` consumes.
pub(crate) struct Coordinator<I: Copy + Eq + Hash, B: Backend<I>, S: Sink> {
    backend: B,
    sink: S,
    active: HashMap<I, Active>,
}

impl<I: Copy + Eq + Hash, B: Backend<I>, S: Sink> Coordinator<I, B, S> {
    pub(crate) fn new(backend: B, sink: S) -> Self {
        Self {
            backend,
            sink,
            active: HashMap::new(),
        }
    }

    pub(crate) fn start(
        &mut self,
        current: &Current,
        link: ResolvedLink,
        root: &Path,
        deadline: Instant,
    ) -> Result<I, Refusal> {
        if current.page != link.page
            || current.document != link.document
            || current.loads != link.loads
            || current.address != link.address
        {
            return Err(Refusal::Stale);
        }
        if deadline <= Instant::now() {
            return Err(Refusal::Expired);
        }
        if self.active.values().any(|active| active.page == link.page) {
            return Err(Refusal::Duplicate);
        }
        let id = self
            .backend
            .start(&link, root, deadline)
            .map_err(Refusal::Native)?;
        self.active.insert(
            id,
            Active {
                page: link.page,
                document: link.document,
                href: link.href,
                deadline,
            },
        );
        Ok(id)
    }

    /// Pure: reads the native status without taking, moving or registering.
    pub(crate) fn peek(&self, id: I) -> Option<OwnedDownloadStatus> {
        self.active
            .contains_key(&id)
            .then(|| self.backend.status(id))
    }

    /// Write: only this method consumes the completed native artifact.
    pub(crate) fn save(&mut self, id: I, now: Instant) -> Outcome<I> {
        let Some(active) = self.active.get(&id) else {
            return Outcome::Unknown;
        };
        if now >= active.deadline {
            self.backend.cancel(id, StopReason::Expired);
            self.active.remove(&id);
            return Outcome::Cancelled {
                id,
                reason: StopReason::Expired,
            };
        }
        match self.backend.status(id) {
            OwnedDownloadStatus::Completed { bytes, name } => {
                let Some(artifact) = self.backend.save(id) else {
                    self.backend.cancel(id, StopReason::User);
                    self.active.remove(&id);
                    return Outcome::Failed {
                        id,
                        failure: TransferFailure::Interrupted,
                    };
                };
                let saved = match self.sink.save(artifact) {
                    Ok(saved) => saved,
                    Err(_) => {
                        self.active.remove(&id);
                        return Outcome::Failed {
                            id,
                            failure: TransferFailure::Disk,
                        };
                    }
                };
                self.active.remove(&id);
                Outcome::Completed {
                    id,
                    name,
                    bytes,
                    saved,
                }
            }
            OwnedDownloadStatus::Failed(failure) => {
                self.active.remove(&id);
                Outcome::Failed { id, failure }
            }
            OwnedDownloadStatus::Cancelled(reason) => {
                self.active.remove(&id);
                Outcome::Cancelled { id, reason }
            }
            OwnedDownloadStatus::Active | OwnedDownloadStatus::Unknown => Outcome::Active,
        }
    }

    pub(crate) fn cancel(&mut self, id: I, reason: StopReason) -> bool {
        if self.active.remove(&id).is_none() {
            return false;
        }
        self.backend.cancel(id, reason)
    }

    pub(crate) fn cancel_all(&mut self, reason: StopReason) {
        let ids: Vec<I> = self.active.keys().copied().collect();
        for id in ids {
            let _ = self.cancel(id, reason);
        }
    }
}

impl<I: Copy + Eq + Hash, B: Backend<I>, S: Sink> Drop for Coordinator<I, B, S> {
    fn drop(&mut self) {
        self.cancel_all(StopReason::PageClosed);
    }
}

struct Session {
    handle: Handle,
    artifact: String,
    deadline: Instant,
    host: Arc<BrowserFileHost>,
    coordinator: Coordinator<OwnedDownloadId, PageBackend, Arc<dyn Sink>>,
}

thread_local! {
    static SESSIONS: RefCell<HashMap<OwnedDownloadId, Session>> = RefCell::default();
}

fn media_root() -> Option<PathBuf> {
    let home = threadbear_client::config::RunnerConfig::from_env().home;
    home.is_absolute()
        .then(|| home.join("browser-file-staging"))
}

pub(crate) fn root(_cx: &AsyncApp) -> Option<PathBuf> {
    media_root().map(|root| root.join("browser-file-host").join("owned-staging"))
}

fn host_for(
    request: &Request,
    page: &PanelPage,
    tab: &str,
    deadline: Instant,
) -> Option<Arc<BrowserFileHost>> {
    let root = media_root()?;
    let page_id = page.file_page_id()?;
    let owner = Owner::new(&request.thread, tab, &request.id, page_id, deadline).ok()?;
    let host = BrowserFileHost::new(&root, owner, Limits::default()).ok()?;
    Some(Arc::new(host))
}

pub(crate) async fn resolve_link(
    request: &Request,
    page: &PanelPage,
    control: &TabControl,
    reference: &str,
    cx: &AsyncApp,
) -> Result<ResolvedLink, Refusal> {
    let reference = LinkRef::parse(reference)?;
    if request.expired() || control.closed.get() || super::blocked(control, page) {
        return Err(Refusal::Stale);
    }
    if page.loading() || !super::web_url(&page.address()) {
        return Err(Refusal::Stale);
    }
    let page_id = page.file_page_id().ok_or(Refusal::Stale)?;
    let document = page.file_document_id().ok_or(Refusal::Stale)?;
    let loads = page.loads();
    let address = page.address();
    let generation = control.generation.get();
    let inputs = page.input_count();
    let world = match control
        .world
        .get()
        .filter(|(generation, _)| *generation == loads)
    {
        Some((_, world)) => world,
        None => {
            let Some(world) = super::create_world(page, cx).await else {
                return Err(Refusal::Stale);
            };
            if super::eval(page, world, super::SCRIPT, cx).await.is_none() {
                return Err(Refusal::Stale);
            }
            control.world.set(Some((loads, world)));
            world
        }
    };
    let args = json!({
        "action": "download_target",
        "ref": reference.as_str(),
        "epoch": control.generation.get(),
        "deadline": request.deadline,
    });
    let call = format!("globalThis.threadbearDirect?.({args}) ?? null");
    let Some(result) = super::eval(page, world, &call, cx)
        .await
        .filter(Value::is_object)
    else {
        return Err(Refusal::Stale);
    };
    if result["status"].as_str() != Some("done") {
        return Err(Refusal::BadReference);
    }
    let Some(href) = result["href"]
        .as_str()
        .filter(|href| !href.is_empty() && href.len() <= 4096)
    else {
        return Err(Refusal::BadReference);
    };
    if !known_document(page, cx).await {
        return Err(Refusal::Stale);
    }
    // Every await above can hide a person's takeover, a commit, a selection
    // change or an earlier action becoming uncertain. Recheck the exact
    // context again before this link can reach the native transfer. `start`
    // also rechecks `Current` immediately before `Backend::start`, so a stale
    // resolved link is never consumed.
    if request.expired()
        || control.closed.get()
        || control.generation.get() != generation
        || control.uncertain.get().is_some()
        || super::blocked(control, page)
        || page.loading()
        || !super::web_url(&page.address())
        || page.input_count() != inputs
        || page.loads() != loads
        || page.address() != address
        || page.file_page_id() != Some(page_id)
        || page.file_document_id() != Some(document)
    {
        return Err(Refusal::Stale);
    }
    Ok(ResolvedLink {
        href: href.to_owned(),
        page: page_id,
        document,
        loads,
        address,
    })
}

fn denied(refusal: Refusal) -> Value {
    super::denied(refusal.as_str())
}

fn active(id: OwnedDownloadId, artifact: &str) -> Value {
    json!({
        "status": "done",
        "download": { "id": id.token(), "state": "active", "artifact": artifact },
    })
}

fn completed(id: OwnedDownloadId, artifact: &str, bytes: u64) -> Value {
    json!({
        "status": "done",
        "download": {
            "id": id.token(),
            "state": "completed",
            "artifact": artifact,
            "bytes": bytes,
        },
    })
}

fn prepared(id: OwnedDownloadId, artifact: &str, saved: &Saved, data: &str) -> Value {
    json!({
        "status": "done",
        "download": {
            "id": id.token(),
            "state": "completed",
            "artifact": artifact,
            "bytes": saved.bytes,
            "mediaType": saved.media_type,
            "data": data,
        },
    })
}

fn cancelled(id: OwnedDownloadId, artifact: &str, reason: StopReason) -> Value {
    json!({
        "status": "done",
        "download": {
            "id": id.token(),
            "state": "cancelled",
            "artifact": artifact,
            "reason": reason.as_str(),
        },
    })
}

fn failed(id: OwnedDownloadId, artifact: &str, failure: TransferFailure) -> Value {
    json!({
        "status": "done",
        "download": {
            "id": id.token(),
            "state": "failed",
            "artifact": artifact,
            "reason": failure.as_str(),
        },
    })
}

fn expire_session(id: OwnedDownloadId) {
    SESSIONS.with(|sessions| {
        if let Some(mut session) = sessions.borrow_mut().remove(&id) {
            session.coordinator.cancel(id, StopReason::Expired);
        }
    });
}

/// Starts one transfer and returns its receipt and opaque artifact id. It never
/// waits for the body and never accepts a caller byte count.
pub(crate) async fn start(
    request: &Request,
    page: Rc<PanelPage>,
    control: &TabControl,
    reference: &str,
    cx: &AsyncApp,
) -> Value {
    if request.expired() {
        return super::denied("The download expired before it could start.");
    }
    let Some(tab) = request.tab.as_deref() else {
        return super::denied("Specify an embedded tab ID.");
    };
    let Some(root) = root(cx) else {
        return super::denied("The private download folder is unavailable.");
    };
    let link = match resolve_link(request, &page, control, reference, cx).await {
        Ok(link) => link,
        Err(refusal) => return denied(refusal),
    };
    let Some(current) = Current::read(&page) else {
        return denied(Refusal::Stale);
    };
    // The native start is the last point that can consume this link. Refuse
    // if the exact page/load changed or the person took the tab while the
    // link was being resolved.
    if request.expired()
        || control.closed.get()
        || control.uncertain.get().is_some()
        || super::blocked(control, &page)
        || current.page != link.page
        || current.document != link.document
        || current.loads != link.loads
        || current.address != link.address
    {
        return denied(Refusal::Stale);
    }
    let ttl = Limits::default().download_ttl;
    let deadline = Instant::now() + ttl;
    let Some(host) = host_for(request, &page, tab, deadline) else {
        return super::denied("The private download store is unavailable.");
    };
    let artifact = artifact_id();
    let handle = Handle {
        thread: request.thread.clone(),
        tab: tab.to_owned(),
        page: link.page,
        document: link.document,
        loads: link.loads,
        address: link.address.clone(),
    };
    let sink: Arc<dyn Sink> = host.clone();
    let mut coordinator = Coordinator::new(PageBackend { page: page.clone() }, sink);
    let id = match coordinator.start(&current, link, &root, deadline) {
        Ok(id) => id,
        Err(refusal) => return denied(refusal),
    };
    SESSIONS.with(|sessions| {
        sessions.borrow_mut().insert(
            id,
            Session {
                handle,
                artifact: artifact.clone(),
                deadline,
                host,
                coordinator,
            },
        );
    });
    let expiry_id = id;
    cx.spawn(async move |cx| {
        cx.background_executor().timer(ttl).await;
        expire_session(expiry_id);
    })
    .detach();
    active(id, &artifact)
}

/// Pure status. It never takes, moves, registers, consumes or changes a
/// permission, including after a failed/cancelled/expired/lost receipt.
pub(crate) fn status(request: &Request, page: &PanelPage, handle: &str) -> Value {
    let Some(id) = OwnedDownloadId::parse_token(handle) else {
        return denied(Refusal::Unknown);
    };
    let Some(tab) = request.tab.as_deref() else {
        return super::denied("Specify an embedded tab ID.");
    };
    let Some(current) = Current::read(page) else {
        return denied(Refusal::Unknown);
    };
    SESSIONS.with(|sessions| {
        let sessions = sessions.borrow();
        let Some(session) = sessions.get(&id) else {
            return denied(Refusal::Unknown);
        };
        match session.handle.classify(&request.thread, tab, &current) {
            Belongs::Foreign => denied(Refusal::Unknown),
            Belongs::Lost => cancelled(id, &session.artifact, StopReason::Navigation),
            Belongs::Same => {
                if Instant::now() >= session.deadline {
                    return cancelled(id, &session.artifact, StopReason::Expired);
                }
                match session.coordinator.peek(id) {
                    Some(OwnedDownloadStatus::Active) => active(id, &session.artifact),
                    Some(OwnedDownloadStatus::Completed { bytes, .. }) => {
                        completed(id, &session.artifact, bytes)
                    }
                    Some(OwnedDownloadStatus::Failed(failure)) => {
                        failed(id, &session.artifact, failure)
                    }
                    Some(OwnedDownloadStatus::Cancelled(reason)) => {
                        cancelled(id, &session.artifact, reason)
                    }
                    None | Some(OwnedDownloadStatus::Unknown) => denied(Refusal::Unknown),
                }
            }
        }
    })
}

/// Explicit write: consumes the completed native file and finalizes it in the
/// existing private store. The receipt and artifact id must both match the
/// same thread/tab/page/document.
pub(crate) fn save(request: &Request, page: &PanelPage, handle: &str, artifact: &str) -> Value {
    let Some(id) = OwnedDownloadId::parse_token(handle) else {
        return denied(Refusal::Unknown);
    };
    let Some(tab) = request.tab.as_deref() else {
        return super::denied("Specify an embedded tab ID.");
    };
    let Some(current) = Current::read(page) else {
        return denied(Refusal::Unknown);
    };
    let Some(mut session) = SESSIONS.with(|sessions| sessions.borrow_mut().remove(&id)) else {
        return denied(Refusal::Unknown);
    };
    match session.handle.classify(&request.thread, tab, &current) {
        Belongs::Foreign => {
            SESSIONS.with(|sessions| {
                sessions.borrow_mut().insert(id, session);
            });
            return denied(Refusal::Unknown);
        }
        Belongs::Lost => {
            session.coordinator.cancel(id, StopReason::Navigation);
            return denied(Refusal::Unknown);
        }
        Belongs::Same => {}
    }
    if session.artifact != artifact {
        SESSIONS.with(|sessions| {
            sessions.borrow_mut().insert(id, session);
        });
        return denied(Refusal::ArtifactMismatch);
    }
    if Instant::now() >= session.deadline {
        session.coordinator.cancel(id, StopReason::Expired);
        return denied(Refusal::Expired);
    }
    if !matches!(
        session.coordinator.peek(id),
        Some(OwnedDownloadStatus::Completed { .. })
    ) {
        let value = match session.coordinator.peek(id) {
            Some(OwnedDownloadStatus::Failed(failure)) => failed(id, &session.artifact, failure),
            Some(OwnedDownloadStatus::Cancelled(reason)) => {
                cancelled(id, &session.artifact, reason)
            }
            _ => denied(Refusal::NotComplete),
        };
        SESSIONS.with(|sessions| {
            sessions.borrow_mut().insert(id, session);
        });
        return value;
    }
    match session.coordinator.save(id, Instant::now()) {
        Outcome::Completed { saved: record, .. } => {
            let Some(finished) = session.host.take_finished_one(record.job) else {
                return failed(id, &session.artifact, TransferFailure::Disk);
            };
            let path = finished.path();
            let stamp = finished.stamp();
            if record.media_type.is_empty()
                || record.media_type.len() > 128
                || record.media_type.chars().any(char::is_control)
            {
                let _ = private_file::remove_if_same(path, stamp);
                return failed(id, &session.artifact, TransferFailure::Unsupported);
            }
            let Ok(file) = private_file::open_private(path) else {
                let _ = private_file::remove_if_same(path, stamp);
                return failed(id, &session.artifact, TransferFailure::Disk);
            };
            let Ok(meta) = file.metadata() else {
                let _ = private_file::remove_if_same(path, stamp);
                return failed(id, &session.artifact, TransferFailure::Disk);
            };
            let Ok(now_stamp) = FileStamp::of(&file) else {
                let _ = private_file::remove_if_same(path, stamp);
                return failed(id, &session.artifact, TransferFailure::Disk);
            };
            if !now_stamp.same_file(&stamp) || now_stamp.len() != record.bytes {
                let _ = private_file::remove_if_same(path, stamp);
                return failed(id, &session.artifact, TransferFailure::Interrupted);
            }
            if meta.len() == 0 || meta.len() > MAX_DOWNLOAD_ARTIFACT_BYTES {
                let _ = private_file::remove_if_same(path, stamp);
                return failed(id, &session.artifact, TransferFailure::TooLarge);
            }
            let mut bytes = Vec::with_capacity(meta.len() as usize);
            if file
                .take(MAX_DOWNLOAD_ARTIFACT_BYTES + 1)
                .read_to_end(&mut bytes)
                .is_err()
                || bytes.len() as u64 != record.bytes
            {
                let _ = private_file::remove_if_same(path, stamp);
                return failed(id, &session.artifact, TransferFailure::Disk);
            }
            let data = base64_encode(&bytes);
            let _ = private_file::remove_if_same(path, stamp);
            prepared(id, &session.artifact, &record, &data)
        }
        Outcome::Failed { failure, .. } => failed(id, &session.artifact, failure),
        Outcome::Cancelled { reason, .. } => cancelled(id, &session.artifact, reason),
        Outcome::Unknown => denied(Refusal::Unknown),
        Outcome::Active => denied(Refusal::NotComplete),
    }
}

pub(crate) fn cancel(request: &Request, page: &PanelPage, handle: &str) -> Value {
    let Some(id) = OwnedDownloadId::parse_token(handle) else {
        return denied(Refusal::Unknown);
    };
    let Some(tab) = request.tab.as_deref() else {
        return super::denied("Specify an embedded tab ID.");
    };
    let Some(current) = Current::read(page) else {
        return denied(Refusal::Unknown);
    };
    let Some(mut session) = SESSIONS.with(|sessions| sessions.borrow_mut().remove(&id)) else {
        return denied(Refusal::Unknown);
    };
    match session.handle.classify(&request.thread, tab, &current) {
        Belongs::Foreign => {
            SESSIONS.with(|sessions| {
                sessions.borrow_mut().insert(id, session);
            });
            return denied(Refusal::Unknown);
        }
        Belongs::Lost => {
            session.coordinator.cancel(id, StopReason::Navigation);
            return cancelled(id, &session.artifact, StopReason::Navigation);
        }
        Belongs::Same => {}
    }
    let reason = if Instant::now() >= session.deadline {
        StopReason::Expired
    } else {
        StopReason::User
    };
    session.coordinator.cancel(id, reason);
    cancelled(id, &session.artifact, reason)
}

/// Cancels receipts whose same tab/page lost its document or load. This runs
/// outside `status`, so status stays pure; ordinary Browser commands, save and
/// cancel use it before their own work.
pub(crate) fn reconcile(thread: &str, tab: &str, page: &PanelPage) {
    let current = Current::read(page);
    let ids: Vec<(OwnedDownloadId, StopReason)> = SESSIONS.with(|sessions| {
        sessions
            .borrow()
            .iter()
            .filter_map(|(id, session)| {
                if session.handle.thread != thread || session.handle.tab != tab {
                    return None;
                }
                let reason = match current.as_ref() {
                    Some(current) => match session.handle.classify(thread, tab, current) {
                        Belongs::Lost => StopReason::Navigation,
                        Belongs::Same | Belongs::Foreign => return None,
                    },
                    None => StopReason::PageClosed,
                };
                Some((*id, reason))
            })
            .collect()
    });
    for (id, reason) in ids {
        SESSIONS.with(|sessions| {
            if let Some(mut session) = sessions.borrow_mut().remove(&id) {
                session.coordinator.cancel(id, reason);
            }
        });
    }
}

pub(crate) fn forget_thread(thread: &str) {
    let ids: Vec<OwnedDownloadId> = SESSIONS.with(|sessions| {
        sessions
            .borrow()
            .iter()
            .filter(|(_, session)| session.handle.thread == thread)
            .map(|(id, _)| *id)
            .collect()
    });
    for id in ids {
        SESSIONS.with(|sessions| {
            if let Some(mut session) = sessions.borrow_mut().remove(&id) {
                session.coordinator.cancel(id, StopReason::PageClosed);
            }
        });
    }
}

pub(crate) fn forget_all() {
    let sessions: Vec<(OwnedDownloadId, Session)> =
        SESSIONS.with(|sessions| sessions.borrow_mut().drain().collect());
    for (id, mut session) in sessions {
        session.coordinator.cancel(id, StopReason::PageClosed);
    }
}

pub(crate) fn forget_tab(thread: &str, tab: &str) {
    let ids: Vec<OwnedDownloadId> = SESSIONS.with(|sessions| {
        sessions
            .borrow()
            .iter()
            .filter(|(_, session)| session.handle.thread == thread && session.handle.tab == tab)
            .map(|(id, _)| *id)
            .collect()
    });
    for id in ids {
        SESSIONS.with(|sessions| {
            if let Some(mut session) = sessions.borrow_mut().remove(&id) {
                session.coordinator.cancel(id, StopReason::PageClosed);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::{Cell, RefCell};
    use std::time::Duration;

    fn page_id() -> PageId {
        PageId::new(7)
    }

    fn document() -> DocumentId {
        DocumentId::new(11)
    }

    fn current() -> Current {
        Current {
            page: page_id(),
            document: document(),
            loads: 3,
            address: "https://example.test/page".to_owned(),
        }
    }

    fn handle() -> Handle {
        Handle {
            thread: "thread-1".to_owned(),
            tab: "tab-a".to_owned(),
            page: page_id(),
            document: document(),
            loads: 3,
            address: "https://example.test/page".to_owned(),
        }
    }

    fn link() -> ResolvedLink {
        ResolvedLink {
            href: "https://example.test/files/report.csv".to_owned(),
            page: page_id(),
            document: document(),
            loads: 3,
            address: "https://example.test/page".to_owned(),
        }
    }

    struct Fake {
        next: Cell<u64>,
        starts: Cell<u64>,
        status: RefCell<OwnedDownloadStatus>,
        taken: Cell<u64>,
        cancelled: Cell<u64>,
    }

    impl Fake {
        fn new(status: OwnedDownloadStatus) -> Self {
            Self {
                next: Cell::new(0),
                starts: Cell::new(0),
                status: RefCell::new(status),
                taken: Cell::new(0),
                cancelled: Cell::new(0),
            }
        }
    }

    impl Backend<u64> for Rc<Fake> {
        fn start(
            &self,
            _link: &ResolvedLink,
            _root: &Path,
            _deadline: Instant,
        ) -> Result<u64, OwnedDownloadRefusal> {
            let id = self.next.get() + 1;
            self.next.set(id);
            self.starts.set(self.starts.get() + 1);
            Ok(id)
        }

        fn status(&self, _id: u64) -> OwnedDownloadStatus {
            self.status.borrow().clone()
        }

        fn save(&self, _id: u64) -> Option<OwnedDownloadArtifact> {
            self.taken.set(self.taken.get() + 1);
            None
        }

        fn cancel(&self, _id: u64, _reason: StopReason) -> bool {
            self.cancelled.set(self.cancelled.get() + 1);
            true
        }
    }

    struct SinkCount(Rc<Cell<u64>>);

    impl Sink for SinkCount {
        fn save(&self, _artifact: OwnedDownloadArtifact) -> Result<Saved, Refusal> {
            self.0.set(self.0.get() + 1);
            Ok(Saved {
                name: "report.csv".to_owned(),
                bytes: 4,
                job: 9,
                media_type: "application/octet-stream".to_owned(),
            })
        }
    }

    fn coordinator(
        status: OwnedDownloadStatus,
    ) -> (
        Coordinator<u64, Rc<Fake>, SinkCount>,
        Rc<Fake>,
        Rc<Cell<u64>>,
    ) {
        let fake = Rc::new(Fake::new(status));
        let sink = Rc::new(Cell::new(0));
        (
            Coordinator::new(fake.clone(), SinkCount(sink.clone())),
            fake,
            sink,
        )
    }

    #[test]
    fn status_is_pure_and_save_is_the_only_consumer() {
        let (mut op, fake, sink) = coordinator(OwnedDownloadStatus::Completed {
            bytes: 4,
            name: "report.csv".to_owned(),
        });
        let root = Path::new("/tmp/unused");
        let id = op
            .start(
                &current(),
                link(),
                root,
                Instant::now() + Duration::from_secs(30),
            )
            .unwrap();
        for _ in 0..3 {
            assert_eq!(
                op.peek(id),
                Some(OwnedDownloadStatus::Completed {
                    bytes: 4,
                    name: "report.csv".to_owned()
                })
            );
        }
        assert_eq!(fake.taken.get(), 0);
        assert_eq!(sink.get(), 0);
        assert_eq!(
            op.save(id, Instant::now()),
            Outcome::Failed {
                id,
                failure: TransferFailure::Interrupted
            }
        );
        assert_eq!(fake.taken.get(), 1);
        assert_eq!(sink.get(), 0);
    }

    #[test]
    fn a_second_transfer_for_the_same_page_is_refused() {
        let (mut op, fake, _) = coordinator(OwnedDownloadStatus::Active);
        let root = Path::new("/tmp/unused");
        let deadline = Instant::now() + Duration::from_secs(30);
        assert_eq!(op.start(&current(), link(), root, deadline).unwrap(), 1);
        assert_eq!(
            op.start(&current(), link(), root, deadline),
            Err(Refusal::Duplicate)
        );
        assert_eq!(fake.starts.get(), 1);
    }

    #[test]
    fn a_changed_page_document_or_generation_is_stale() {
        let (mut op, fake, _) = coordinator(OwnedDownloadStatus::Active);
        let root = Path::new("/tmp/unused");
        let deadline = Instant::now() + Duration::from_secs(30);
        for changed in [
            Current {
                loads: 4,
                ..current()
            },
            Current {
                document: DocumentId::new(12),
                ..current()
            },
            Current {
                address: "https://example.test/other".to_owned(),
                ..current()
            },
        ] {
            assert_eq!(
                op.start(&changed, link(), root, deadline),
                Err(Refusal::Stale)
            );
        }
        assert_eq!(fake.starts.get(), 0);
    }

    #[test]
    fn a_handle_belongs_only_to_its_thread_tab_page_and_document() {
        let handle = handle();
        assert_eq!(
            handle.classify("thread-1", "tab-a", &current()),
            Belongs::Same
        );
        assert_eq!(
            handle.classify("thread-2", "tab-a", &current()),
            Belongs::Foreign
        );
        assert_eq!(
            handle.classify(
                "thread-1",
                "tab-a",
                &Current {
                    document: DocumentId::new(12),
                    ..current()
                }
            ),
            Belongs::Lost
        );
    }

    #[test]
    fn wrong_or_stale_ids_and_time_have_no_effect() {
        let (mut op, fake, sink) = coordinator(OwnedDownloadStatus::Active);
        assert_eq!(op.peek(99), None);
        assert!(!op.cancel(99, StopReason::User));
        assert_eq!(fake.taken.get(), 0);
        assert_eq!(sink.get(), 0);
        let root = Path::new("/tmp/unused");
        let deadline = Instant::now() + Duration::from_millis(1);
        let id = op.start(&current(), link(), root, deadline).unwrap();
        assert_eq!(
            op.save(id, deadline + Duration::from_millis(1)),
            Outcome::Cancelled {
                id,
                reason: StopReason::Expired
            }
        );
        assert_eq!(fake.taken.get(), 0);
        assert_eq!(sink.get(), 0);
    }

    #[test]
    fn a_reference_is_not_a_url_or_path_and_has_bounds() {
        assert!(LinkRef::parse("req-1:3").is_ok());
        assert_eq!(LinkRef::parse(""), Err(Refusal::BadReference));
        assert_eq!(
            LinkRef::parse("https://example.test/a"),
            Err(Refusal::BadReference)
        );
        assert_eq!(
            LinkRef::parse(&"a".repeat(MAX_REFERENCE_CHARS + 1)),
            Err(Refusal::BadReference)
        );
    }

    #[test]
    fn result_views_never_carry_a_path_url_or_staging_name() {
        let id = OwnedDownloadId::parse_token("a").expect("id");
        let record = Saved {
            name: "report.csv".to_owned(),
            bytes: 4,
            job: 9,
            media_type: "application/octet-stream".to_owned(),
        };
        for value in [
            active(id, "browser-dl-0000000000000001"),
            completed(id, "browser-dl-0000000000000001", 4),
            prepared(id, "browser-dl-0000000000000001", &record, "YWJjZA=="),
            failed(
                id,
                "browser-dl-0000000000000001",
                TransferFailure::Interrupted,
            ),
            cancelled(id, "browser-dl-0000000000000001", StopReason::User),
        ] {
            let text = value.to_string();
            assert!(!text.contains("path"));
            assert!(!text.contains("staging"));
            assert!(!text.contains("https://"));
        }
    }
}

// The one place a Browser page binds its existing file callbacks to an
// app-owned media store. This is deliberately not a global registry: one
// `CefFiles` owns one page's `LiveFiles`, and one `BrowserFileHost` carries
// the page identity plus a weak page handle.
//
// The parent owns the media store. Implement `FileAttachmentHost` and pass it
// through `PanelPage::open_with_file_host` or the profile+host entry point.
// Without a host, Browser pages still get the handlers: an agent chooser is
// cancelled and a person's chooser keeps CEF's native fallback. With a host,
// an agent chooser becomes a bounded app offer only after an app-owned typed
// Browser operation armed one short-lived capability; `on_file_dialog`
// consumes it before `Files` mints the chooser serial, so no descriptor grant
// has to exist first. It is never sent to the OS. Uploads and downloads stay
// unavailable until a host is supplied.
//
// A descriptor grant is exact and later: `FileGrantKey` contains the admitted
// CEF chooser's page, document and serial, the owner captured at dispatch,
// and the opaque handle the person chose. The host maps that key to a staged
// path only after the exact offer identity was admitted. There is no origin
// guess, path guess, filename join, or global path store here.
//
// `FileAttachmentHost::chooser_origin` is the only origin path, and it is
// host-owned and optional. Returning `None` leaves the origin absent rather
// than deriving it from the browser URL or the dialog's default path.

#![allow(
    dead_code,
    reason = "panel.rs wires this per Browser page; the host trait is the parent's seam"
)]

pub use super::cef_file_handlers::CefFileError;
use super::cef_file_handlers::{CefFileHost, CefFiles};
pub use super::files::{
    ArtifactView, ChooserId, ChooserOwner, ChooserReject, ChooserView, DownloadId, DownloadView,
    FileGrantKey, FileHandle, Limits, TransferFailure,
};
pub use super::live_files::{DownloadTerminal, LiveChooserAnswer, NativeChooserMode, StopReason};
pub use super::prompts::{CancelCause, DocumentId, PageId};
use super::Shared;
use std::sync::{Arc, Weak};

/// What the parent binds. It should be the existing private media store and
/// the existing link/download gate. All methods run on CEF's UI thread.
/// `upload_path`, `download_partial`, `verify_download` and
/// `publish_download` run while the page's file mutex is held; none of those
/// may call back into `CefFiles`. The host must not hold a strong
/// `Arc<Shared>` or `Arc<CefFiles>` either; use a weak page handle or a
/// separately-owned store, or the page would keep itself alive.
pub trait FileAttachmentHost: Send + Sync + 'static {
    /// The page's real limits, if the store has narrower caps than the
    /// default `files::Limits`.
    fn limits(&self) -> Limits {
        Limits::default()
    }

    /// The exact page origin, if the app already knows it. Returning `None`
    /// keeps it absent; this is never inferred from a URL or a dialog path.
    fn chooser_origin(&self, _page: PageId) -> Option<String> {
        None
    }

    /// Consume the one short-lived capability an app-owned Browser operation
    /// armed. It returns the document the operation expects and may open
    /// exactly one app offer, never a native picker. `None` cancels before
    /// CEF's callback is stored, so no grant is needed to admit an offer.
    /// Ordinary human input never consults this and keeps the native picker.
    fn take_agent_file_offer(&self, _page: PageId, _mode: NativeChooserMode) -> Option<DocumentId> {
        None
    }

    /// Drops an unconsumed or ambiguous capability on this exact page.
    fn disarm_agent_file_offer(&self) {}

    /// The exact offer identity `Files` minted after the capability was
    /// consumed. A descriptor grant for any other chooser is refused.
    fn agent_file_offer_opened(&self, _page: PageId, _chooser: ChooserId) {}

    /// The app answered the offer; its identity is no longer a permission to
    /// supply another descriptor.
    fn agent_file_offer_answered(&self, _page: PageId, _chooser: ChooserId) {}

    /// The offer was cancelled or replaced. Its identity and any descriptor
    /// grant for it go with it.
    fn agent_file_offer_cancelled(&self, _page: PageId, _chooser: ChooserId) {}

    /// A main-frame document commit. A capability, offer or grant from the
    /// old document is removed before it can be consumed.
    fn agent_document_changed(&self, _page: PageId, _document: DocumentId) {}

    /// The page or renderer is gone. Every pending permission is removed.
    fn agent_host_closed(&self, _page: PageId) {}

    /// The exact staged path for this key. The parent may build it only from
    /// an app-owned staging entry minted for this same CEF chooser and this
    /// same opaque handle. `None` cancels the chooser without a partial list.
    fn upload_path(&self, grant: FileGrantKey) -> Option<String>;

    /// The existing scheme/origin/link gate for a user download. Returning
    /// false cancels before `on_before_download`. CEF's `can_download` gives
    /// only this URL and method, never the future `DownloadItem` id or total,
    /// so the app settles its exact permit here; the host refuses a repeated
    /// same-URL activation until the previous item is terminal.
    fn allow_download(&self, page: PageId, url: Option<&str>, request_method: Option<&str>)
        -> bool;

    /// The existing private `.partial` destination for this item. Create it
    /// exclusively (never reuse or truncate an existing path), never from the
    /// page's suggested filename, and keep it under the app's private media.
    /// This is the first callback that carries the real `DownloadId` and the
    /// item total, so the host binds the permitted URL to that exact id,
    /// document and bounded total here.
    fn download_partial(&self, id: DownloadId, view: &DownloadView) -> Option<String>;

    /// Verify the completed `.partial` with the media store. Do not publish or
    /// promote here.
    fn verify_download(&self, artifact: &ArtifactView) -> Result<(), TransferFailure>;

    /// The one existing publication. Promote `Completed`; delete the partial
    /// for `Failed`, `Cancelled` and `Dropped`.
    fn publish_download(&self, terminal: &DownloadTerminal);
}

struct BrowserFileHost {
    page: PageId,
    shared: Weak<Shared>,
    media: Option<Arc<dyn FileAttachmentHost>>,
}

impl BrowserFileHost {
    fn new(page: PageId, shared: Weak<Shared>, media: Option<Arc<dyn FileAttachmentHost>>) -> Self {
        Self {
            page,
            shared,
            media,
        }
    }
}

impl CefFileHost for BrowserFileHost {
    fn chooser_owner(&self) -> ChooserOwner {
        let Some(shared) = self.shared.upgrade() else {
            return ChooserOwner::Agent;
        };
        if shared.gone.load(std::sync::atomic::Ordering::Acquire) || shared.unattended() {
            ChooserOwner::Agent
        } else {
            ChooserOwner::Person
        }
    }

    fn take_agent_file_offer(&self, mode: NativeChooserMode) -> Option<DocumentId> {
        self.media
            .as_ref()
            .and_then(|media| media.take_agent_file_offer(self.page, mode))
    }

    fn disarm_agent_file_offer(&self) {
        if let Some(media) = &self.media {
            media.disarm_agent_file_offer();
        }
    }

    fn agent_file_offer_opened(&self, chooser: ChooserId) {
        if let Some(media) = &self.media {
            media.agent_file_offer_opened(self.page, chooser);
        }
    }

    fn agent_file_offer_answered(&self, chooser: ChooserId) {
        if let Some(media) = &self.media {
            media.agent_file_offer_answered(self.page, chooser);
        }
    }

    fn agent_file_offer_cancelled(&self, chooser: ChooserId) {
        if let Some(media) = &self.media {
            media.agent_file_offer_cancelled(self.page, chooser);
        }
    }

    fn document_changed(&self, document: DocumentId) {
        if let Some(media) = &self.media {
            media.agent_document_changed(self.page, document);
        }
    }

    fn closed(&self) {
        if let Some(media) = &self.media {
            media.agent_host_closed(self.page);
        }
    }

    fn chooser_origin(&self) -> Option<String> {
        self.media
            .as_ref()
            .and_then(|media| media.chooser_origin(self.page))
    }

    fn upload_path(&self, grant: FileGrantKey) -> Option<String> {
        if grant.page() != self.page {
            return None;
        }
        self.media.as_ref()?.upload_path(grant)
    }

    fn allow_download(&self, url: Option<&str>, request_method: Option<&str>) -> bool {
        self.media
            .as_ref()
            .is_some_and(|media| media.allow_download(self.page, url, request_method))
    }

    fn download_partial(&self, id: DownloadId, view: &DownloadView) -> Option<String> {
        if id.page() != self.page {
            return None;
        }
        self.media.as_ref()?.download_partial(id, view)
    }

    fn verify_download(&self, artifact: &ArtifactView) -> Result<(), TransferFailure> {
        if artifact.id().page() != self.page {
            return Err(TransferFailure::Interrupted);
        }
        match &self.media {
            Some(media) => media.verify_download(artifact),
            None => Err(TransferFailure::Interrupted),
        }
    }

    fn publish_download(&self, terminal: &DownloadTerminal) {
        let id = match terminal {
            DownloadTerminal::Completed { artifact, .. } => artifact.id(),
            DownloadTerminal::Failed { id, .. }
            | DownloadTerminal::Cancelled { id, .. }
            | DownloadTerminal::Dropped { id } => *id,
        };
        if id.page() != self.page {
            return;
        }
        if let Some(media) = &self.media {
            media.publish_download(terminal);
        }
    }
}

/// Build the one per-page `CefFiles`. The parent calls this indirectly through
/// `PanelPage::open_with_file_host`; it is not a global store.
pub(crate) fn attach(
    page: PageId,
    shared: Weak<Shared>,
    media: Option<Arc<dyn FileAttachmentHost>>,
) -> Arc<CefFiles> {
    let limits = media
        .as_ref()
        .map_or_else(Limits::default, |media| media.limits());
    let host = Arc::new(BrowserFileHost::new(page, shared, media));
    Arc::new(CefFiles::new(page, DocumentId::new(1), limits, host))
}
